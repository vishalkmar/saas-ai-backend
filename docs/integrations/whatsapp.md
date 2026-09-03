# WhatsApp Business

How the connector works, what Meta enforces, and how a customer sets it up.

## The one rule that shapes everything

**Meta allows a business to reply freely only within 24 hours of the customer's
last message.** Outside that window a free-form message is rejected with error
`131047`, and the only thing that may be sent is a pre-approved *template*.

This is not a rate limit to work around. It is the difference between a support
channel and a marketing channel, and it is why templates exist as their own path
rather than as a fallback `sendText` reaches for on its own.

A connector that ignored it would work perfectly in testing — where every reply
follows a message by seconds — and fail every time somebody answered an
overnight enquiry. So the window is checked *before* sending, and the refusal
says what to do rather than passing Meta's error code through.

## The shape

```
  customer's phone
        │  message
        ▼
  Meta Cloud API
        │  POST /v1/webhooks/whatsapp     ← one URL, every customer
        ▼
  parse ─▶ which tenant?  (phone_number_id)
        ─▶ verify signature with *that tenant's* app secret
        ─▶ claim the message id           ← a redelivery stops here
        ─▶ 200 to Meta                    ← before answering, always
        ▼
  ask()  ← the Phase 18 agent: same retrieval, persona, guardrails
        ▼
  sendText ─▶ Meta ─▶ customer's phone
```

## Decisions worth remembering

**The tenant is identified before the signature is checked, and it has to be.**
One endpoint serves every customer and each has their own app secret, so there
is no way to verify a request before knowing whose it is. A build that used a
platform-wide secret here would let any connected customer forge messages for
any other.

**Meta gets its 200 before the agent is asked.** Answering takes seconds; Meta
retries anything slower, and a retry storm multiplies whatever went wrong. The
reply happens after the acknowledgement, in a `runWithContext` — a webhook has
no authenticated request behind it, so nothing has set a tenant context and every
scoped query inside `ask()` would otherwise be denied.

**Every message id is claimed once, by a unique constraint.** Not a
read-then-write: two redeliveries arriving together would both pass a check and
both be answered. Answering twice is two model calls, two lines in a customer's
transcript and two notifications on somebody's phone.

**Credentials are encrypted at rest and never come back out.** A read path
reports a secret field as *set* and nothing more — masking the stored value
would mask ciphertext, and masking the real one would mean decrypting on every
read. The plaintext exists only inside `withCredentials`, for the length of one
send. Connecting is **refused outright** if `FIELD_ENCRYPTION_KEY` is not set:
a token that can message a customer's own customers as them is not something to
store in the clear because a deployment was misconfigured.

**A blank field means "leave it alone".** The UI cannot show a token back, so
requiring one on every edit would mean fetching it from Meta again to change a
phone number. The required fields are checked against the *merged* record, not
the patch.

**Whatever a health check returns becomes public.** It is written to `config`,
which the hub shows. A check must return only what a customer may see — a
display name, a quality rating — never anything derived from the credentials it
was handed.

**A message the agent cannot read gets an answer anyway.** A voice note, a
location or a sticker produces "I can only read written messages" rather than
silence, which reads as the business ignoring them. A *caption* on an image is
a real question and is answered normally.

**Quality rating is surfaced.** Meta downgrades a number that gets blocked or
reported, and a number at `RED` stops being able to send. A customer should see
that coming rather than find out when their messages stop.

**Link previews are off.** Meta turns bare URLs into previews, and a preview of
a page the agent merely cited is not what the agent said.

## Setting it up

1. **Create a Meta app** with the WhatsApp product, at
   [developers.facebook.com](https://developers.facebook.com).
2. **Collect four things** from the WhatsApp dashboard:
   - **Phone number ID** — a long number, *not* the phone number itself.
   - **Access token** — a permanent System User token for production; the
     24-hour test token is fine for a first try.
   - **App secret** — from App Settings → Basic. This is what proves an inbound
     webhook really came from Meta.
   - **Verify token** — any phrase you choose. It goes in both ends.
3. **Paste them into Integrations → WhatsApp Business** and connect. The
   connection is checked against Meta immediately; a bad token comes back with
   Meta's own explanation.
4. **Set the webhook in Meta** to the callback URL shown on that screen, with
   the same verify token, and subscribe to the **messages** field.
5. **Send a test.** Message your WhatsApp number from a phone first — a business
   cannot message somebody who has never written — then use the test box.

### Going live

A test number reaches five recipients and its token expires daily. For real
traffic you need: a verified business, a real number added to the WhatsApp
Business Account, and a System User access token that does not expire. Meta's
review takes days, not minutes.

## Templates

The only way to reach somebody outside the 24-hour window. Meta approves the
wording in advance, so only the variables can be filled in at send time:

```
POST /v1/tenant/whatsapp/template
{ "to": "447700900123", "template": "order_update", "variables": ["A-1024", "Friday"] }
```

Template names are lowercase letters, digits and underscores — checked here so a
customer sees why rather than getting `(#132001) Template name does not exist`.

## Endpoints

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/v1/webhooks/whatsapp` | Meta's subscription handshake |
| `POST` | `/v1/webhooks/whatsapp` | Inbound messages and delivery receipts |
| `GET` | `/v1/tenant/integrations` | Everything connected, with status |
| `POST` | `/v1/tenant/integrations` | Connect or update (Owner-only) |
| `POST` | `/v1/tenant/integrations/:id/check` | Ask Meta whether it still works |
| `DELETE` | `/v1/tenant/integrations/:id` | Disconnect and clear the credentials |
| `GET` | `/v1/tenant/whatsapp/status` | Number, verified name, quality, callback URL |
| `POST` | `/v1/tenant/whatsapp/test` | A test message (Owner-only) |
| `POST` | `/v1/tenant/whatsapp/template` | An approved template (Owner-only) |

## What this is not

- **Media replies.** The agent answers in text. An inbound image's caption is
  read; the image itself is not.
- **Interactive messages.** Buttons and list replies are *read* when a customer
  taps one, but the agent does not send them.
- **Per-number routing.** One WhatsApp connection per workspace, one agent
  behind it.
- **Outbound campaigns.** Templates are here for transactional replies. Bulk
  sending is a different product with different Meta rules.

## Files

| File | What it is |
| --- | --- |
| `src/services/whatsapp.service.js` | The Cloud API: signatures, parsing, sending, the window |
| `src/services/whatsapp-channel.service.js` | Inbound → conversation → agent → reply |
| `src/services/integration.service.js` | Per-tenant credentials, encrypted, health-checked |
| `src/lib/field-crypto.js` | AES-256-GCM for stored secrets |
| `src/routes/whatsapp.webhook.routes.js` | The public endpoint |
| `frontend/src/pages/tenant/IntegrationsHub.jsx` | The hub and the setup screen |
