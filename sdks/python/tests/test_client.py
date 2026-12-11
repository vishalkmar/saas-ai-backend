"""The Python SDK (modules 26.03, 26.09).

Run with ``python -m unittest discover -s tests``.

Against a stub opener rather than a live server: these are about the SDK's own
behaviour — headers, retries, error mapping, stream parsing, the snake_case to
camelCase conversion — and a test that needed a running platform would be a test
nobody runs. The contract itself is proven server-side.
"""

import io
import json
import sys
import unittest
import urllib.error
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from nexatechinnovationagent import AgentClient, AgentError  # noqa: E402
from nexatechinnovationagent.client import _parse_event_stream  # noqa: E402


class FakeResponse(io.BytesIO):
    """Just enough of an HTTP response for the client to read."""

    def __init__(self, payload, lines=None):
        body = json.dumps(payload).encode("utf-8") if payload is not None else b""
        super().__init__(body)
        self._lines = lines

    def __iter__(self):
        if self._lines is not None:
            return iter(self._lines)
        return super().__iter__()

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        self.close()
        return False


def stub(script):
    """An opener that answers from a script and records what it was asked."""
    calls = []

    def opener(request, timeout=None):
        calls.append(request)
        nxt = script.pop(0)
        if isinstance(nxt, Exception):
            raise nxt
        return nxt

    opener.calls = calls
    return opener


def http_error(status, code, message, headers=None):
    body = json.dumps(
        {"error": {"code": code, "message": message, "details": None, "requestId": "req-1"}}
    ).encode("utf-8")

    return urllib.error.HTTPError(
        "https://api.test/v1/me", status, message, headers or {}, io.BytesIO(body)
    )


def client(script, **options):
    opener = stub(script)
    defaults = {"base_url": "https://api.test/v1", "max_retries": 0, "opener": opener}
    defaults.update(options)
    return AgentClient(api_key="sk_live_test_key_1234567890", **defaults), opener


class Construction(unittest.TestCase):
    def test_refuses_to_be_built_without_a_key(self):
        with self.assertRaises(ValueError):
            AgentClient(api_key="")

    def test_ignores_a_trailing_slash_on_the_base_url(self):
        c, opener = client([FakeResponse({"data": {}})], base_url="https://api.test/v1/")
        c.me()
        self.assertEqual(opener.calls[0].full_url, "https://api.test/v1/me")


class Requests(unittest.TestCase):
    def test_sends_the_key_as_a_bearer_token_and_identifies_itself(self):
        c, opener = client([FakeResponse({"data": {}})])
        c.me()

        request = opener.calls[0]
        self.assertEqual(request.get_header("Authorization"), "Bearer sk_live_test_key_1234567890")
        self.assertTrue(request.get_header("User-agent").startswith("nexatechinnovationagent-python/"))

    def test_unwraps_the_data_envelope(self):
        c, _ = client([FakeResponse({"data": {"answer": "Yes.", "answered": True}})])
        self.assertEqual(c.ask("Do you deliver?")["answer"], "Yes.")

    def test_converts_python_names_to_the_api_s(self):
        """A Python caller writes Python; the API receives JSON."""
        c, opener = client([FakeResponse({"data": {}})])
        c.ask("Hello?", agent_id="agent-1", external_id="ticket-9")

        body = json.loads(opener.calls[0].data.decode("utf-8"))
        self.assertEqual(body, {"question": "Hello?", "agentId": "agent-1", "externalId": "ticket-9"})

    def test_omits_a_none_rather_than_sending_null(self):
        # The API's schemas are strict, and an explicit null is not the same as
        # an omitted optional field.
        c, opener = client([FakeResponse({"data": {}})])
        c.add_document(title="Policy", content="Text", agent_id=None)

        body = json.loads(opener.calls[0].data.decode("utf-8"))
        self.assertNotIn("agentId", body)

    def test_puts_filters_in_the_query_string(self):
        c, opener = client([FakeResponse({"data": []})])
        c.conversations(limit=10, agent_id=None)

        self.assertEqual(opener.calls[0].full_url, "https://api.test/v1/conversations?limit=10")

    def test_escapes_an_id_rather_than_pasting_it_into_a_path(self):
        c, opener = client([FakeResponse({"data": {}})])
        c.conversation("../../admin/tenants")

        self.assertNotIn("admin/tenants", opener.calls[0].full_url)


