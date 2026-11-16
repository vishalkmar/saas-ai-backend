#!/usr/bin/env node
/**
 * One-off: encrypt webhook signing secrets stored before Phase 30.
 *
 *   node scripts/encrypt-webhook-secrets.mjs            # report only
 *   node scripts/encrypt-webhook-secrets.mjs --apply    # encrypt in place
 *
 * Idempotent: rows already encrypted are skipped, so running it twice, or
 * after a partial run, is safe. Needs FIELD_ENCRYPTION_KEY — the same key the
 * API will decrypt with. Each row is updated only if it still holds the value
 * that was read, so a secret rotated mid-run is never overwritten.
 */
import { encryptionCapability, encryptSecret, isEncrypted } from '../src/lib/field-crypto.js';
import { prisma } from '../src/lib/prisma.js';
import { runAsSystem } from '../src/lib/tenant-scope.js';

const apply = process.argv.includes('--apply');

const capability = encryptionCapability();
if (!capability.available) {
  console.error(capability.reason);
  process.exit(1);
}

const endpoints = await runAsSystem('find webhook secrets', () =>
  prisma.webhookEndpoint.findMany({ select: { id: true, secret: true } }),
);

const plain = endpoints.filter((e) => !isEncrypted(e.secret));
console.log(`${endpoints.length} endpoints, ${plain.length} with an unencrypted secret.`);

if (apply) {
  let done = 0;
  for (const endpoint of plain) {
    const result = await runAsSystem('encrypt a webhook secret', () =>
      prisma.webhookEndpoint.updateMany({
        where: { id: endpoint.id, secret: endpoint.secret },
        data: { secret: encryptSecret(endpoint.secret) },
      }),
    );
    done += result.count;
  }
  console.log(`Encrypted ${done}.`);
} else if (plain.length > 0) {
  console.log('Run again with --apply to encrypt them.');
}

await prisma.$disconnect();
