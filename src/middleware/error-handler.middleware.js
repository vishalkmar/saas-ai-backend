import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';

import { isProduction } from '../config/env.js';
import { AppError, InternalError, NotFoundError, ValidationError, ConflictError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { captureException } from '../lib/observability.js';

const log = createLogger('http');

/** Turn anything thrown anywhere in the stack into an AppError. */
function normalise(err) {
  if (err instanceof AppError) return err;

  if (err instanceof ZodError) {
    return new ValidationError(
      err.issues.map((i) => ({ path: i.path.join('.'), message: i.message, code: i.code })),
    );
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    switch (err.code) {
      case 'P2002':
        return new ConflictError('A record with these details already exists.', {
          fields: err.meta?.target ?? null,
        });
      case 'P2025':
        return new NotFoundError('Record');
      case 'P2003':
        return new ConflictError('This record is still referenced by other data.', {
          field: err.meta?.field_name ?? null,
        });
      default:
        return new InternalError(err);
    }
  }

  if (err instanceof Prisma.PrismaClientValidationError) {
    return new InternalError(err);
  }

  // express.json() body-parser failures arrive as SyntaxError with `.body`.
  if (err instanceof SyntaxError && 'body' in err) {
    return new ValidationError(null, 'Request body is not valid JSON.');
  }

  return new InternalError(err);
}

/** Express identifies an error handler by its four-argument signature. */
export function errorHandler(err, req, res, next) {
  const appError = normalise(err);
  const requestId = req.id ?? null;

  const logPayload = {
    requestId,
    code: appError.code,
    status: appError.status,
    method: req.method,
    path: req.originalUrl,
  };

  if (appError.expected) {
    log.warn(logPayload, appError.message);
  } else {
    log.error({ ...logPayload, err: appError.cause ?? appError }, appError.message);
    captureException(appError.cause ?? appError, { requestId, path: req.originalUrl });
  }

  if (res.headersSent) return next(err);

  res.status(appError.status).json({
    error: {
      code: appError.code,
      message: appError.message,
      details: appError.details ?? null,
      requestId,
      // A stack trace is a map of the server; never ship it to a client.
      ...(isProduction ? {} : { stack: appError.cause?.stack ?? appError.stack }),
    },
  });
}

export function notFoundHandler(req, res) {
  res.status(404).json({
    error: {
      code: 'ROUTE_NOT_FOUND',
      message: `No route matches ${req.method} ${req.originalUrl}.`,
      details: null,
      requestId: req.id ?? null,
    },
  });
}
