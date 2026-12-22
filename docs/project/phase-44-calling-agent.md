# Phase 44 — The calling agent

Asked by the owner on 2026-12-21: beside the chat agents, each workspace gets **one** AI that phones
people. It needs its own console (opening it swaps the dashboard, the way a cloud provider's services
do): language, tone, voice, accent, training, campaigns with per-person data, a list of calls whose
result the AI marks itself, conversions for lead calls, timings — and a side for our staff to approve,
limit and cost it.

## How a call works

Twilio does the listening and speaking; we do the thinking. No media socket, and no speech keys.

1. The dialler (`calling-line.service.js`) claims a queued `PhoneCall` and asks Twilio to ring.
2. Twilio posts to `/v1/voice/agent/calls/:id/answer`. We reply with TwiML: the opening, then
   `<Gather input="speech">`.
3. Each thing the person says arrives at `…/turn`; `calling-brain.service.js` answers with
   `{ say, action, collected }`, where action is `continue`, `end` or `transfer`.
4. `…/status` closes the call: bills whole minutes once, then a second model call writes the summary,
   outcome, conversion and what was learned.

Every webhook must be signed with the auth token of the account *that call* was made with, and carry
that call's id. A signature from one workspace's account is worthless against another's call.

The agent's knowledge is a hidden `Agent` with `purpose = 'CALLING'`, trained with the normal pipeline.
Every list, count, limit and fallback of chat agents filters `purpose = 'CHAT'`: **new code that lists
agents must too.**

## Who may ring a real phone

`readiness()` in `calling.service.js` is the one place that decides; the screen shows it and the dialler
obeys it: phone connected, approved by staff, minutes left, public https `API_PUBLIC_URL`, a model
available, agent switched on. Then, per call: calling hours (never outside 9–21, whatever is typed),
daily limit, lines at once, allowed country codes, and the do-not-call list.

Not switchable off: the first sentence says who is calling and that it is an automated assistant;
recording is announced; starting a campaign records who confirmed consent; asking not to be called
puts the number on the do-not-call list.

The 9–21 window is a product default, not a legal opinion. For India, TRAI's 140/1600-series and
consent rules are between the customer, their provider and their lawyer; the console says so.

## Money

Minutes are metered as `CALL_MINUTES`, which plans already include (`monthlyCallMinutes`) and price
beyond that (`overagePerCallMinuteMinor`, now editable in Plans & Pricing). With no price, calls stop when
the minutes are used. AI cost is kept per call. Line cost counts only for workspaces calling on our account.

Staff see figures, never conversations.

## Screens

- `/app/calling` — dashboard, calls, voice & script, training centre, test call, phone & go live, campaigns.
- `/admin/calling` — approvals, limits, numbers, use, tokens, cost, extra minutes to bill.

Permissions: workspace `calling:read|operate|manage` (Owner all, Editor read and operate, Developer read),
staff `calling:read|manage`.

## Setting up real calls

| What | Where |
| --- | --- |
| Public https address of the API | `API_PUBLIC_URL` |
| Scheduled calls and second tries | `SCHEDULER_ENABLED=true` (job `calling:dial`, every minute) |
| A number | the customer's own Twilio account, or ours: `TELEPHONY_ACCOUNT_SID`, `TELEPHONY_AUTH_TOKEN`, then give the workspace a number on `/admin/calling` |
| Answering calls | paste the two addresses from Phone & Go Live into the number's voice settings (own account); for our numbers, the same two addresses |

## Found on the way

- Two session refreshes sent together signed the person out (React's StrictMode, or two tabs). The
  browser now sends one at a time, across tabs.
- A call added while the dialler was running waited for the next sweep. It now runs again.
- `DataTable` could widen a phone's page through screen-reader-only text.

## Not verified

- **No real phone has rung.** Twilio was a stand-in that signs its webhooks the same way; the first real
  call should go to a colleague.
- The fixed sentences in the regional languages were translated here, not by native speakers.
