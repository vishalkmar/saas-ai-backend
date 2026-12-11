<?php

declare(strict_types=1);

namespace NexatechInnovationAgent;

/**
 * An error from the API (module 26.04).
 *
 * Branch on {@see code()}, which is machine-readable and stable, never on the
 * message, which is written for a human and may be reworded.
 */
final class AgentError extends \RuntimeException
{
    private string $errorCode;
    private int $status;

    /** @var mixed */
    private $details;

    private ?string $requestId;

    /** @param mixed $details */
    public function __construct(
        string $message,
        string $errorCode = 'UNKNOWN',
        int $status = 0,
        $details = null,
        ?string $requestId = null
    ) {
        parent::__construct($message, $status);

        $this->errorCode = $errorCode;
        $this->status = $status;
        $this->details = $details;
        $this->requestId = $requestId;
    }

    public function code(): string
    {
        return $this->errorCode;
    }

    public function status(): int
    {
        return $this->status;
    }

    /** @return mixed */
    public function details()
    {
        return $this->details;
    }

    /**
     * Quote this when reporting a problem. It is in the platform's logs against
     * the exact request, which turns "it sometimes fails" into something
     * somebody can actually look up.
     */
    public function requestId(): ?string
    {
        return $this->requestId;
    }

    /** True when retrying the identical request could succeed. */
    public function retryable(): bool
    {
        return $this->status === 429 || $this->status >= 500;
    }
}
