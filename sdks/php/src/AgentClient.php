<?php

declare(strict_types=1);

namespace NexatechInnovationAgent;

/**
 * The official PHP SDK for the v1 public API (module 26.04).
 *
 * ## cURL, and nothing else
 *
 * No Guzzle, no PSR-18 adapter. cURL ships with essentially every PHP
 * installation that can reach the internet, and a dependency here would become
 * a dependency in every customer's `composer.json` — with its own major
 * versions to fight with, in exchange for nothing this class cannot do itself.
 *
 * ## Errors are thrown; refusals are not
 *
 * A 4xx or 5xx throws an {@see AgentError} carrying the platform's own `code`.
 * An answer with `answered => false` returns normally: the agent declining to
 * guess is the product working, and throwing there would teach every
 * integration to catch and ignore the one thing it should be reading.
 */
final class AgentClient
{
    public const VERSION = '1.0.0';

    private const DEFAULT_BASE_URL = 'https://api.example.com/v1';

    private string $apiKey;
    private string $baseUrl;
    private int $timeout;
    private int $maxRetries;

    /** @var callable|null Injected in tests; real use goes through cURL. */
    private $transport;

    /**
     * @param array{
     *   base_url?: string,
     *   timeout?: int,
     *   max_retries?: int,
     *   transport?: callable
     * } $options
     */
    public function __construct(string $apiKey, array $options = [])
    {
        if ($apiKey === '') {
            throw new \InvalidArgumentException('An API key is required.');
        }

        $this->apiKey = $apiKey;
        $this->baseUrl = rtrim($options['base_url'] ?? self::DEFAULT_BASE_URL, '/');
        $this->timeout = $options['timeout'] ?? 60;
        $this->maxRetries = $options['max_retries'] ?? 2;
        $this->transport = $options['transport'] ?? null;
    }

    // -- the API --------------------------------------------------------------

    /** What this key is and what it may do. The call to make when stuck. */
    public function me(): array
    {
        return $this->request('GET', '/me');
    }

    /**
     * Ask a question.
     *
     * @param array<string, mixed> $options agentId, conversationId, externalId, endUser
     */
    public function ask(string $question, array $options = []): array
    {
        return $this->request('POST', '/chat', ['question' => $question] + $options);
    }

    /**
     * Ask, and receive the answer in pieces.
     *
     * A callback rather than a generator, because a generator that owns a cURL
     * handle has to be fully drained or the connection leaks — and a `foreach`
     * with a `break` in it is the most natural thing in the world to write.
     * With a callback, the handle's lifetime is this method's, whatever the
     * caller does.
     *
     * ```php
     * $client->stream('Do you deliver on Sundays?', function (array $event) {
     *     if ($event['type'] === 'delta') {
     *         echo $event['text'];
     *     }
     * });
     * ```
     *
     * @param callable(array): void $onEvent
     */
    public function stream(string $question, callable $onEvent, array $options = []): void
    {
        $buffer = '';
        $failure = null;

        $this->send('POST', '/chat/stream', ['question' => $question] + $options, [], true, function (string $chunk) use (&$buffer, &$failure, $onEvent): void {
            $buffer .= $chunk;

            while (($boundary = strpos($buffer, "\n\n")) !== false) {
                $raw = substr($buffer, 0, $boundary);
                $buffer = substr($buffer, $boundary + 2);

                $event = self::parseEvent($raw);
                if ($event === null) {
                    continue;
                }

                /*
                 * A mid-stream failure arrives as an event, because the 200 has
                 * already gone out. It is captured rather than thrown from
                 * inside the write callback: throwing across cURL's own stack
                 * leaves the handle in an undefined state on some builds.
                 */
                if (($event['type'] ?? null) === 'error') {
                    $failure = new AgentError(
                        $event['message'] ?? 'The stream failed.',
                        $event['code'] ?? 'STREAM_FAILED',
                        200,
                        null,
                        $event['requestId'] ?? null
                    );
                    continue;
                }

                $onEvent($event);
            }
        });

        // Whatever was left when the connection closed, in case the final event
        // arrived without its trailing blank line.
        $trailing = self::parseEvent($buffer);
        if ($trailing !== null && ($trailing['type'] ?? null) !== 'error') {
            $onEvent($trailing);
        }

        if ($failure !== null) {
            throw $failure;
        }
    }

