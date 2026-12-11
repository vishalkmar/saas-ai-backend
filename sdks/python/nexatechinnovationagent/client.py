"""The official Python SDK for the v1 public API (module 26.03).

Standard library only
---------------------
``urllib`` rather than ``requests`` or ``httpx``. A dependency here becomes a
dependency in every customer's environment, with its own release cadence and its
own pins to fight with — and this client needs nothing those libraries provide
that the standard library does not.

Errors are raised; refusals are not
-----------------------------------
A 4xx or 5xx raises an :class:`AgentError` carrying the platform's own ``code``.
An answer with ``answered=False`` returns normally: the agent declining to guess
is the product working, and raising there would teach every integration to catch
and ignore the one thing it should be reading.
"""

from __future__ import annotations

import json
import random
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Iterator, Optional

__all__ = ["AgentClient", "AgentError"]

VERSION = "1.0.0"

DEFAULT_BASE_URL = "https://api.example.com/v1"
DEFAULT_TIMEOUT = 60.0


class AgentError(Exception):
    """An error from the API.

    Branch on :attr:`code`, which is machine-readable and stable, never on
    :attr:`message`, which is written for a human and may be reworded.
    """

    def __init__(
        self,
        message: str,
        code: str = "UNKNOWN",
        status: int = 0,
        details: Any = None,
        request_id: Optional[str] = None,
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.details = details
        #: Quote this when reporting a problem. It is in the platform's logs
        #: against the exact request, which turns "it sometimes fails" into
        #: something somebody can look up.
        self.request_id = request_id

    @property
    def retryable(self) -> bool:
        """True when retrying the identical request could succeed."""
        return self.status == 429 or self.status >= 500

    def __repr__(self) -> str:  # pragma: no cover - debugging aid
        return f"AgentError(code={self.code!r}, status={self.status}, message={self.message!r})"


class AgentClient:
    """A client for one API key.

    >>> client = AgentClient(api_key="sk_live_...")
    >>> answer = client.ask("Do you deliver on Sundays?")
    >>> answer["answer"]
    'We deliver Monday to Saturday. [1]'
    """

    def __init__(
        self,
        api_key: str,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = DEFAULT_TIMEOUT,
        max_retries: int = 2,
        opener: Optional[Any] = None,
    ) -> None:
        if not api_key:
            raise ValueError("An API key is required.")

        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.timeout = timeout
        self.max_retries = max_retries
        # Injected in tests. Left as None in real use so the client picks up
        # whatever proxy configuration the environment has.
        self._opener = opener

    # -- the API ---------------------------------------------------------------

    def me(self) -> dict:
        """What this key is and what it may do. The call to make when stuck."""
        return self._request("GET", "/me")

    def ask(self, question: str, **options: Any) -> dict:
        """Ask a question.

        ``options`` may carry ``agent_id``, ``conversation_id``, ``external_id``
        and ``end_user`` — named the Python way here and converted on the way
        out, so neither language has to write the other's convention.
        """
        return self._request("POST", "/chat", body={"question": question, **_camel(options)})

    def stream(self, question: str, **options: Any) -> Iterator[dict]:
        """Ask, and yield the answer in pieces.

        Each yielded dict is one event; ``event["type"] == "delta"`` carries a
        fragment of the answer::

            for event in client.stream("Do you deliver on Sundays?"):
                if event["type"] == "delta":
                    print(event["text"], end="", flush=True)
        """
        response = self._send(
            "POST",
            "/chat/stream",
            body={"question": question, **_camel(options)},
            stream=True,
        )

        with response:
            for event in _parse_event_stream(response):
                # A mid-stream failure arrives as an event, because the 200 has
                # already gone out. Raising it gives the caller one error path.
                if event.get("type") == "error":
                    raise AgentError(
                        event.get("message", "The stream failed."),
                        code=event.get("code", "STREAM_FAILED"),
                        status=200,
                        request_id=event.get("requestId"),
                    )
                yield event

    def agents(self) -> list:
        return self._request("GET", "/agents")

    def conversations(self, **query: Any) -> list:
        return self._request("GET", "/conversations", query=_camel(query))

    def conversation(self, conversation_id: str) -> dict:
        return self._request("GET", f"/conversations/{urllib.parse.quote(conversation_id, safe='')}")

    def close_conversation(self, conversation_id: str) -> dict:
        path = f"/conversations/{urllib.parse.quote(conversation_id, safe='')}/close"
        return self._request("POST", path, body={})

    def documents(self, **query: Any) -> list:
        return self._request("GET", "/documents", query=_camel(query))

    def add_document(self, title: str, content: str, agent_id: Optional[str] = None) -> dict:
        """Add a document from text.

        Returns as soon as it is accepted, not when it is searchable — parsing
        and embedding happen afterwards. Poll :meth:`documents` for a ``status``
        of ``INDEXED`` if you need to know when the agent can answer from it.
        """
        return self._request(
            "POST",
            "/documents",
            body={"title": title, "content": content, "agentId": agent_id},
        )

    def add_website(self, url: str, **options: Any) -> dict:
        """Add a website. Crawls in the background; the same caveat applies."""
        return self._request("POST", "/documents/website", body={"url": url, **_camel(options)})

    def delete_document(self, document_id: str) -> dict:
        return self._request(
            "DELETE", f"/documents/{urllib.parse.quote(document_id, safe='')}"
        )

    def usage(self) -> dict:
        return self._request("GET", "/usage")

    # -- transport -------------------------------------------------------------

    def _request(self, method: str, path: str, **kwargs: Any) -> Any:
        response = self._send(method, path, **kwargs)
        with response:
            payload = json.loads(response.read().decode("utf-8") or "{}")
        return payload.get("data")

    def _send(
        self,
        method: str,
        path: str,
        body: Any = None,
        query: Optional[dict] = None,
        stream: bool = False,
    ) -> Any:
        url = self.base_url + path

        if query:
            pairs = {k: v for k, v in query.items() if v is not None}
            if pairs:
                url = f"{url}?{urllib.parse.urlencode(pairs)}"

        payload = None
        if body is not None:
            # None values are dropped rather than sent as nulls: the API's
            # schemas are strict, and an explicit null is not the same as an
            # omitted optional field.
            cleaned = {k: v for k, v in body.items() if v is not None}
            payload = json.dumps(cleaned).encode("utf-8")

        attempt = 0
        while True:
            request = urllib.request.Request(url, data=payload, method=method)
            request.add_header("Authorization", f"Bearer {self.api_key}")
            request.add_header("Content-Type", "application/json")
            request.add_header("Accept", "text/event-stream" if stream else "application/json")
            request.add_header("User-Agent", f"nexatechinnovationagent-python/{VERSION}")

            try:
                opener = self._opener or urllib.request.urlopen
                return opener(request, timeout=self.timeout)
            except urllib.error.HTTPError as http_error:
                error = _to_error(http_error)

                if not error.retryable or attempt >= self.max_retries:
                    raise error from None

                time.sleep(_backoff(attempt, http_error.headers.get("Retry-After")))
                attempt += 1
            except urllib.error.URLError as url_error:
                # A timeout or a dropped socket. Deliberately not retried: the
                # request may have arrived, and asking again could mean two
                # answers and two charges for one question.
                raise AgentError(f"Could not reach the API: {url_error.reason}", code="NETWORK") from None


# =============================================================================


def _to_error(http_error: urllib.error.HTTPError) -> AgentError:
    try:
        payload = json.loads(http_error.read().decode("utf-8"))
        error = payload.get("error", {})
    except (ValueError, AttributeError, UnicodeDecodeError):
        # A proxy returning an HTML error page must not crash the client on its
        # way to reporting the real problem.
        error = {}

    return AgentError(
        error.get("message", f"Request failed with status {http_error.code}."),
        code=error.get("code", "HTTP_ERROR"),
        status=http_error.code,
        details=error.get("details"),
        request_id=error.get("requestId"),
    )


def _backoff(attempt: int, retry_after: Optional[str]) -> float:
    """How long to wait before trying again.

    The server's ``Retry-After`` wins when it sends one — it knows when the
    window resets, and guessing shorter just burns another request. Otherwise
    exponential with jitter, so a hundred clients that failed together do not
    all come back at the same instant.
    """
    if retry_after:
        try:
            seconds = float(retry_after)
            if seconds > 0:
                return min(seconds, 30.0)
        except ValueError:
            pass

    return min(2**attempt * 0.5, 8.0) + random.random() * 0.25


def _parse_event_stream(response: Any) -> Iterator[dict]:
    """Parse a ``text/event-stream`` body.

    Reads line by line rather than buffering the whole body, which is the entire
    point of a stream — a client that waited for the end would be slower than
    the non-streaming endpoint.
    """
    event_type = None
    data: list = []

    for raw_line in response:
        line = raw_line.decode("utf-8").rstrip("\r\n")

        if line == "":
            parsed = _finish_event(event_type, data)
            if parsed is not None:
                yield parsed
            event_type, data = None, []
        elif line.startswith("event:"):
            event_type = line[6:].strip()
        elif line.startswith("data:"):
            data.append(line[5:].strip())

    # Whatever was left when the connection closed, in case the final event
    # arrived without its trailing blank line.
    parsed = _finish_event(event_type, data)
    if parsed is not None:
        yield parsed


def _finish_event(event_type: Optional[str], data: list) -> Optional[dict]:
    if not data:
        return None

    try:
        payload = json.loads("\n".join(data))
    except ValueError:
        # A comment or a keep-alive. Not an error, and not something to yield.
        return None

    return {"type": event_type, **payload}


def _camel(options: dict) -> dict:
    """``agent_id`` in, ``agentId`` out.

    So a Python caller writes Python and a JSON API receives JSON, and neither
    has to adopt the other's convention.
    """
    result = {}

    for key, value in options.items():
        parts = key.split("_")
        result[parts[0] + "".join(part.title() for part in parts[1:])] = value

    return result
