import pino from 'pino';

import { env, isDevelopment, isTest } from '../config/env.js';

/**
 * Keys that must never reach a log line, at any depth. Pino redacts these
 * before serialisation, so an accidental `logger.info({ user })` cannot leak a
 * password hash or a tenant's WhatsApp token into log aggregation (Phase 32).
 */
const redactPaths = [
  'password',
  'passwordHash',
  'password_hash',
  'token',
  'accessToken',
  'refreshToken',
  'apiKey',
  'keyHash',
  'secret',
  'credentials',
  'authorization',
  'cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  '*.password',
  '*.passwordHash',
  '*.secret',
  '*.credentials',
];

export const logger = pino({
  level: isTest ? 'silent' : env.LOG_LEVEL,
  base: { service: 'api', env: env.NODE_ENV },
  redact: { paths: redactPaths, censor: '[redacted]' },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level: (label) => ({ level: label }),
  },
  ...(isDevelopment
    ? {
        transport: {
          target: 'pino-pretty',
          options: { colorize: true, translateTime: 'HH:MM:ss.l', ignore: 'pid,hostname,service,env' },
        },
      }
    : {}),
});

/**
 * Child logger bound to a subsystem, so log lines are filterable by module.
 * @param {string} name
 */
export function createLogger(name) {
  return logger.child({ module: name });
}