    public function agents(): array
    {
        return $this->request('GET', '/agents');
    }

    /** @param array<string, mixed> $query */
    public function conversations(array $query = []): array
    {
        return $this->request('GET', '/conversations', null, $query);
    }

    public function conversation(string $id): array
    {
        return $this->request('GET', '/conversations/' . rawurlencode($id));
    }

    public function closeConversation(string $id): array
    {
        return $this->request('POST', '/conversations/' . rawurlencode($id) . '/close', []);
    }

    /** @param array<string, mixed> $query */
    public function documents(array $query = []): array
    {
        return $this->request('GET', '/documents', null, $query);
    }

    /**
     * Add a document from text.
     *
     * Returns as soon as it is accepted, not when it is searchable — parsing
     * and embedding happen afterwards. Poll {@see documents()} for a `status`
     * of `INDEXED` if you need to know when the agent can answer from it.
     */
    public function addDocument(string $title, string $content, ?string $agentId = null): array
    {
        $body = ['title' => $title, 'content' => $content];
        if ($agentId !== null) {
            $body['agentId'] = $agentId;
        }

        return $this->request('POST', '/documents', $body);
    }

    /** Add a website. Crawls in the background; the same caveat applies. */
    public function addWebsite(string $url, array $options = []): array
    {
        return $this->request('POST', '/documents/website', ['url' => $url] + $options);
    }

    public function deleteDocument(string $id): array
    {
        return $this->request('DELETE', '/documents/' . rawurlencode($id));
    }

    public function usage(): array
    {
        return $this->request('GET', '/usage');
    }

    // -- transport ------------------------------------------------------------

    /**
     * @param array<string, mixed>|null $body
     * @param array<string, mixed>      $query
     */
    private function request(string $method, string $path, ?array $body = null, array $query = []): array
    {
        $response = $this->send($method, $path, $body, $query);
        $payload = json_decode($response['body'], true);

        return $payload['data'] ?? [];
    }

    /**
     * One HTTP call, with retries.
     *
     * @param array<string, mixed>|null $body
     * @param array<string, mixed>      $query
     * @param callable(string): void|null $onChunk
     * @return array{status: int, body: string, headers: array<string, string>}
     */
    private function send(
        string $method,
        string $path,
        ?array $body = null,
        array $query = [],
        bool $stream = false,
        ?callable $onChunk = null
    ): array {
        $url = $this->baseUrl . $path;

        $filtered = array_filter($query, static fn ($value) => $value !== null);
        if ($filtered !== []) {
            $url .= '?' . http_build_query($filtered);
        }

        // Nulls are dropped rather than sent: the API's schemas are strict, and
        // an explicit null is not the same as an omitted optional field.
        $payload = $body === null
            ? null
            : json_encode(array_filter($body, static fn ($value) => $value !== null), JSON_THROW_ON_ERROR);

        $attempt = 0;

        while (true) {
            $response = ($this->transport ?? [$this, 'curl'])($method, $url, $payload, [
                'Authorization: Bearer ' . $this->apiKey,
                'Content-Type: application/json',
                'Accept: ' . ($stream ? 'text/event-stream' : 'application/json'),
                'User-Agent: nexatechinnovationagent-php/' . self::VERSION,
            ], $this->timeout, $onChunk);

            if ($response['status'] >= 200 && $response['status'] < 300) {
                return $response;
            }

            $error = self::toError($response);

            if (!$error->retryable() || $attempt >= $this->maxRetries) {
                throw $error;
            }

            usleep((int) (self::backoff($attempt, $response['headers']['retry-after'] ?? null) * 1_000_000));
            $attempt++;
        }
    }

