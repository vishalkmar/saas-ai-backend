import { NotFoundError } from '../lib/errors.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';
import { REALM, revokeSession } from './token.service.js';

/**
 * "Where am I signed in?" — the list and revoke controls behind a security
 * settings screen (module 2.07).
 *
 * A user who suspects a compromise needs to be able to see and cut off other
 * devices themselves, without waiting on support.
 */

/**
 * @param {'ADMIN_STAFF'|'TENANT_USER'} subjectType
 * @param {string} subjectId
 * @param {string} currentSessionId
 */
export async function listSessions(subjectType, subjectId, currentSessionId) {
  const sessions = await runAsSystem('a user listing their own sessions', () =>
    prisma.session.findMany({
      where: {
        ...(subjectType === REALM.ADMIN ? { adminStaffId: subjectId } : { tenantUserId: subjectId }),
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { lastUsedAt: 'desc' },
    }),
  );

  return sessions.map((session) => ({
    id: session.id,
    current: session.id === currentSessionId,
    ipAddress: session.ipAddress,
    userAgent: session.userAgent,
    device: describeDevice(session.userAgent),
    lastUsedAt: session.lastUsedAt,
    createdAt: session.createdAt,
    expiresAt: session.expiresAt,
  }));
}

/**
 * @param {'ADMIN_STAFF'|'TENANT_USER'} subjectType
 * @param {string} subjectId
 * @param {string} sessionId
 */
export async function revokeOwnSession(subjectType, subjectId, sessionId) {
  const session = await runAsSystem('a user revoking their own session', () =>
    prisma.session.findUnique({ where: { id: sessionId } }),
  );

  // Ownership is checked before existence is confirmed, so this endpoint cannot
  // be used to probe whether an arbitrary session id is real.
  const owns =
    subjectType === REALM.ADMIN ? session?.adminStaffId === subjectId : session?.tenantUserId === subjectId;

  if (!session || !owns) throw new NotFoundError('Session');

  await revokeSession(sessionId, 'revoked by the user');

  await recordAudit({
    action: 'auth.session.revoked',
    entityType: 'Session',
    entityId: sessionId,
    after: { ipAddress: session.ipAddress, userAgent: session.userAgent },
  });

  return { revoked: true };
}

/**
 * A rough, honest label. Full UA parsing needs a library and a maintained
 * database; "Chrome on Windows" is enough for someone to recognise their own
 * laptop, which is all this screen has to achieve.
 */
function describeDevice(userAgent) {
  if (!userAgent) return 'Unknown device';

  // Order matters: Edge and Opera both claim to be Chrome, and Chrome claims to
  // be Safari, so the most specific signature has to be tested first.
  const browsers = [
    [/Edg\//, 'Edge'],
    [/OPR\//, 'Opera'],
    [/Chrome\//, 'Chrome'],
    [/Firefox\//, 'Firefox'],
    [/Safari\//, 'Safari'],
  ];
  const systems = [
    [/Windows/, 'Windows'],
    [/Android/, 'Android'],
    [/iPhone|iPad/, 'iOS'],
    [/Mac OS X/, 'macOS'],
    [/Linux/, 'Linux'],
  ];

  const match = (table, fallback) => table.find(([re]) => re.test(userAgent))?.[1] ?? fallback;

  return `${match(browsers, 'Unknown browser')} on ${match(systems, 'Unknown OS')}`;
}
