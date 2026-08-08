import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { sendMail } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('subscription-notification');

/**
 * Subscription lifecycle emails.
 *
 * These are the messages a customer gets when nothing has gone wrong — a
 * renewal coming up, a trial ending, a cancellation confirmed. That makes the
 * tone different from the dunning sequence in `billing-notification.service.js`:
 * there is nothing to chase, so nothing here creates urgency it has not earned.
 *
 * Two rules worth stating because they are easy to break later:
 *
 * - **A renewal reminder is a courtesy, not a sales pitch.** Its job is to make
 *   sure nobody is surprised by a charge. Upsells belong somewhere else.
 * - **A cancellation confirmation confirms the cancellation.** It says clearly
 *   when access ends and how to undo it, and it does not argue.
 */

export async function sendRenewalReminderEmail({ subscription, daysUntil }) {
  const to = await billingContact(subscription.tenantId);
  if (!to) return;

  const amount = money(subscription.amountMinor, subscription.currency);
  const when = formatDate(subscription.currentPeriodEnd);

  await sendMail({
    to,
    subject: `Your subscription renews on ${when}`,
    tag: 'renewal-reminder',
    text: [
      `Hi,`,
      ``,
      `Your ${subscription.plan.name} subscription renews in ${daysUntil} days, on ${when}.`,
      `We will charge ${amount} to your saved payment method.`,
      ``,
      `Nothing to do if that all looks right. To change plan or cancel:`,
      `${env.APP_PUBLIC_URL}/app/billing`,
    ].join('\n'),
    html: shell(`
      <h1 style="margin:0 0 16px;font-size:20px">Your subscription renews soon</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6">
        Your <strong>${escapeHtml(subscription.plan.name)}</strong> subscription renews in
        ${daysUntil} days, on <strong>${when}</strong>. We will charge
        <strong>${amount}</strong> to your saved payment method.
      </p>
      <p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#4b5563">
        There is nothing to do if that all looks right.
      </p>
      <a href="${env.APP_PUBLIC_URL}/app/billing" style="${button()}">Manage your subscription</a>`),
  });

  log.info({ tenantId: subscription.tenantId, daysUntil }, 'Renewal reminder sent');
}

export async function sendTrialEndingEmail({ subscription, daysUntil }) {
  const to = await billingContact(subscription.tenantId);
  if (!to) return;

  const amount = money(subscription.amountMinor, subscription.currency);
  const when = formatDate(subscription.trialEndsAt);

  await sendMail({
    to,
    subject: `Your trial ends on ${when}`,
    tag: 'trial-ending',
    text: [
      `Hi,`,
      ``,
      `Your free trial of ${subscription.plan.name} ends in ${daysUntil} days, on ${when}.`,
      `After that your subscription starts at ${amount} per ${
        subscription.billingCycle === 'YEARLY' ? 'year' : 'month'
      }.`,
      ``,
      `Everything you have built stays exactly as it is.`,
      ``,
      `Change plan or cancel before then:`,
      `${env.APP_PUBLIC_URL}/app/billing`,
    ].join('\n'),
    html: shell(`
      <h1 style="margin:0 0 16px;font-size:20px">Your trial ends on ${when}</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6">
        Your free trial of <strong>${escapeHtml(subscription.plan.name)}</strong> ends in
        ${daysUntil} days. After that your subscription starts at <strong>${amount}</strong>
        per ${subscription.billingCycle === 'YEARLY' ? 'year' : 'month'}.
      </p>
      <p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#4b5563">
        Everything you have built stays exactly as it is.
      </p>
      <a href="${env.APP_PUBLIC_URL}/app/billing" style="${button()}">Manage your subscription</a>`),
  });

  log.info({ tenantId: subscription.tenantId, daysUntil }, 'Trial-ending reminder sent');
}

export async function sendTrialStartedEmail({ tenant, plan, trialEndsAt }) {
  const to = tenant.contactEmail;
  if (!to) return;

  await sendMail({
    to,
    subject: `Your ${plan.name} trial has started`,
    tag: 'trial-started',
    text: [
      `Hi,`,
      ``,
      `Your ${plan.name} trial is live until ${formatDate(trialEndsAt)}.`,
      `Nothing is charged until then, and we will remind you before it ends.`,
      ``,
      `${env.APP_PUBLIC_URL}/app`,
    ].join('\n'),
    html: shell(`
      <h1 style="margin:0 0 16px;font-size:20px">Your trial has started</h1>
      <p style="margin:0 0 22px;font-size:15px;line-height:1.6">
        Your <strong>${escapeHtml(plan.name)}</strong> trial is live until
        <strong>${formatDate(trialEndsAt)}</strong>. Nothing is charged until then, and we
        will remind you before it ends.
      </p>
      <a href="${env.APP_PUBLIC_URL}/app" style="${button()}">Open your workspace</a>`),
  });
}

