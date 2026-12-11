<?php

declare(strict_types=1);

namespace NexatechInnovationAgent\Tests;

use NexatechInnovationAgent\AgentClient;
use NexatechInnovationAgent\AgentError;
use PHPUnit\Framework\TestCase;

/**
 * The PHP SDK (modules 26.04, 26.09).
 *
 * Against an injected transport rather than a live server: these are about the
 * SDK's own behaviour — headers, retries, error mapping, stream parsing — and a
 * test that needed a running platform would be a test nobody runs. The contract
 * itself is proven server-side, in `tests/integration/public-api.test.js`.
 */
final class AgentClientTest extends TestCase
{
    /** @var array<int, array<string, mixed>> */
    private array $calls = [];

    /**
     * A transport that answers from a script and records what it was asked.
     *
     * @param array<int, array<string, mixed>> $script
     */
    private function client(array $script, array $options = []): AgentClient
    {
        $this->calls = [];
        $calls = &$this->calls;

        $transport = static function (string $method, string $url, ?string $payload, array $headers, int $timeout, ?callable $onChunk) use (&$script, &$calls): array {
            $calls[] = compact('method', 'url', 'payload', 'headers');

            $next = array_shift($script);
            if ($next === null) {
                throw new \RuntimeException('the stub ran out of responses');
            }

            if (isset($next['chunks']) && $onChunk !== null) {
                foreach ($next['chunks'] as $chunk) {
                    $onChunk($chunk);
                }

                return ['status' => $next['status'], 'body' => '', 'headers' => $next['headers'] ?? []];
            }

            return [
                'status' => $next['status'],
                'body' => json_encode($next['body'] ?? []),
                'headers' => $next['headers'] ?? [],
            ];
        };

        return new AgentClient('sk_live_test_key_1234567890', $options + [
            'base_url' => 'https://api.test/v1',
            'max_retries' => 0,
            'transport' => $transport,
        ]);
    }

    /** @return array<string, mixed> */
    private static function ok($data): array
    {
        return ['status' => 200, 'body' => ['data' => $data]];
    }

    /** @return array<string, mixed> */
    private static function failure(int $status, string $code, string $message, array $headers = []): array
    {
        return [
            'status' => $status,
            'body' => ['error' => ['code' => $code, 'message' => $message, 'details' => null, 'requestId' => 'req-1']],
            'headers' => $headers,
        ];
    }

    // -- construction ---------------------------------------------------------

    public function testRefusesToBeBuiltWithoutAKey(): void
    {
        $this->expectException(\InvalidArgumentException::class);
        new AgentClient('');
    }

    public function testIgnoresATrailingSlashOnTheBaseUrl(): void
    {
        $client = $this->client([self::ok([])], ['base_url' => 'https://api.test/v1/']);
        $client->me();

        self::assertSame('https://api.test/v1/me', $this->calls[0]['url']);
    }

    // -- requests -------------------------------------------------------------

    public function testSendsTheKeyAsABearerTokenAndIdentifiesItself(): void
    {
        $client = $this->client([self::ok([])]);
        $client->me();

        self::assertContains('Authorization: Bearer sk_live_test_key_1234567890', $this->calls[0]['headers']);
        self::assertContains('User-Agent: nexatechinnovationagent-php/' . AgentClient::VERSION, $this->calls[0]['headers']);
    }

    public function testUnwrapsTheDataEnvelope(): void
    {
        $client = $this->client([self::ok(['answer' => 'Yes.', 'answered' => true])]);

        self::assertSame('Yes.', $client->ask('Do you deliver?')['answer']);
    }

    public function testOmitsANullRatherThanSendingIt(): void
    {
        // The API's schemas are strict, and an explicit null is not the same as
        // an omitted optional field.
        $client = $this->client([self::ok([])]);
        $client->addDocument('Policy', 'Text', null);

        $body = json_decode($this->calls[0]['payload'], true);
        self::assertArrayNotHasKey('agentId', $body);
    }

    public function testPutsFiltersInTheQueryString(): void
    {
        $client = $this->client([self::ok([])]);
        $client->conversations(['limit' => 10, 'agentId' => null]);

        self::assertSame('https://api.test/v1/conversations?limit=10', $this->calls[0]['url']);
    }

    public function testEscapesAnIdRatherThanPastingItIntoAPath(): void
    {
        $client = $this->client([self::ok([])]);
        $client->conversation('../../admin/tenants');

        self::assertStringNotContainsString('admin/tenants', $this->calls[0]['url']);
    }

    // -- errors ---------------------------------------------------------------

    public function testThrowsWithThePlatformsOwnCode(): void
    {
        $client = $this->client([self::failure(403, 'FORBIDDEN', 'This API key does not have the "read" scope.')]);

        try {
            $client->conversations();
            self::fail('Expected an AgentError.');
        } catch (AgentError $error) {
            self::assertSame('FORBIDDEN', $error->code());
            self::assertSame(403, $error->status());
            // Quoting this turns "it sometimes fails" into something lookupable.
            self::assertSame('req-1', $error->requestId());
        }
    }

