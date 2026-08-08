import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { sendMail } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('contract-notification');

/**
 * Contract lifecycle emails (module 4.05).
 *
 * Phase 10 moves the markup into the template manager and adds `EmailLog`
 * persistence; what stays here is the decision of who is told what, which is a
 * business rule rather than a template concern.
 *
 * Every send is awaited by a `.catch()` at the call site, never inline — a mail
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

  await sendMail({
    to: contract.signerEmail,
    subject: `Your agreement is ready to sign — ${contract.number}`,
    tag: 'contract-sent',
    text: [
      `Hi ${contract.signerName ?? customerName},`,
      ``,
      message ? `${message}\n` : null,
      `Your agreement (${contract.number}) is ready to review and sign:`,
      link,
      ``,
      `Plan:  ${contract.plan?.name ?? ''}`,
      `Term:  ${contract.termMonths} months`,
      contract.expiresAt ? `This link expires on ${formatDate(contract.expiresAt)}.` : null,
      ``,
      `If anything looks wrong, reply to this email before signing.`,
    ]
      .filter((line) => line !== null)
      .join('\n'),
    html: sentHtml({ contract, link, message, customerName }),
  });

  log.info({ contractId: contract.id, to: contract.signerEmail }, 'Contract-sent email dispatched');
}

/**
 * On signature, two different audiences need to hear about it for two different
 * reasons — the customer needs their copy, and the internal team needs to know
 * a deal is ready to activate. Sending one email to both would serve neither.
 */
export async function sendContractSignedEmail(contract) {
  const customerName = contract.lead?.companyName ?? contract.tenant?.name ?? 'there';

  await sendMail({
    to: contract.signerEmail,
    subject: `Signed — ${contract.number}`,
    tag: 'contract-signed',
    text: [
      `Hi ${contract.signerName ?? customerName},`,
      ``,
      `Thank you — we have received your signature on ${contract.number}.`,
      ``,
      `We will set up your workspace and email your login details shortly.`,
      `A copy of the signed agreement is attached to your account and available from your account manager.`,
    ].join('\n'),
    html: signedHtml({ contract, customerName }),
  });

  const internal = await internalRecipients();
  if (internal.length > 0) {
    await sendMail({
      to: internal,
      subject: `Contract signed: ${customerName} (${contract.number})`,
      tag: 'contract-signed-internal',
      text: [
        `${customerName} has signed ${contract.number}.`,
        ``,
        `Plan:      ${contract.plan?.name ?? ''}`,
        `Term:      ${contract.termMonths} months`,
        `Setup fee: ${money(contract.setupFeeMinor, contract.currency)}`,
        `Recurring: ${money(contract.recurringAmountMinor, contract.currency)}`,
        contract.isCustomPricing ? `\nNOTE: this contract uses negotiated pricing.` : null,
        ``,
        `Next step: convert the lead and activate the tenant.`,
        `${env.APP_PUBLIC_URL}/admin/contracts/${contract.id}`,
      ]
        .filter((line) => line !== null)
        .join('\n'),
      html: internalSignedHtml({ contract, customerName }),
    });
  }

  log.info({ contractId: contract.id, internal: internal.length }, 'Contract-signed emails dispatched');
}

async function internalRecipients() {
  // Sales closed it; Finance has to raise the setup invoice against it. Both
  // need to know, and neither should have to poll the dashboard.
  //
  // Not narrowed to the contract's own owner: a signature is a company event,
  // and the person who needs to act on it next is often not the person who sent
  // it. Phase 11's notification preferences will make this configurable.
  const staff = await runAsSystem('find staff to notify about a signature', () =>
    prisma.adminStaff.findMany({
      where: {
        role: { in: ['SALES', 'FINANCE_ADMIN', 'SUPER_ADMIN'] },
        status: 'ACTIVE',
        deletedAt: null,
      },
      select: { email: true },
    }),
  );
  return staff.map((s) => s.email);
}

// -----------------------------------------------------------------------------

const money = (minor, currency = 'INR') =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format((minor ?? 0) / 100);

const formatDate = (value) =>
  value
    ? new Date(value).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' })
    : '';

function shell(inner) {
  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;color:#1f2430">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
    <table role="presentation" width="100%" style="max-width:560px;background:#fff;border-radius:12px;padding:32px">
      <tr><td>${inner}</td></tr>
    </table>
  </td></tr></table>
</body></html>`;
}

function sentHtml({ contract, link, message, customerName }) {
  return shell(`
    <h1 style="margin:0 0 16px;font-size:20px">Your agreement is ready to sign</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Hi ${escapeHtml(contract.signerName ?? customerName)},</p>
    ${
      message
        ? `<p style="margin:0 0 16px;font-size:15px;line-height:1.6;white-space:pre-wrap">${escapeHtml(message)}</p>`
        : ''
    }
    <p style="margin:0 0 22px;font-size:15px;line-height:1.6">
      Agreement <strong>${escapeHtml(contract.number)}</strong> is ready for you to review and sign.
    </p>

    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:22px;font-size:14px">
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Plan</td><td>${escapeHtml(contract.plan?.name ?? '')}</td></tr>
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Term</td><td>${contract.termMonths} months</td></tr>
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Setup fee</td><td>${money(contract.setupFeeMinor, contract.currency)}</td></tr>
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Subscription</td><td>${money(contract.recurringAmountMinor, contract.currency)} / ${contract.billingCycle === 'YEARLY' ? 'year' : 'month'}</td></tr>
    </table>

    <a href="${link}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-size:15px;font-weight:600">Review and sign</a>

    <p style="margin:22px 0 0;font-size:13px;line-height:1.6;color:#6b7280">
      ${contract.expiresAt ? `This link expires on ${formatDate(contract.expiresAt)}. ` : ''}If anything
      looks wrong, reply to this email before signing.
    </p>`);
}

function signedHtml({ contract, customerName }) {
  return shell(`
    <h1 style="margin:0 0 16px;font-size:20px">Thank you — we have your signature</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Hi ${escapeHtml(contract.signerName ?? customerName)},</p>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">
      We have received your signature on <strong>${escapeHtml(contract.number)}</strong>, dated
      ${formatDate(contract.signedAt)}.
    </p>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">
      We will now set up your workspace and email your login details. Your account manager will be in
      touch to arrange the training session.
    </p>`);
}

function internalSignedHtml({ contract, customerName }) {
  return shell(`
    <p style="margin:0 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#6b7280">Contract signed</p>
    <h1 style="margin:0 0 20px;font-size:20px">${escapeHtml(customerName)}</h1>

    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:20px;font-size:14px">
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Contract</td><td>${escapeHtml(contract.number)}</td></tr>
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Plan</td><td>${escapeHtml(contract.plan?.name ?? '')}</td></tr>
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Term</td><td>${contract.termMonths} months</td></tr>
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Setup fee</td><td>${money(contract.setupFeeMinor, contract.currency)}</td></tr>
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Recurring</td><td>${money(contract.recurringAmountMinor, contract.currency)}</td></tr>
      <tr><td style="padding:5px 12px 5px 0;color:#6b7280">Signed by</td><td>${escapeHtml(contract.signerName ?? '')}</td></tr>
    </table>

    ${
      contract.isCustomPricing
        ? `<p style="margin:0 0 20px;padding:12px;background:#fef3c7;border-radius:8px;font-size:14px">
             <strong>Negotiated pricing</strong> — this contract does not use list price.
           </p>`
        : ''
    }

    <a href="${env.APP_PUBLIC_URL}/admin/contracts/${contract.id}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:11px 22px;border-radius:8px;font-size:14px;font-weight:600">Open the contract</a>`);
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
