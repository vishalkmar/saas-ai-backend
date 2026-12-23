/**
 * The API's single error vocabulary.
 *
 * Every failure path throws one of these; `errorHandler` is the only place that
 * turns them into an HTTP response, and it always uses the same envelope:
 *
 *   { "error": { "code", "message", "details", "requestId" } }
 *
 * This shape is frozen as part of the public v1 contract (Phase 26) — changing
 * a `code` is a breaking API change.
 */
export class AppError extends Error {
  /**
   * @param {object} params
   * @param {string} params.code      stable machine-readable code, SCREAMING_SNAKE
   * @param {string} params.message   human-readable, safe to show a client
   * @param {number} params.status    HTTP status
   * @param {unknown} [params.details] field errors / extra context
   * @param {Error} [params.cause]     original error, logged but never returned
   */
  constructor({ code, message, status, details, cause }) {
    super(message, { cause });
    this.name = new.target.name;
    this.code = code;
    this.status = status;
    this.details = details;
    /// Expected errors are logged at `warn`; unexpected ones at `error`.
    this.expected = status < 500;
    Error.captureStackTrace?.(this, new.target);
  }
}

export class ValidationError extends AppError {
  constructor(details, message = 'The request payload failed validation.') {
    super({ code: 'VALIDATION_ERROR', message, status: 422, details });
  }
}

export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication is required.') {
    super({ code: 'UNAUTHORIZED', message, status: 401 });
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'You do not have permission to perform this action.', details = undefined) {
    super({ code: 'FORBIDDEN', message, status: 403, details });
  }
}

/**
 * The error every admin route answers while a temporary password is in use.
 * The console reads the code and sends them to the change-password screen.
 */
export class PasswordChangeRequiredError extends AppError {
  constructor() {
    super({
      code: 'PASSWORD_CHANGE_REQUIRED',
      message: 'Choose a new password before using the console.',
      status: 403,
    });
  }
}

export class NotFoundError extends AppError {
  constructor(resource = 'Resource') {
    super({ code: 'NOT_FOUND', message: `${resource} was not found.`, status: 404 });
  }
}

export class ConflictError extends AppError {
  constructor(message = 'The resource is in a conflicting state.', details) {
    super({ code: 'CONFLICT', message, status: 409, details });
  }
}

/**
 * An action that is legal in general but not from the current state — e.g.
 * activating a tenant whose contract has not been signed.
 */
export class InvalidStateError extends AppError {
  constructor(message, details) {
    super({ code: 'INVALID_STATE', message, status: 409, details });
  }
}

export class RateLimitError extends AppError {
  constructor(retryAfterSeconds, message = 'Too many requests. Please slow down.') {
    super({
      code: 'RATE_LIMITED',
      message,
      status: 429,
      details: { retryAfterSeconds },
    });
  }
}

/**
 * The plan the tenant is on does not include the requested capability. Kept
 * distinct from ForbiddenError so the UI can offer an upgrade path rather than
 * an "access denied" dead end.
 */
export class FeatureNotInPlanError extends AppError {
  constructor(featureKey) {
    super({
      code: 'FEATURE_NOT_IN_PLAN',
      message: 'Your current plan does not include this feature.',
      status: 402,
      details: { featureKey },
    });
  }
}

export class QuotaExceededError extends AppError {
  /**
   * @param {string} metric  the limit key (Phase 48.5) or an old quota name
   * @param {number|null} limit
   * @param {number} used
   * @param {{ message?: string, details?: object }} [extra]  what to tell the customer, and where to go
   */
  constructor(metric, limit, used, extra = {}) {
    super({
      code: 'QUOTA_EXCEEDED',
      message: extra.message ?? 'You have used your plan allowance for this billing period.',
      status: 402,
      details: { metric, limit, used, ...(extra.details ?? {}) },
    });
  }
}

/** A call to a third party (Cashfree, Cloudinary, the model provider) failed. */
export class UpstreamError extends AppError {
  constructor(service, cause) {
    super({
      code: 'UPSTREAM_ERROR',
      message: `An upstream service (${service}) is currently unavailable.`,
      status: 502,
      cause,
      details: { service },
    });
  }
}

export class InternalError extends AppError {
  constructor(cause) {
    super({
      code: 'INTERNAL_ERROR',
      message: 'Something went wrong on our side.',
      status: 500,
      cause,
    });
  }
}

/**
 * The security backstop for tenant isolation: thrown when a query is about to
 * run without a tenant scope, or when a loaded row's tenant does not match the
 * caller's. Always a bug, never a user's fault — hence 500, and always logged
 * loudly. See src/lib/tenant-scope.js.
 */
export class TenantIsolationError extends AppError {
  constructor(message, details) {
    super({ code: 'TENANT_ISOLATION_VIOLATION', message, status: 500, details });
    this.expected = false;
  }
}

/**
 * Refuse a missing id before it reaches a query (Phase 32).
 *
 * Prisma treats `where: { id: undefined }` as no filter at all, so a lookup
 * meant for one row quietly matches the first row of the table — or of the
 * tenant, with isolation on. That is how a public-API upload once wrote one
 * document over another under concurrency. A missing id is a bug in the
 * caller, so it is a loud 500, not a 404 that would hide it.
 *
 * @param {unknown} id
 * @param {string} what  for the message, e.g. 'Upload'
 */
export function requireId(id, what) {
  if (typeof id === 'string' && id.length > 0) return;
  throw new InternalError(new Error(`${what} id is missing (got ${id === null ? 'null' : typeof id})`));
}