    /** @dataProvider retryableStatuses */
    public function testKnowsWhatIsWorthRetrying(int $status, bool $expected): void
    {
        $client = $this->client([self::failure($status, 'X', 'x')]);

        try {
            $client->me();
            self::fail('Expected an AgentError.');
        } catch (AgentError $error) {
            self::assertSame($expected, $error->retryable(), "status {$status}");
        }
    }

    /** @return array<int, array{int, bool}> */
    public static function retryableStatuses(): array
    {
        return [[429, true], [503, true], [422, false], [403, false]];
    }

    public function testSurvivesAnErrorBodyThatIsNotJson(): void
    {
        // A proxy returning an HTML error page must not crash the client on its
        // way to reporting the real problem.
        $client = $this->client([['status' => 502, 'body' => null]]);

        $this->expectException(AgentError::class);
        $this->expectExceptionMessageMatches('/status 502/');

        $client->me();
    }

    public function testDoesNotSwallowARefusal(): void
    {
        /*
         * `answered => false` is the agent declining to guess — the product
         * working. Throwing here would teach every integration to catch and
         * ignore exactly the thing it should be reading.
         */
        $client = $this->client([self::ok(['answer' => 'I could not find that.', 'answered' => false, 'reason' => 'no_context'])]);

        $result = $client->ask('Something unknowable');

        self::assertFalse($result['answered']);
        self::assertSame('no_context', $result['reason']);
    }

    // -- retries --------------------------------------------------------------

    public function testRetriesARateLimitThenSucceeds(): void
    {
        $client = $this->client(
            [self::failure(429, 'RATE_LIMITED', 'Slow down.', ['retry-after' => '0']), self::ok(['answer' => 'Done.'])],
            ['max_retries' => 2]
        );

        self::assertSame('Done.', $client->ask('Hello?')['answer']);
        self::assertCount(2, $this->calls);
    }

    public function testGivesUpAfterTheConfiguredNumberOfAttempts(): void
    {
        $script = array_fill(0, 4, self::failure(503, 'UPSTREAM', 'Down.', ['retry-after' => '0']));
        $client = $this->client($script, ['max_retries' => 2]);

        try {
            $client->me();
            self::fail('Expected an AgentError.');
        } catch (AgentError $error) {
            // The first attempt plus two retries. Not four.
            self::assertCount(3, $this->calls);
        }
    }

    // -- streaming ------------------------------------------------------------

    public function testParsesOneEventPerBlock(): void
    {
        self::assertSame(
            ['type' => 'delta', 'text' => 'Hello'],
            AgentClient::parseEvent("event: delta\ndata: {\"text\":\"Hello\"}")
        );
    }

    public function testIgnoresAKeepAliveComment(): void
    {
        self::assertNull(AgentClient::parseEvent(': keep-alive'));
    }

    public function testYieldsEventsToTheCallback(): void
    {
        $client = $this->client([
            [
                'status' => 200,
                'chunks' => [
                    "event: conversation\ndata: {\"conversationId\":\"c1\"}\n\n",
                    "event: delta\ndata: {\"text\":\"Hel",
                    "lo\"}\n\n",
                ],
            ],
        ]);

        $seen = [];
        $client->stream('Hello?', static function (array $event) use (&$seen): void {
            $seen[] = $event;
        });

        // The second event was split across two chunks — the subtle part of SSE.
        self::assertSame(
            [
                ['type' => 'conversation', 'conversationId' => 'c1'],
                ['type' => 'delta', 'text' => 'Hello'],
            ],
            $seen
        );
    }

    public function testDeliversAFinalEventWithoutItsBlankLine(): void
    {
        $client = $this->client([['status' => 200, 'chunks' => ["event: done\ndata: {\"answered\":true}"]]]);

        $seen = [];
        $client->stream('Hello?', static function (array $event) use (&$seen): void {
            $seen[] = $event;
        });

        self::assertSame([['type' => 'done', 'answered' => true]], $seen);
    }

    public function testThrowsAMidStreamErrorRatherThanDeliveringIt(): void
    {
        /*
         * By the time the platform knows, the 200 has already been sent — so
         * the failure arrives as an event. Throwing it gives the caller one
         * error path instead of two.
         */
        $client = $this->client([
            [
                'status' => 200,
                'chunks' => [
                    "event: delta\ndata: {\"text\":\"partial\"}\n\n",
                    "event: error\ndata: {\"code\":\"LLM_UNAVAILABLE\",\"message\":\"The model is unavailable.\"}\n\n",
                ],
            ],
        ]);

        $seen = [];

        try {
            $client->stream('Hello?', static function (array $event) use (&$seen): void {
                $seen[] = $event;
            });
            self::fail('Expected an AgentError.');
        } catch (AgentError $error) {
            self::assertSame('LLM_UNAVAILABLE', $error->code());
        }

        // What arrived before the failure is still handed over.
        self::assertCount(1, $seen);
    }

    public function testAsksForAnEventStreamNotJson(): void
    {
        $client = $this->client([['status' => 200, 'chunks' => ["event: done\ndata: {}\n\n"]]]);

        $client->stream('Hello?', static function (array $event): void {
        });

        self::assertContains('Accept: text/event-stream', $this->calls[0]['headers']);
    }
}
