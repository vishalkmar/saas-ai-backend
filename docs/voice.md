# Voice

How a spoken conversation works, what it costs, and what it deliberately does not do.

## The shape

```
  BROWSER                                      TELEPHONE
  microphone                                   provider's media stream
     │ MediaRecorder + turn detection             │ 20ms µ-law frames
     │ (in the page — silence never uploads)      │ UtteranceDetector
     ▼                                            ▼
  POST /voice/calls/:id/utterance            MediaStream → µ-law → PCM → WAV
     └──────────────┬─────────────────────────────┘
                    ▼
            handleUtterance()          ← one complete clip of one person speaking
                    │
              transcribe (STT)
                    │
              ask()  ← the Phase 18 agent: same retrieval, persona, guardrails
                    │
        ┌───────────┴───────────┐
   transfer?                 speak (TTS)
        │                        │
   notify the workspace     back to the caller
```

Both transports converge at `handleUtterance`, which takes one finished
utterance. Everything above that line is transport; nothing below it knows which
one it was.

## The agent is the Phase 18 agent

Not a voice-specific variant. A transcript is a question, `ask()` answers it with
the same retrieval, the same persona, the same restricted topics and the same
refusal, and the answer is then spoken.

An agent that behaved differently on the phone would be one nobody could reason
about — and in practice it would be the voice version that quietly lost the
guardrails.

## What is configured, and what happens without it

| Variable | Without it |
| --- | --- |
| `STT_BASE_URL` `STT_MODEL` `STT_API_KEY` | **Calls are refused.** A call needs to hear; there is no useful degraded mode. |
| `TTS_BASE_URL` `TTS_MODEL` `TTS_API_KEY` | Calls work and the agent answers **in writing**. A transcript with no sound is a usable conversation; an error is not. |
| `VOICE_RECORDING_ENABLED` | Nothing is recorded, whatever a client asks for. Off by default. |
| `TELEPHONY_PROVIDER` | The browser path works; there is no phone number. |
| `TELEPHONY_AGENT_ID` | An inbound call is **refused** rather than routed to a guess. See below. |

`GET /v1/tenant/voice/capability` reports all of this, and the UI asks before it
offers a microphone — a button that produces silence is worse than one that is
not there.

## Decisions worth remembering

**Turn detection is energy with hysteresis, not a model.** Proper voice activity
detection is a WASM download and a per-frame inference budget. On a telephone
line — 8 kHz, one channel, a caller who is either speaking or not — an RMS
threshold with a silence window is genuinely enough.

The two numbers that matter: a **700ms** pause ends a turn (shorter interrupts
anybody who pauses to think, which is the most irritating thing a voice agent
does), and anything under **250ms** of sound is a cough rather than a sentence.
The browser and the server use the same numbers on purpose.

**RMS, never peak.** A single click is as loud as audio gets and means nothing. A
detector keyed on peaks treats every crackle on the line as somebody speaking.

**Frames are decoded before they are measured.** µ-law is logarithmic, so its
byte values have no linear relationship to loudness. Measuring energy on the raw
bytes reports near-silence as loud and ends every turn in the wrong place — a
working-looking call with unusable transcripts.

**The µ-law table is generated, not pasted.** 256 hand-copied constants are 256
chances to transpose a digit, and one wrong entry is a faint distortion nobody
traces back to a table.

**A WAV header is 44 bytes and all of the meaning.** Bare µ-law frames have no
container, so nothing downstream knows the sample rate. Label 8 kHz audio as
16 kHz and every word comes back wrong, confidently, with no error anywhere.

**Silence before the first word is discarded, not buffered.** A caller who waits
ten seconds would otherwise have ten seconds prepended to their utterance — paid
for by the second at the transcription API, and harder to decode.

**The agent's own voice is filtered out.** A telephone line is one channel, so
the agent hears itself. Without the guard it transcribes itself, answers its own
answer, and the call runs away. Barge-in — letting a caller interrupt — needs
echo cancellation and a real provider account to test against; it is not here.

**Answers are cleaned before they are spoken.** A voice reads `[1]` aloud as
"bracket one" and `**thirty days**` as "asterisk asterisk". Citation markers are
for a screen. `toSpokenChunks` strips them and splits on sentence endings that
are followed by whitespace, so `₹1.50` and `e.g.` survive intact.

**Sentence-at-a-time synthesis, not streamed audio.** A reader skims the first
sentence while the rest arrives; a listener cannot. Synthesising a 400-word
answer in one request is several seconds of silence, and silence on a call reads
as a dropped line.

**Sessions live in memory; transcripts live in Postgres.** A live call belongs to
one process for a few minutes. Persisting per-frame state would write thousands
of rows for something meaningless the moment the call drops. The cost is that a
live call does not survive a deploy — the call ends, and the transcript of what
was said is intact.

