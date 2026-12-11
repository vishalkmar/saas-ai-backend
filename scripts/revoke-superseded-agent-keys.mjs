/**
 * One-off (2026-12-10): every AI agent keeps exactly one test key and one live
 * key. Agents made before key rotation existed may hold several of each; this
 * keeps the newest of each type per agent and revokes the rest. Idempotent.
 *
 *   node scripts/revoke-superseded-agent-keys.mjs
 */
import 'dotenv/config';

const { runAsSystem } = await import('../src/lib/tenant-scope.js');
const { prisma } = await import('../src/lib/prisma.js');
const { revokeSupersededAgentKeys } = await import('../src/services/agent.service.js');

const revoked = await runAsSystem('revoke superseded agent keys', () => revokeSupersededAgentKeys());
console.log(`Revoked ${revoked} superseded agent key(s).`);
await prisma.$disconnect();
process.exit(0);
