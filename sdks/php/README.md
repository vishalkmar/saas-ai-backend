# nexatechinnovationagent/sdk

Official PHP SDK for the Nexatech Innovation Agent platform v1 API.

cURL only, no framework dependencies. PHP 8.0 or later.

```bash
composer require nexatechinnovationagent/sdk
```

## Ask a question

```php
use NexatechInnovationAgent\AgentClient;

$client = new AgentClient(getenv('AGENT_API_KEY'), [
    'base_url' => 'https://api.yourdomain.com/v1',
]);

$result = $client->ask('Do you deliver on Sundays?');

echo $result['answer'];
```

### `answered => false` is not an error

```php
if (!$result['answered']) {
    // The agent could not find this in your documents and declined to guess.
    // That is the product working. $result['reason'] says why.
}
```

This never throws. An SDK that threw here would teach your code to catch and
ignore the one thing it should be reading.

### Code in an answer

`$result['description']` is the explanation without code; `$result['code']` is a
list of `['language' => 'html', 'content' => '...']`, one per code block quoted.

## Stream it

```php
$client->stream('Do you deliver on Sundays?', function (array $event) {
    if ($event['type'] === 'delta') {
        echo $event['text'];
        flush();
    }
});
```

A callback rather than a generator: a generator holding a cURL handle has to be
fully drained or the connection leaks, and a `foreach` with a `break` in it is
the most natural thing in the world to write.

A failure part-way through a stream is thrown as an `AgentError`.

## Continue a conversation

Use your own thread id — a ticket number, a session — and you never have to
store ours:

```php
$client->ask('And on public holidays?', ['externalId' => "ticket-{$ticket->id}"]);
```

## Errors

```php
use NexatechInnovationAgent\AgentError;

try {
    $client->ask('Hello?');
} catch (AgentError $error) {
    $error->code();       // branch on this, never on the message
    $error->requestId();  // quote this when reporting a problem
    $error->retryable();
}
```

`429` and `5xx` are retried automatically with backoff, honouring `Retry-After`.
A network failure is **not** retried: the request may have arrived, and asking
again could mean two answers and two charges for one question.

TLS verification is always on. There is no option to turn it off.

## Everything else

```php
$client->me();                     // what this key can do
$client->agents();
$client->conversations(['limit' => 20]);
$client->conversation($id);
$client->closeConversation($id);

$client->documents();
$client->addDocument('Delivery policy', '...');
$client->addWebsite('https://example.com/help', ['depth' => 2]);
$client->deleteDocument($id);

$client->usage();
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

`$client->me()` tells you which ones you have.

## Versioning

This SDK's `1.x` tracks the frozen `v1` API. See
[`docs/api-versioning.md`](../../docs/api-versioning.md).