class Errors(unittest.TestCase):
    def test_raises_with_the_platform_s_own_code(self):
        c, _ = client([http_error(403, "FORBIDDEN", 'This API key does not have the "read" scope.')])

        with self.assertRaises(AgentError) as caught:
            c.conversations()

        self.assertEqual(caught.exception.code, "FORBIDDEN")
        self.assertEqual(caught.exception.status, 403)
        self.assertEqual(caught.exception.request_id, "req-1")

    def test_knows_what_is_worth_retrying(self):
        for status, expected in [(429, True), (503, True), (422, False), (403, False)]:
            c, _ = client([http_error(status, "X", "x")])
            with self.assertRaises(AgentError) as caught:
                c.me()
            self.assertEqual(caught.exception.retryable, expected, f"status {status}")

    def test_survives_an_error_body_that_is_not_json(self):
        error = urllib.error.HTTPError(
            "https://api.test/v1/me", 502, "Bad Gateway", {}, io.BytesIO(b"<html>nope</html>")
        )
        c, _ = client([error])

        with self.assertRaises(AgentError) as caught:
            c.me()

        self.assertEqual(caught.exception.status, 502)

    def test_does_not_swallow_a_refusal(self):
        """``answered=False`` is the agent declining to guess. Not an error."""
        c, _ = client(
            [FakeResponse({"data": {"answer": "I could not find that.", "answered": False, "reason": "no_context"}})]
        )

        result = c.ask("Something unknowable")

        self.assertFalse(result["answered"])
        self.assertEqual(result["reason"], "no_context")


class Retries(unittest.TestCase):
    def test_retries_a_rate_limit_then_succeeds(self):
        c, opener = client(
            [http_error(429, "RATE_LIMITED", "Slow down.", {"Retry-After": "0"}), FakeResponse({"data": {"answer": "Done."}})],
            max_retries=2,
        )

        self.assertEqual(c.ask("Hello?")["answer"], "Done.")
        self.assertEqual(len(opener.calls), 2)

    def test_gives_up_after_the_configured_number_of_attempts(self):
        script = [http_error(503, "UPSTREAM", "Down.", {"Retry-After": "0"}) for _ in range(4)]
        c, opener = client(script, max_retries=2)

        with self.assertRaises(AgentError):
            c.me()

        # The first attempt plus two retries. Not four.
        self.assertEqual(len(opener.calls), 3)

    def test_never_retries_a_network_failure(self):
        """The request may have arrived. Two answers, two charges, one question."""
        c, opener = client([urllib.error.URLError("timed out"), FakeResponse({"data": {}})], max_retries=3)

        with self.assertRaises(AgentError) as caught:
            c.ask("Hello?")

        self.assertEqual(caught.exception.code, "NETWORK")
        self.assertEqual(len(opener.calls), 1)


class Streaming(unittest.TestCase):
    @staticmethod
    def lines(*text):
        return [line.encode("utf-8") for line in text]

    def test_yields_one_dict_per_event(self):
        body = FakeResponse(
            None,
            self.lines(
                "event: conversation\n",
                'data: {"conversationId":"c1"}\n',
                "\n",
                "event: delta\n",
                'data: {"text":"Hello"}\n',
                "\n",
            ),
        )

        self.assertEqual(
            list(_parse_event_stream(body)),
            [
                {"type": "conversation", "conversationId": "c1"},
                {"type": "delta", "text": "Hello"},
            ],
        )

    def test_ignores_keep_alive_comments(self):
        body = FakeResponse(None, self.lines(": keep-alive\n", "\n", "event: delta\n", 'data: {"text":"x"}\n', "\n"))
        self.assertEqual(list(_parse_event_stream(body)), [{"type": "delta", "text": "x"}])

    def test_yields_a_final_event_without_its_blank_line(self):
        body = FakeResponse(None, self.lines("event: done\n", 'data: {"answered":true}\n'))
        self.assertEqual(list(_parse_event_stream(body)), [{"type": "done", "answered": True}])

    def test_raises_a_mid_stream_error_rather_than_yielding_it(self):
        """The 200 has already gone out, so the failure arrives as an event."""
        body = FakeResponse(
            None,
            self.lines(
                "event: delta\n",
                'data: {"text":"partial"}\n',
                "\n",
                "event: error\n",
                'data: {"code":"LLM_UNAVAILABLE","message":"The model is unavailable."}\n',
                "\n",
            ),
        )
        c, _ = client([body])

        seen = []
        with self.assertRaises(AgentError) as caught:
            for event in c.stream("Hello?"):
                seen.append(event)

        self.assertEqual(caught.exception.code, "LLM_UNAVAILABLE")
        # What arrived before the failure is still handed over.
        self.assertEqual(len(seen), 1)

    def test_asks_for_an_event_stream_not_json(self):
        body = FakeResponse(None, self.lines("event: done\n", "data: {}\n", "\n"))
        c, opener = client([body])

        list(c.stream("Hello?"))

        self.assertEqual(opener.calls[0].get_header("Accept"), "text/event-stream")


if __name__ == "__main__":
    unittest.main()
