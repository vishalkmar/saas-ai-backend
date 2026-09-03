# Website widget

A chat bubble on the customer's own website, answering from their agent.

Two lines of HTML, no build step, no npm package, no framework. The customer
pastes a snippet; the widget appears.

---

## Installing it

From **Integrations → Website widget** in the dashboard: pick the agent, list
the websites it may run on, save. The dashboard then shows the snippet:

```html
<script src="https://api.example.com/v1/widget/widget.js"
        data-key="pk_web_…"
        async></script>
```

It goes just before `</body>` on every page the widget should appear on.

`async` matters: the script never blocks the page rendering, and it draws
nothing until its own configuration has loaded.

### The key in that snippet is public

It is in the page source of a public website. Anybody can read it, and no amount
of obfuscation changes that — so it is not treated as a secret anywhere in this
system. It is the one credential the dashboard shows back to the customer,
because hiding it would mean re-issuing a key and re-editing a website every
time somebody loses their snippet, in exchange for nothing.

What stops somebody using a stolen key is the next section.

---

## The domain lock

A widget key only works on the websites the customer registered.

Every request from the widget carries an `Origin` header. A browser sets that
itself and **a page cannot forge it** — so the check is "did this request come
from a site the customer registered", not "does this caller know a string".

- `example.com` covers `example.com` and every subdomain of it:
  `www.example.com`, `shop.example.com`, `app.example.com`.
- It does **not** cover `notexample.com`, or `example.com.attacker.net`. The
  match is on a hostname boundary, not a substring.
- `www.example.com` covers only that host and its subdomains. Registering the
  `www` form and expecting the bare domain to work is the one case that
  surprises people — register `example.com` if you want both.
- A request with **no** `Origin` at all is refused. A public key is only ever
  used from a browser, and a browser always sends one.

A key must have at least one domain. The API refuses to issue one without,
because a key locked to nothing is a key with no protection at all.

### CORS is not the control

These endpoints answer `Access-Control-Allow-Origin: *`, and that is deliberate:
they are called from *customers' own websites*, and there is no list of those to
put in an environment variable. CORS would not have protected anything anyway —
it stops a *page* reading a response, not a server making a request. The domain
lock is the control; the `*` just means the widget works.

No cookies are sent or accepted (`credentials: false`), and nothing here is
authenticated by a session.

---

## Changing the settings

**Changing the domains, or the agent, issues a new key.** Editing the domain
list is exactly what somebody does after a key has been misused, so the old key
has to stop working — which also means the website goes quiet until the new
snippet is pasted in. The dashboard warns about this *before* the save, not
after.

**Changing the appearance keeps the key.** Forcing a customer to re-edit their
website to change a colour would be absurd.

### Appearance

| Field | What it is | Default |
| --- | --- | --- |
| `title` | Header of the open window | `Ask us anything` |
| `subtitle` | Line under the title | `We usually reply straight away` |
| `greeting` | First message, shown before anybody types | `Hello — what can I help you with?` |
| `placeholder` | Text in the empty input | `Type your question…` |
| `launcherLabel` | Text on the closed bubble | `Chat` |
| `primaryColor` | Bubble and header colour | `#2563eb` |
| `position` | `right` or `left` | `right` |
| `showBranding` | "Powered by" line in the footer | `true` |

`primaryColor` must be a full six-digit hex colour. It is interpolated into the
widget's stylesheet, so it is validated strictly rather than passed through —
anything else is refused.

---

## Is it actually installed?

The dashboard says **Live on your site** or **Not yet installed**, from when the
key was last used.

This exists because a customer who pasted the snippet into the wrong template
otherwise has no way to tell "not installed" from "nobody has asked anything
yet", and would go looking in the wrong place. If it says *not yet installed*
after a real page load, the snippet is not on the page that was loaded.

---

## What the widget sends, and what it does not

It sends the question, and a session id it generated itself.

It does **not** read cookies, does not touch `localStorage` for anything but its
own session id, does not read the page it is on, and sends nothing about the
host page beyond the `Origin` the browser attaches. A widget that harvested the
host page would be a widget nobody should install.

### The session id

A random string the visitor's browser keeps in `localStorage`, so a conversation
survives a page change. It is used for continuity and trusted for nothing — the
tenant, the agent and every limit come from the key, never from anything the
browser said.

`localStorage` throws outright in a private window on some browsers, and when a
site is embedded in a third-party iframe with cookies blocked. Every access is
wrapped: in those cases the widget forgets the conversation on each page, which
is better than crashing.

---

## The endpoints

All three are public and unauthenticated apart from the key plus its origin.

### `GET /v1/widget/widget.js`

The script. Served straight from the repository — no bundle, no build step, so
"what is running on my site" has an answer. Cached for an hour and
revalidatable: long enough that a busy site is not refetching it constantly,
short enough that a fix reaches every embedded copy the same day without anybody
editing their website.

### `GET /v1/widget/config?key=pk_web_…`

Colours, wording, and the agent's name. Deliberately small: no tenant id, no
agent id, nothing about the workspace — a page that embeds this learns nothing
it could not already see. Never cached, so a colour change shows up.

Subject to the domain lock, so an unregistered site cannot even read the
customer's wording.

### `POST /v1/widget/chat`

```json
{ "key": "pk_web_…", "question": "Do you deliver on Sundays?", "sessionId": "…" }
```

Answers, with citations:

```json
{
  "data": {
    "answer": "We deliver Monday to Saturday. [1]",
    "answered": true,
    "citations": [{ "label": "Delivery policy", "marker": 1 }],
    "conversationId": "…"
  }
}
```

The response is narrow on purpose. A visitor gets the answer and its sources;
the trace, the model, the token counts and the refusal reason are the customer's
business and are visible to them in the dashboard, not on their own website.

---

## Rate limiting

Twenty messages a minute **per IP**, on top of the tenant's own plan limits.

Every visitor is anonymous and IP is the only signal available. It is imprecise
— an office shares one — so it is set generously enough that a real conversation
never reaches it, and tight enough that a script pointed at somebody's widget key
costs them a handful of answers rather than a month of quota.

Messages count towards the tenant's `MESSAGES` usage exactly as they do on every
other channel.

---

## Turning it off

**Turn off** in the dashboard revokes the key immediately. The snippet can stay
on the website: it will load, fail to configure itself, and draw nothing.
Nothing appears on the page and nothing is written to the visitor's console
beyond a warning.

---

## Troubleshooting

**Nothing appears.** Open the browser console on the page. The widget reports
its problems there and nowhere else — it never draws an error onto somebody's
website.

**"This key is not authorised for this website."** The page's origin is not in
the allow-list. Check for the `www` case above, and note that `localhost` has to
be registered explicitly if you are testing locally.

**It works locally but not in production.** The production hostname was probably
never added. Adding it re-issues the key — paste the new snippet.

**It stopped working after a settings change.** A domain or agent change issues a
new key. Copy the current snippet from the dashboard.

**Styling leaks from my site into the widget, or the other way.** It should not:
the widget renders inside a shadow root, so the host page's CSS cannot reach in
and its own cannot escape. If something does leak, that is a bug worth
reporting.

---

## Related

- [`docs/integrations/whatsapp.md`](./whatsapp.md)
- [`docs/integrations/email.md`](./email.md)
- [`docs/integrations/database.md`](./database.md)