/**
 * Confirm a cancellation.
 *
 * States the end date plainly and says how to undo it. It does not ask them to
 * reconsider — a confirmation email that argues is the reason people stop
 * trusting confirmation emails.
 */
export async function sendCancellationEmail({ subscription, endsAt, immediate }) {
  const to = await billingContact(subscription.tenantId);
  if (!to) return;

  const body = immediate
    ? `Your ${subscription.plan.name} subscription has been cancelled and access has ended today. ` +
      `Any unused part of the period you had paid for is on your account as credit.`
    : `Your ${subscription.plan.name} subscription has been cancelled. You keep full access ` +
      `until ${formatDate(endsAt)} — the period you have already paid for.`;

  await sendMail({
    to,
    subject: 'Your subscription has been cancelled',
    tag: 'subscription-cancelled',
    text: [
      `Hi,`,
      ``,
      body,
      ``,
      immediate ? `` : `Changed your mind? You can undo this any time before ${formatDate(endsAt)}:`,
      immediate ? `` : `${env.APP_PUBLIC_URL}/app/billing`,
      ``,
      `Your data is kept safe either way — nothing is deleted when a subscription ends.`,
    ]
      .filter((line) => line !== '')
      .join('\n'),
    html: shell(`
      <h1 style="margin:0 0 16px;font-size:20px">Your subscription has been cancelled</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6">${escapeHtml(body)}</p>
      ${
        immediate
          ? ''
          : `<a href="${env.APP_PUBLIC_URL}/app/billing" style="${button()}">Undo cancellation</a>`
      }
      <p style="margin:22px 0 0;font-size:13px;line-height:1.6;color:#6b7280">
        Your data is kept safe either way — nothing is deleted when a subscription ends.
      </p>`),
  });

  log.info({ tenantId: subscription.tenantId, immediate }, 'Cancellation email sent');
}

export async function sendSubscriptionEndedEmail({ subscription }) {
  const to = await billingContact(subscription.tenantId);
  if (!to) return;

  await sendMail({
    to,
    subject: 'Your subscription has ended',
    tag: 'subscription-ended',
    text: [
      `Hi,`,
      ``,
      `Your ${subscription.plan.name} subscription has now ended.`,
      ``,
      `Your workspace and everything in it is kept safe. If you come back, it will all be`,
      `exactly where you left it — you will not have to train your agent again.`,
      ``,
      `${env.APP_PUBLIC_URL}/app/billing`,
    ].join('\n'),
    html: shell(`
      <h1 style="margin:0 0 16px;font-size:20px">Your subscription has ended</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6">
        Your <strong>${escapeHtml(subscription.plan.name)}</strong> subscription has now ended.
      </p>
      <p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#4b5563">
        Your workspace and everything in it is kept safe. If you come back it will all be
        exactly where you left it — you will not have to train your agent again.
      </p>
      <a href="${env.APP_PUBLIC_URL}/app/billing" style="${button()}">Restart your subscription</a>`),
  });
}

/**
 * One win-back email, weeks after they left.
 *
 * Leads with what they would get back rather than a discount. A customer who
 * churned because the product did not fit is not persuaded by 20% off, and a
 * customer who churned over price will ask for a discount themselves.
 */
export async function sendWinBackEmail({ subscription }) {
  const to = await billingContact(subscription.tenantId);
  if (!to) return;

  await sendMail({
    to,
    subject: `Your ${subscription.tenant.name} workspace is still here`,
    tag: 'win-back',
    text: [
      `Hi,`,
      ``,
      `Your workspace is still exactly as you left it — your agent, its training and`,
      `every document you uploaded.`,
      ``,
      `Restarting takes one click, and you would not be starting over:`,
      `${env.APP_PUBLIC_URL}/app/billing`,
      ``,
      `If we were not the right fit, a one-line reply telling us why would genuinely help.`,
    ].join('\n'),
    html: shell(`
      <h1 style="margin:0 0 16px;font-size:20px">Your workspace is still here</h1>
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6">
        Everything is exactly as you left it — your agent, its training, and every document
        you uploaded.
      </p>
      <p style="margin:0 0 22px;font-size:15px;line-height:1.6;color:#4b5563">
        Restarting takes one click, and you would not be starting over.
      </p>
      <a href="${env.APP_PUBLIC_URL}/app/billing" style="${button()}">Restart your subscription</a>
      <p style="margin:22px 0 0;font-size:13px;line-height:1.6;color:#6b7280">
        If we were not the right fit, a one-line reply telling us why would genuinely help.
      </p>`),
  });

  log.info({ tenantId: subscription.tenantId }, 'Win-back email sent');
}

// -----------------------------------------------------------------------------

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

const button = () =>
  'display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:11px 22px;border-radius:8px;font-size:14px;font-weight:600';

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
