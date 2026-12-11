# nexatechinnovationagent

Official Node.js SDK for the Nexatech Innovation Agent platform v1 API.

Zero dependencies. Node 18 or later.

```bash
npm install nexatechinnovationagent
```

## Ask a question

```js
import { AgentClient } from 'nexatechinnovationagent';

const client = new AgentClient({
  apiKey: process.env.AGENT_API_KEY,
  baseUrl: 'https://api.yourdomain.com/v1',
});

const result = await client.ask('Do you deliver on Sundays?');

console.log(result.answer);
console.log(result.citations.map((c) => c.label));
```

### Code in an answer

Ask for code ("give me the landing page's HTML") and the answer quotes it from
what the agent was trained on. `description` is the explanation without the
code; `code` is every code block, with its language:

```js
const result = await client.ask('Give me the landing page hero section code');
console.log(result.description); // what it is and what it does
for (const block of result.code) {
  console.log(block.language, block.content); // e.g. 'html', '<section class="hero">…'
}
```

Show `content` as text in a code view; never insert it into a page as HTML.

### `answered: false` is not an error

```js
if (!result.answered) {
  // The agent could not find this in your documents and declined to guess.
  // That is the product working. `result.reason` says why.
}
```

This never throws. An SDK that threw here would teach your code to catch and
ignore the one thing it should be reading.

## Stream it

```js
for await (const event of client.stream('Do you deliver on Sundays?')) {
  if (event.type === 'delta') process.stdout.write(event.text);
}
```

A failure part-way through a stream is raised as an `AgentError`, so you have
one error path rather than two.

## Continue a conversation

Use your own thread id — a ticket number, a session — and you never have to
store ours:

```js
await client.ask('And on public holidays?', { externalId: `ticket-${ticket.id}` });
```

## Errors

```js
import { AgentError } from 'nexatechinnovationagent';

try {
  await client.ask('Hello?');
} catch (error) {
  if (error instanceof AgentError) {
    console.error(error.code);      // branch on this, never on the message
    console.error(error.requestId); // quote this when reporting a problem
    if (error.retryable) { /* … */ }
  }
}
```

`429` and `5xx` are retried automatically with backoff, honouring `Retry-After`.
A network failure is **not** retried: the request may have arrived, and asking
again could mean two answers and two charges for one question.

## Everything else

```js
await client.me();                                    // what this key can do
await client.agents();
await client.conversations({ limit: 20 });
await client.conversation(id);
await client.closeConversation(id);

await client.documents();
await client.addDocument({ title: 'Delivery policy', content: '…' });
await client.addWebsite({ url: 'https://example.com/help', depth: 2 });
await client.deleteDocument(id);

await client.usage();
```

`addDocument` and `addWebsite` return as soon as the content is **accepted**,
not when it is searchable. Poll `documents()` for a `status` of `INDEXED`.

## Scopes

A key carries scopes, and a call outside them is a `403`:

| Scope | Lets the key |
| --- | --- |
| `chat` | ask questions, close conversations |
| `read` | list agents, read transcripts |
| `train` | add and remove documents |
| `reports` | read usage |

`client.me()` tells you which ones you have.

## Versioning

This SDK's `1.x` tracks the frozen `v1` API. See
[`docs/api-versioning.md`](../../docs/api-versioning.md).
