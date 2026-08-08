import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { sendMail } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('billing-notification');

/**
 * Billing emails.
 *
 * The dunning sequence is the part worth getting right. A failed payment is
 * usually an expired card, not a customer refusing to pay — so the first
 * messages are helpful and the tone only hardens as the grace period runs out.
 * Leading with "your account will be suspended" on attempt one loses customers
 * who simply needed to update a card.
 */

export async function sendPaymentReceiptEmail(invoice) {
  const to = await billingContact(invoice.tenantId);
  if (!to) return;

  await sendMail({
    to,
    subject: `Payment received — ${invoice.number}`,
    tag: 'payment-receipt',
    text: [
      `Thank you — we have received your payment.`,
      ``,
      `Invoice:  ${invoice.number}`,
      `Amount:   ${money(invoice.amountPaidMinor, invoice.currency)}`,
      `Paid on:  ${formatDate(invoice.paidAt ?? new Date())}`,
      ``,
      `You can download the invoice from Usage & Billing in your dashboard:`,
      `${env.APP_PUBLIC_URL}/app/invoices`,
    ].join('\n'),
    html: shell(`
      <h1 style="margin:0 0 16px;font-size:20px">Payment received</h1>
      <p style="margin:0 0 22px;font-size:15px;line-height:1.6">
        Thank you — we have received your payment of
        <strong>${money(invoice.amountPaidMinor, invoice.currency)}</strong> for invoice
        ${escapeHtml(invoice.number)}.
      </p>
      <a href="${env.APP_PUBLIC_URL}/app/invoices" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:11px 22px;border-radius:8px;font-size:14px;font-weight:600">View your invoices</a>`),
  });
}

/**
 * @param {object} params
 * @param {object} params.subscription
 * @param {object} params.invoice
 * @param {{action: string, graceDays: number}} params.step
 * @param {number} params.attempt
 */
export async function sendDunningEmail({ subscription, invoice, step, attempt }) {
  const to = subscription.tenant?.ownerUser?.email ?? (await billingContact(subscription.tenantId));
  if (!to) return;

  const copy = DUNNING_COPY[step.action] ?? DUNNING_COPY.remind;
  const payLink = `${env.APP_PUBLIC_URL}/app/invoices?invoice=${invoice.number}`;

  await sendMail({
    to,
    subject: copy.subject(subscription.tenant?.name ?? 'your workspace'),
    tag: `dunning-${step.action}`,
    text: [
      copy.greeting,
      ``,
      copy.body({ amount: money(invoice.totalMinor, invoice.currency), graceDays: step.graceDays }),
      ``,
      `Update your payment details and settle it here:`,
      payLink,
      ``,
      `Invoice ${invoice.number} · attempt ${attempt}`,
    ].join('\n'),
    html: shell(`
      <h1 style="margin:0 0 16px;font-size:20px">${escapeHtml(copy.heading)}</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6">${copy.greeting}</p>
      <p style="margin:0 0 22px;font-size:15px;line-height:1.6">
        ${escapeHtml(copy.body({ amount: money(invoice.totalMinor, invoice.currency), graceDays: step.graceDays }))}
      </p>
      <a href="${payLink}" style="display:inline-block;background:${copy.urgent ? '#dc2626' : '#4f46e5'};color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-size:15px;font-weight:600">Update payment details</a>
      <p style="margin:22px 0 0;font-size:12px;color:#6b7280">Invoice ${escapeHtml(invoice.number)}</p>`),
  });

  log.info({ tenantId: subscription.tenantId, action: step.action, attempt }, 'Dunning email sent');
}

const DUNNING_COPY = {
  remind: {
    heading: 'We could not take your payment',
    subject: () => 'We could not take your payment',
    greeting: 'Hi,',
    body: ({ amount }) =>
      `Your payment of ${amount} did not go through. This is usually an expired or replaced card. ` +
      `Nothing has changed on your account — updating your details will settle it.`,
    urgent: false,
  },
  warn: {
    heading: 'Your payment is still outstanding',
    subject: (name) => `Action needed on ${name}`,
    greeting: 'Hi,',
    body: ({ amount, graceDays }) =>
      `We have tried a few times to collect ${amount} and it has not gone through. ` +
      `Your workspace keeps working for another ${graceDays} days while you sort it out.`,
    urgent: false,
  },
  final_warning: {
    heading: 'Your workspace will be suspended',
    subject: (name) => `Final notice — ${name}`,
    greeting: 'Hi,',
    body: ({ amount }) =>
      `We have not been able to collect ${amount}. Access will be suspended shortly if it stays ` +
      `unpaid. Nothing will be deleted, and everything resumes the moment payment goes through.`,
    urgent: true,
  },
};

async function billingContact(tenantId) {
  const tenant = await runAsSystem('find the billing contact', () =>
    prisma.tenant.findUnique({
      where: { id: tenantId },
      include: { ownerUser: { select: { email: true } } },
    }),
  );
  return tenant?.ownerUser?.email ?? tenant?.contactEmail ?? null;
}

const money = (minor, currency = 'INR') =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format((minor ?? 0) / 100);

const formatDate = (value) =>
  new Date(value).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });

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

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
