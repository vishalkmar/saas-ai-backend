# nexatechinnovationagent

Official Python SDK for the Nexatech Innovation Agent platform v1 API.

Standard library only. Python 3.9 or later.

```bash
pip install nexatechinnovationagent
```

## Ask a question

```python
import os
from nexatechinnovationagent import AgentClient

client = AgentClient(
    api_key=os.environ["AGENT_API_KEY"],
    base_url="https://api.yourdomain.com/v1",
)

result = client.ask("Do you deliver on Sundays?")

print(result["answer"])
print([c["label"] for c in result["citations"]])
```

### Code in an answer

`result["description"]` is the explanation without code; `result["code"]` is a
list of `{"language": "html", "content": "..."}`, one per code block the
answer quoted (for example a page's HTML).

### `answered=False` is not an error

```python
if not result["answered"]:
    # The agent could not find this in your documents and declined to guess.
    # That is the product working. result["reason"] says why.
    ...
```

This never raises. An SDK that raised here would teach your code to catch and
ignore the one thing it should be reading.

## Stream it

```python
for event in client.stream("Do you deliver on Sundays?"):
    if event["type"] == "delta":
        print(event["text"], end="", flush=True)
```

A failure part-way through a stream is raised as an `AgentError`, so you have
one error path rather than two.

## Python names in, JSON names out

Write Python; the SDK converts:

```python
client.ask("And on public holidays?", external_id=f"ticket-{ticket.id}")
# sends {"question": "...", "externalId": "ticket-42"}
```

Using your own thread id means you never have to store ours.

## Errors

```python
from nexatechinnovationagent import AgentError

try:
    client.ask("Hello?")
except AgentError as error:
    print(error.code)        # branch on this, never on the message
    print(error.request_id)  # quote this when reporting a problem
    if error.retryable:
        ...
```

`429` and `5xx` are retried automatically with backoff, honouring `Retry-After`.
A network failure is **not** retried: the request may have arrived, and asking
again could mean two answers and two charges for one question.

## Everything else

```python
client.me()                      # what this key can do
client.agents()
client.conversations(limit=20)
client.conversation(conversation_id)
client.close_conversation(conversation_id)

client.documents()
client.add_document(title="Delivery policy", content="...")
client.add_website("https://example.com/help", depth=2)
client.delete_document(document_id)

client.usage()
```

`add_document` and `add_website` return as soon as the content is **accepted**,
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
