import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { sendTemplatedEmail } from './email.service.js';

const log = createLogger('contract-notification');

/**
 * Contract lifecycle emails (module 4.05; rewired in Phase 10).
 *
 * Every send is wrapped in a `.catch()` at the call site, never inline — a mail
 * provider outage must not roll back a signature.
 */

/**
 * @param {object} params
 * @param {object} params.contract
 * @param {string} params.link      the one-time signing URL
 * @param {string} [params.message] a personal note from the salesperson
 */
export async function sendContractSentEmail({ contract, link, message }) {
  const customerName = contract.lead?.companyName ?? contract.tenant?.name ?? 'there';

  const result = await sendTemplatedEmail({
    templateKey: 'contract.sent',
    to: contract.signerEmail,
    tenantId: contract.tenantId ?? null,
    /*
     * Keyed on the contract **and the link**. Re-sending a contract issues a
     * fresh token, and that genuinely is a new email — the previous link no
     * longer works, so suppressing it would leave the signatory holding a dead
     * URL and no replacement.
     */
    idempotencyKey: `contract-sent:${contract.id}:${link.slice(-12)}`,
    data: {
      signerName: contract.signerName ?? customerName,
      contractNumber: contract.number,
      contractTitle: contract.title ?? `Agreement ${contract.number}`,
      planName: contract.plan?.name ?? '',
      termMonths: contract.termMonths,
      message: message ?? null,
      signUrl: link,
      expiresAt: contract.expiresAt,
    },
  });

  log.info({ contractId: contract.id, status: result.status }, 'Contract-sent email dispatched');
  return result;
}

/**
 * On signature, two audiences need to hear about it for two different reasons —
 * the customer needs their copy, and the internal team needs to know a deal is
 * ready to activate. One email to both would serve neither.
 */
export async function sendContractSignedEmail(contract) {
  const customerName = contract.lead?.companyName ?? contract.tenant?.name ?? 'there';

  await sendTemplatedEmail({
    templateKey: 'contract.signed',
    to: contract.signerEmail,
    tenantId: contract.tenantId ?? null,
    idempotencyKey: `contract-signed:${contract.id}`,
    data: {
      signerName: contract.signerName ?? customerName,
      contractNumber: contract.number,
      contractTitle: contract.title ?? `Agreement ${contract.number}`,
      signedAt: contract.signedAt,
      ipAddress: contract.signedIpAddress,
      contractUrl: `${env.APP_PUBLIC_URL}/contracts/${contract.number}`,
    },
  });

  for (const staff of await internalRecipients()) {
    await sendTemplatedEmail({
      templateKey: 'contract.signed_internal',
      to: staff,
      tenantId: contract.tenantId ?? null,
      idempotencyKey: `contract-signed-internal:${contract.id}:${staff}`,
      data: {
        companyName: customerName,
        contractNumber: contract.number,
        signerName: contract.signerName,
        signedAt: contract.signedAt,
        planName: contract.plan?.name ?? '',
        contractUrl: `${env.APP_PUBLIC_URL}/admin/contracts/${contract.id}`,
      },
    });
  }

  log.info({ contractId: contract.id }, 'Contract-signed emails dispatched');
}

/** Sales and Super Admin — the people who act on a signed contract. */
async function internalRecipients() {
  const staff = await runAsSystem('find staff to notify about a signature', () =>
    prisma.adminStaff.findMany({
      where: { role: { in: ['SALES', 'SUPER_ADMIN'] }, status: 'ACTIVE', deletedAt: null },
      select: { email: true },
    }),
  );
  return staff.map((s) => s.email);
}
