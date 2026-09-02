# Phase 20 — The chat engine, streamed

Phase 18 made the agent answer and Phase 19 gave the customer control over how. This phase makes the
answer arrive a few words at a time, gives the customer somewhere to try it, and asks the reader
whether it was any good.

## The problem streaming creates

Guardrails run on a finished answer. A stream has no finished answer — by the time a restricted word
appears, the words before it are already on somebody's screen.

The usual solution is to emit tokens as they arrive and send a "discard that" message when a
restricted word shows up. That means the restricted text **was displayed**, briefly, to the person it
was being kept from — and it relies on every client honouring a retraction. For a restriction that
exists because saying the thing is a legal problem for the customer, "briefly" is not a defence.

### The hold-back

Nothing is released until it has been checked as part of a longer string:

```
   accumulated:  "our margin on that line is th"
   checked:      └────────── the whole buffer ──────────┘
   emitted:      └──────────────────┘
                                     └── held back, as long as the longest restricted
                                         topic, so a topic cannot be forming across the edge
```

Every character released has already passed the check as part of a buffer that extends beyond it.
**Nothing restricted is ever sent.** There is no retraction to trust.

Two consequences worth stating plainly:

- With **no restricted topics the hold-back is zero** and text flows immediately. A customer who
  configures a restriction pays a few characters of latency for it, which is the right person to
  charge.
- The first 24 characters are always held, because `NO_ANSWER` has to be ruled out before anything
  goes out. A refusal token appearing on a customer's screen is the machinery leaking.

The tests assert on **the concatenation of every delta actually sent**, not on the final answer. A
broken hold-back still produces a correct final result and a completely wrong stream.

## Other decisions

**Failover is allowed only before the first token.** After that a failure is a failure. Splicing a
second model's answer onto a half-finished first one produces a reply that contradicts itself
mid-sentence — worse than an honest failure, because it still looks like an answer. `complete` and
`completeStream` are separate functions rather than one with a flag, because that difference in
contract is worth being able to read.

**SSE, not WebSockets.** The traffic is one-directional: the client asks once and the server talks
until it is done. A socket would add a second protocol with its own auth handshake, reconnect logic
and proxy problems. An SSE response is an HTTP response that has not ended yet, so the existing
authentication, rate limits, tenant scoping and error handling all apply unchanged.

**A POST, not `EventSource`.** `EventSource` only does GET and cannot set headers, which would put
the question and the bearer token in a URL that reaches every access log between the browser and the
server.

**Three headers that decide whether streaming works in production.** `X-Accel-Buffering: no` (nginx
buffers by default and will hold the whole answer), `Cache-Control: no-transform`, and
`Content-Encoding: identity` (compression middleware buffers to compress). Plus a comment-line
heartbeat every 15s, because a load balancer closes a connection with no bytes on it and retrieval
plus a slow first token is several seconds.

**Frames are assembled from a buffer, not parsed per chunk.** On both sides. A JSON object gets cut
in half at an arbitrary byte under load; per-chunk parsing works perfectly in development and
corrupts in production. Both parsers keep the tail and there is a test for exactly this on each side.

**Data is JSON-encoded before it goes on the wire.** A raw newline inside a `data:` line ends the
event early and splits one message into two malformed ones. Answers contain newlines constantly.

**Closing the tab stops the model.** `req.on('close')` aborts a controller the graph is listening
to. Without it, a closed tab leaves the model generating tokens nobody will read, on somebody's bill,
until it finishes on its own. The same applies when a guardrail fires: generation is stopped the
moment the decision is made.

**The turn is recorded when the stream finishes, not as it goes.** A half-written assistant message
would come back as history on the next question and be replayed to the model as something the agent
had said. It is written in a `finally`, so a reader who closes the tab still leaves a recorded
exchange — what was generated is a real thing that happened.

**Feedback lives on the message, the rating on the conversation.** "Was that reply useful" and "did
we sort you out" are different questions asked at different moments, and a conversation-level score
cannot tell anybody which reply to look at. Only assistant messages can be rated — rating your own
question would quietly pollute the answer-quality numbers Phase 29 reports.

**Draft mode refuses when there is no draft**, rather than quietly using the live persona. A
playground that says "testing the draft" while using the published one is worse than an error,
because the customer publishes on the strength of a test that never ran.

## Call mode is a rehearsal, not a phone line

Module 20.05 is a *simulation*. It uses the browser's Web Speech API — recognition and synthesis
happen on the device and nothing is uploaded — over the same chat engine, with a call's turn-taking:
start, speak, hear the reply, hang up, and the conversation is closed with a duration.

The API is missing from Firefox and unreliable on mobile, so **every path degrades to typing**. A
call mode that only works in Chrome is one half the customers cannot try. Phase 21 replaces this with
real telephony.

## What was built

| File | What it is |
| --- | --- |
| `src/lib/llm.js` → `completeStream` | The chain walk, yielding tokens; failover only before the first |
| `src/lib/sse.js` | The event-stream transport, the headers, the heartbeat, the disconnect signal |
| `src/services/agent-graph.service.js` → `answerQuestionStream` | The graph with the hold-back |
| `src/services/conversation.service.js` | `askStream`, `rateMessage`, `rateConversation`, `closeConversation` |
| `POST /v1/tenant/chat/stream` `/chat` | One turn, streamed or not — same body, so a client switches by URL |
| `POST /v1/tenant/messages/:id/feedback` | A verdict on one answer |
| `POST /v1/tenant/conversations/:id/rating` `/close` | The visit as a whole |
| `frontend/.../Playground.jsx` | Chat and call modes, draft toggle, feedback, live trace |
| `frontend/src/lib/api/chat.js` | The SSE client, over a POST |

## Tests

- `tests/integration/chat.test.js` — 31. Real Postgres, pgvector, retrieval and routes; the model
  scripted five characters at a time so the hold-back is genuinely exercised. Every guardrail case
  asserted against what was *sent*, refusals, a mid-stream collapse, feedback, closing, the raw SSE
  body, draft mode, isolation, and eight simultaneous conversations in both modes.
- `tests/unit/llm.test.js` — 9 more, against the real `completeStream` with a stubbed `fetch`: frame
  reassembly across chunk boundaries, malformed frames, usage, retirement, and that failover stops
  once tokens have been sent.
- `frontend/tests/playground.test.jsx` — 20. The parser (including the split-frame case) and what the
  screen does with a `replace`.

Backend 870 passing, frontend 75.

## Three bugs found while building this

**`openConversation` did not check the agent belonged to the tenant.** The graph checked it, but
only *after* a conversation row had been created — so asking with another workspace's agent id left
a conversation attached to an agent the asker does not own, then failed. Nothing leaked, but the row
is a lie about who talked to whom, and it is the kind that reaches a report. Affected the
non-streaming `ask()` too.

**The streaming route sent 200 before validating.** Once a 200 is out there is no status code left,
so an agent that is not the caller's came back as a successful response carrying an error event. The
agent and the draft are now both resolved before the stream opens.

**The client sent `conversationId: null` on the first turn of every conversation.** The schema takes
a uuid or nothing, and `null` is neither — a 422 on the first message only, which is exactly the kind
of bug that survives a demo.

## Not done here

- The embeddable widget and its public key are Phase 25; this is the playground, behind tenant auth.
- Rate limiting per end user. The platform limiter covers the authenticated tenant; per-visitor
  limits belong with the widget, where visitors exist.
- Usage metering per answer. Phase 22.