## Recording and consent

Off by default, and it takes two things to happen: `VOICE_RECORDING_ENABLED` on
the deployment, and the caller answering the announcement.

The order is the design, on both transports:

1. the announcement is played (telephony: it is the first `<Say>` in the answer
   markup; browser: it is shown before `getUserMedia` is called at all),
2. the caller answers,
3. only then is anything kept.

"We started listening and will stop if you object" is not consent. A caller who
declines has whatever was buffered discarded rather than kept "just this once",
and the call continues normally — declining a recording is not hanging up.

Recording somebody without telling them is illegal in much of the world and a
betrayal everywhere else. Making a customer turn it on means somebody decided to.

## Transfer to a human

Three triggers, checked in this order:

1. **The caller asked.** Non-negotiable. Somebody who says "put me through to a
   human" and is answered by the agent again will not ask a third time; they will
   hang up and tell people.
2. **Two unanswered turns in a row.** One is a gap in the documents. Two is the
   agent going in a circle, and the caller knew before the system did.
3. **A long call still going nowhere.** A guard against a loop neither party can
   break.

The handover line **replaces** the answer rather than following it — reading a
fallback out and *then* offering a person is being told twice that nobody can
help. The conversation is marked `ESCALATED` and `voice.transfer_requested` is
emitted at `CRITICAL` with email on, because a caller is on the line *now* and a
digest reaches somebody after they have hung up.

## Metering

Whole minutes, rounded up, written to `UsageRecord` as `CALL_MINUTES` — which is
how every telco bills and therefore what a customer expects to see. A call is
billed even when the agent could not answer: the line was open and the minutes
were used.

Phase 9's overage calculation already reads this metric, so voice minutes flow
into invoices with no further work.

## Telephony

`TELEPHONY_PROVIDER=none` is the browser path and needs nothing.

The adapter is shaped like Twilio's webhook-plus-media-stream protocol, not out
of favouritism but because Exotel, Plivo and Vonage all copied it — a second
provider is a different `buildAnswer` and a different signature check, not a
different architecture.

**Everything verifiable without an account is real and tested**: the webhook
signature check, the call-control markup, the media-frame protocol, the µ-law
conversion and the turn detection. What cannot be exercised here is a call
actually arriving; that needs a provider account, a purchased number and — in
India — completed business KYC.

### The number maps to one named agent

`TELEPHONY_AGENT_ID`, explicitly. A caller dials a number, not a workspace, and
with one number and many tenants there is no information in the request that says
whose agent should answer. Anything inferred — "the default agent", "the first
active tenant" — would eventually connect one company's caller to another
company's agent, trained on another company's documents, and it would look like a
working phone line the whole time.

A per-tenant number pool is the right answer and is a schema change, not a guess.

### Setting it up

1. Buy a number and complete the provider's verification.
2. Point its voice webhook at `POST {API_PUBLIC_URL}/v1/voice/telephony/incoming`
   and its status callback at `.../status`.
3. Set `TELEPHONY_PROVIDER`, `TELEPHONY_ACCOUNT_SID`, `TELEPHONY_AUTH_TOKEN`,
   `TELEPHONY_NUMBER` and `TELEPHONY_AGENT_ID`.
4. `API_PUBLIC_URL` must be exactly what the provider was configured with — it is
   part of what the signature covers, and it is read from configuration rather
   than reconstructed from the `Host` header, which a caller controls.

## What this is not

- **Barge-in.** A caller cannot talk over the agent. It needs echo cancellation
  tuned against a real line.
- **A media server.** There is no SIP stack and no RTP handling of our own; the
  provider does that and hands us frames.
- **Streaming transcription.** Whisper-shaped APIs are batch. The transcript
  arrives per utterance, which on a turn-taking call is the same thing. Live
  *words* in the browser come from the browser's own recogniser, for display
  only — what the agent answers is always the server's transcript of the real
  audio, because that is what a telephone call would produce too.
- **Voice cloning, or a per-tenant voice.** `TTS_VOICE` is per deployment.

## Files

| File | What it is |
| --- | --- |
| `src/lib/voice/audio.js` | µ-law, WAV, RMS, `UtteranceDetector` — pure, and fully tested |
| `src/lib/media/tts.js` | Speech synthesis and `toSpokenChunks` |
| `src/lib/media/speech.js` | Transcription (shared with Phase 15 ingestion) |
| `src/services/voice.service.js` | Sessions, turns, consent, transfer, recording, metering |
| `src/services/telephony.service.js` | Signature check, call-control markup, `MediaStream` |
| `src/routes/voice.webhook.routes.js` | Inbound calls, signature-guarded |
| `frontend/src/hooks/useMicrophone.js` | Capture and turn detection in the page |
| `frontend/src/components/CallPanel.jsx` | The call UI |
