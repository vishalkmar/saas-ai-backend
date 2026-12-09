import pino from 'pino';

import { env, isDevelopment, isTest } from '../config/env.js';
import { getContext } from './request-context.js';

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
  // Security phase: one-time codes, challenges, 2FA material, signed headers.
  'emailCode',
  'otp',
  'challenge',
  'totpSecret',
  'totpPendingSecret',
  'totpRecoveryCodes',
  'recoveryCodes',
  'refreshTokenHash',
  'tokenHash',
  'codeHash',
  'currentPassword',
  'newPassword',
  '*.emailCode',
  '*.otp',
  '*.challenge',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.apiKey',
  '*.totpSecret',
  '*.recoveryCodes',
  '*.currentPassword',
  '*.newPassword',
  'req.headers["x-bot-proof"]',
  'req.headers["x-webhook-signature"]',
  'req.headers["x-hub-signature-256"]',
  'req.headers["x-telegram-bot-api-secret-token"]',
  'req.headers["x-twilio-signature"]',
  'res.headers["set-cookie"]',
];

/**
 * Everything but the destination, exported so a test can build a logger with
 * exactly these rules writing somewhere it can read.
 */
export const loggerOptions = {
  level: isTest ? 'silent' : env.LOG_LEVEL,
  base: { service: 'api', env: env.NODE_ENV, ...(env.RELEASE ? { release: env.RELEASE } : {}) },
  /*
   * Every line written while a request is in flight carries its request id and
   * tenant (Phase 32, module 32.06). That is what makes aggregated logs usable:
   * one search for a request id returns the HTTP line, the service lines, the
   * job it queued and the error — across instances, without anyone having
   * remembered to pass the id along.
   */
  mixin() {
    const context = getContext();
    if (!context) return {};
    return context.tenantId
      ? { requestId: context.requestId, tenantId: context.tenantId }
      : { requestId: context.requestId };
  },
  redact: { paths: redactPaths, censor: '[redacted]' },
  timestamp: pino.stdTimeFunctions.isoTime,
  formatters: {
    level: (label) => ({ level: label }),
  },
};

export const logger = pino({
  ...loggerOptions,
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