    /**
     * @param array<int, string> $headers
     * @return array{status: int, body: string, headers: array<string, string>}
     */
    private function curl(string $method, string $url, ?string $payload, array $headers, int $timeout, ?callable $onChunk): array
    {
        $handle = curl_init($url);
        $responseHeaders = [];
        $body = '';
        $status = 0;

        curl_setopt_array($handle, [
            CURLOPT_CUSTOMREQUEST => $method,
            CURLOPT_RETURNTRANSFER => $onChunk === null,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_TIMEOUT => $timeout,
            CURLOPT_CONNECTTIMEOUT => 10,
            // Certificate verification is never turned off. A "quick fix" here
            // would make every customer's traffic interceptable.
            CURLOPT_SSL_VERIFYPEER => true,
            CURLOPT_SSL_VERIFYHOST => 2,
            CURLOPT_HEADERFUNCTION => static function ($_handle, string $header) use (&$responseHeaders, &$status): int {
                /*
                 * The status line arrives here too, and it has to be picked out
                 * of the headers rather than read afterwards: when streaming,
                 * the write callback runs *before* `curl_exec` returns, and it
                 * needs to know whether what is arriving is events or an error
                 * body.
                 */
                if (preg_match('#^HTTP/S+s+(d{3})#', $header, $matches) === 1) {
                    $status = (int) $matches[1];
                    // A redirect or a 100-continue is followed by another set.
                    $responseHeaders = [];

                    return strlen($header);
                }

                $parts = explode(':', $header, 2);
                if (count($parts) === 2) {
                    $responseHeaders[strtolower(trim($parts[0]))] = trim($parts[1]);
                }

                return strlen($header);
            },
        ]);

        if ($payload !== null) {
            curl_setopt($handle, CURLOPT_POSTFIELDS, $payload);
        }

        if ($onChunk !== null) {
            /*
             * Streaming: cURL hands each chunk over as it arrives, and this
             * returns its length to say "consumed". Buffering the whole body
             * instead would make the streaming endpoint slower than the plain
             * one, which is the opposite of the point.
             */
            curl_setopt($handle, CURLOPT_WRITEFUNCTION, static function ($_handle, string $chunk) use ($onChunk, &$body, &$status): int {
                // A failure status arrives as a JSON body, not as events.
                // Buffer it so the caller gets a proper error rather than an
                // empty stream and no explanation.
                if ($status >= 400) {
                    $body .= $chunk;
                } else {
                    $onChunk($chunk);
                }

                return strlen($chunk);
            });
        }

        $result = curl_exec($handle);
        $status = (int) curl_getinfo($handle, CURLINFO_RESPONSE_CODE) ?: $status;
        $error = curl_error($handle);
        curl_close($handle);

        if ($result === false && $error !== '') {
            // A timeout or a dropped socket. Deliberately not retried: the
            // request may have arrived, and asking again could mean two answers
            // and two charges for one question.
            throw new AgentError('Could not reach the API: ' . $error, 'NETWORK');
        }

        return [
            'status' => $status,
            'body' => is_string($result) ? $result : $body,
            'headers' => $responseHeaders,
        ];
    }

    /** @param array{status: int, body: string, headers: array<string, string>} $response */
    private static function toError(array $response): AgentError
    {
        $payload = json_decode($response['body'], true);
        // A proxy returning an HTML error page must not crash the client on its
        // way to reporting the real problem.
        $error = is_array($payload) ? ($payload['error'] ?? []) : [];

        return new AgentError(
            $error['message'] ?? 'Request failed with status ' . $response['status'] . '.',
            $error['code'] ?? 'HTTP_ERROR',
            $response['status'],
            $error['details'] ?? null,
            $error['requestId'] ?? null
        );
    }

    /**
     * How long to wait before trying again, in seconds.
     *
     * The server's `Retry-After` wins when it sends one — it knows when the
     * window resets, and guessing shorter just burns another request.
     * Otherwise exponential with jitter, so a hundred clients that failed
     * together do not all come back at the same instant.
     */
    private static function backoff(int $attempt, ?string $retryAfter): float
    {
        if ($retryAfter !== null && is_numeric($retryAfter) && (float) $retryAfter > 0) {
            return min((float) $retryAfter, 30.0);
        }

        return min(2 ** $attempt * 0.5, 8.0) + (mt_rand(0, 250) / 1000);
    }

    /** @return array<string, mixed>|null */
    public static function parseEvent(string $raw): ?array
    {
        $type = null;
        $data = [];

        foreach (explode("\n", $raw) as $line) {
            if (str_starts_with($line, 'event:')) {
                $type = trim(substr($line, 6));
            } elseif (str_starts_with($line, 'data:')) {
                $data[] = trim(substr($line, 5));
            }
        }

        if ($data === []) {
            return null;
        }

        $decoded = json_decode(implode("\n", $data), true);

        // A comment or a keep-alive. Not an error, and not something to yield.
        return is_array($decoded) ? ['type' => $type] + $decoded : null;
    }
}
