import { env } from '../config/env.js';
import { createLogger } from '../lib/logger.js';
import { sendMail } from '../lib/mailer.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';

const log = createLogger('tenant-notification');

/**
 * Lifecycle emails for a customer account (modules 6.04, 6.09).
 *
 * Phase 10 moves the markup into the template manager; the recipient logic
 * stays here because who hears about an activation is a business rule.
 */

/**
 * "Your account is ready" — the email that hands over the keys.
 *
 * Carries a **set-password link, never a password**. Emailing a credential
 * means it lives in an inbox forever and we knew it once; a single-use link
 * means neither is true.
 */
export async function sendAccountActivatedEmail({ tenant, owner, plan, link }) {
  await sendMail({
    to: owner.email,
    subject: `Your ${tenant.name} workspace is ready`,
    tag: 'account-activated',
    text: [
      `Hi ${owner.firstName},`,
      ``,
      `Your workspace is live on the ${plan.name} plan.`,
      ``,
      `Set your password and sign in:`,
      link,
      ``,
      `This link works once and expires in 14 days. If it lapses, use "Forgot password"`,
      `on the sign-in page and we will send a fresh one.`,
      ``,
      `Once you are in:`,
      `  1. Upload your documents in the AI Training Studio`,
      `  2. Set your agent's persona and tone`,
      `  3. Try it in the Playground, then publish it to your website`,
      ``,
      `Your account manager will be in touch to arrange the training session.`,
    ].join('\n'),
    html: activatedHtml({ tenant, owner, plan, link }),
  });

  log.info({ tenantId: tenant.id, to: owner.email }, 'Account-activated email dispatched');
}

/**
 * Finance needs to raise the setup invoice; Support needs to know a new
 * customer exists before that customer's first ticket arrives.
 */
export async function sendInternalActivationNotice({ tenant, plan, contract, owner }) {
  const recipients = await runAsSystem('find staff to notify about an activation', () =>
    prisma.adminStaff.findMany({
      where: {
        role: { in: ['FINANCE_ADMIN', 'SUPPORT_AGENT', 'SUPER_ADMIN'] },
        status: 'ACTIVE',
        deletedAt: null,
      },
      select: { email: true },
    }),
  );

  if (recipients.length === 0) {
    log.warn({ tenantId: tenant.id }, 'No staff to notify about an activation');
    return;
  }

  await sendMail({
    to: recipients.map((r) => r.email),
    subject: `Activated: ${tenant.name} (${plan.name})`,
    tag: 'activation-internal',
    text: [
      `${tenant.name} is live.`,
      ``,
      `Workspace: ${tenant.slug}`,
      `Plan:      ${plan.name}`,
      `Contract:  ${contract.number}`,
      `Owner:     ${owner.firstName} ${owner.lastName} <${owner.email}>`,
      `Setup fee: ${money(contract.setupFeeMinor, contract.currency)}`,
      `Recurring: ${money(contract.recurringAmountMinor, contract.currency)} / ${
        contract.billingCycle === 'YEARLY' ? 'year' : 'month'
      }`,
      contract.isCustomPricing ? `\nNOTE: negotiated pricing — do not bill list price.` : null,
      ``,
      `Finance: raise the setup invoice against ${contract.number}.`,
      `${env.APP_PUBLIC_URL}/admin/customers/${tenant.id}`,
    ]
      .filter((line) => line !== null)
      .join('\n'),
    html: internalActivationHtml({ tenant, plan, contract, owner }),
  });
}

/** Suspension is not a surprise anyone should discover by failing to log in. */
export async function sendSuspensionEmail({ tenant, reason }) {
  if (!tenant.ownerUser?.email) return;

  await sendMail({
    to: tenant.ownerUser.email,
    subject: `Your ${tenant.name} workspace has been suspended`,
    tag: 'account-suspended',
    text: [
      `Hi ${tenant.ownerUser.firstName},`,
      ``,
      `Access to your workspace has been suspended.`,
      ``,
      `Reason: ${reason}`,
      ``,
      `Your data is safe and nothing has been deleted. Reply to this email or contact your`,
      `account manager and we will get this resolved.`,
    ].join('\n'),
    html: simpleHtml({
      heading: 'Your workspace has been suspended',
      greeting: `Hi ${tenant.ownerUser.firstName},`,
      paragraphs: [
        'Access to your workspace has been suspended.',
        `<strong>Reason:</strong> ${escapeHtml(reason)}`,
        'Your data is safe and nothing has been deleted. Reply to this email or contact your account manager and we will get this resolved.',
      ],
    }),
  });
}

/**
 * Confirm a plan change.
 *
 * Takes the *new* terms explicitly rather than reading them off the
 * subscription, because a scheduled downgrade has not been applied yet — the
 * subscription row still holds the old amount, and an email saying "you are now
 * on Starter" when they are still on Growth until the 31st is worse than no
 * email at all.
 *
 * @param {object} params
 * @param {object} params.tenant
 * @param {object} params.plan            the plan they are moving to
 * @param {number} params.amountMinor     what they will pay under it
 * @param {'MONTHLY'|'YEARLY'} params.billingCycle
 * @param {string} [params.currency]
 * @param {'upgrade'|'downgrade'|'change'} params.direction
 * @param {Date|null} [params.effectiveAt]  set when the change is deferred
 */
export async function sendPlanChangedEmail({
  tenant,
  plan,
  amountMinor,
  billingCycle,
  currency = 'INR',
  direction,
  effectiveAt = null,
}) {
  const owner = await runAsSystem('find the workspace owner', () =>
    prisma.tenantUser.findFirst({ where: { id: tenant.ownerUserId ?? '' } }),
  );
  if (!owner) return;

  const per = billingCycle === 'YEARLY' ? 'year' : 'month';
  const price = money(amountMinor, currency);
  const scheduled = Boolean(effectiveAt);
  const when = scheduled ? formatDate(effectiveAt) : null;

  await sendMail({
    to: owner.email,
    subject: scheduled ? `Your plan changes on ${when}` : `Your plan has changed — now on ${plan.name}`,
    tag: `plan-${direction}`,
    text: [
      `Hi ${owner.firstName},`,
      ``,
      scheduled
        ? `Your workspace moves to the ${plan.name} plan on ${when}, at the end of the period you have already paid for. Nothing changes before then — you keep everything you have today.`
        : `Your workspace has moved to the ${plan.name} plan.`,
      ``,
      scheduled
        ? `From ${when} you will be billed ${price} per ${per}.`
        : `You will be billed ${price} per ${per} from your next billing date.`,
      ``,
      `Your allowances are visible under Usage & Billing in your dashboard.`,
    ].join('\n'),
    html: simpleHtml({
      heading: scheduled ? `Your plan changes on ${when}` : `You are now on ${escapeHtml(plan.name)}`,
      greeting: `Hi ${escapeHtml(owner.firstName)},`,
      paragraphs: [
        scheduled
          ? `Your workspace moves to the <strong>${escapeHtml(plan.name)}</strong> plan on <strong>${when}</strong>, at the end of the period you have already paid for. Nothing changes before then — you keep everything you have today.`
          : `Your workspace has moved to the <strong>${escapeHtml(plan.name)}</strong> plan.`,
        scheduled
          ? `From <strong>${when}</strong> you will be billed <strong>${price}</strong> per ${per}.`
          : `You will be billed <strong>${price}</strong> per ${per} from your next billing date.`,
        'Your allowances are visible under Usage &amp; Billing in your dashboard.',
      ],
    }),
  });
}

// -----------------------------------------------------------------------------

const formatDate = (value) =>
  new Date(value).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric' });

const money = (minor, currency = 'INR') =>
  new Intl.NumberFormat('en-IN', { style: 'currency', currency }).format((minor ?? 0) / 100);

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

function simpleHtml({ heading, greeting, paragraphs }) {
  return shell(`
    <h1 style="margin:0 0 16px;font-size:20px">${heading}</h1>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">${greeting}</p>
    ${paragraphs.map((p) => `<p style="margin:0 0 16px;font-size:15px;line-height:1.6">${p}</p>`).join('')}`);
}

function activatedHtml({ tenant, owner, plan, link }) {
  return shell(`
    <p style="margin:0 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#6b7280">Your account is ready</p>
    <h1 style="margin:0 0 16px;font-size:22px">${escapeHtml(tenant.name)}</h1>

    <p style="margin:0 0 16px;font-size:15px;line-height:1.6">Hi ${escapeHtml(owner.firstName)},</p>
    <p style="margin:0 0 24px;font-size:15px;line-height:1.6">
      Your workspace is live on the <strong>${escapeHtml(plan.name)}</strong> plan. Set your password
      to sign in for the first time.
    </p>

    <a href="${link}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:12px 24px;border-radius:8px;font-size:15px;font-weight:600">Set your password</a>

    <p style="margin:20px 0 28px;font-size:13px;line-height:1.6;color:#6b7280">
      This link works once and expires in 14 days. If it lapses, use “Forgot password” on the sign-in
      page and we will send a fresh one.
    </p>

    <h2 style="margin:0 0 12px;font-size:15px">Once you are in</h2>
    <ol style="margin:0 0 24px;padding-left:20px;font-size:14px;line-height:1.8;color:#4b5563">
      <li>Upload your documents in the AI Training Studio</li>
      <li>Set your agent’s persona and tone</li>
      <li>Try it in the Playground, then publish it to your website</li>
    </ol>

    <p style="margin:0;font-size:13px;line-height:1.6;color:#6b7280">
      Your account manager will be in touch to arrange the training session.
    </p>`);
}

function internalActivationHtml({ tenant, plan, contract, owner }) {
  const row = (label, value) =>
    `<tr>
       <td style="padding:5px 12px 5px 0;color:#6b7280;font-size:13px;white-space:nowrap">${label}</td>
       <td style="padding:5px 0;font-size:14px">${escapeHtml(value)}</td>
     </tr>`;

  return shell(`
    <p style="margin:0 0 4px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:#6b7280">Workspace activated</p>
    <h1 style="margin:0 0 20px;font-size:20px">${escapeHtml(tenant.name)}</h1>

    <table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;margin-bottom:20px">
      ${row('Workspace', tenant.slug)}
      ${row('Plan', plan.name)}
      ${row('Contract', contract.number)}
      ${row('Owner', `${owner.firstName} ${owner.lastName} <${owner.email}>`)}
      ${row('Setup fee', money(contract.setupFeeMinor, contract.currency))}
      ${row(
        'Recurring',
        `${money(contract.recurringAmountMinor, contract.currency)} / ${
          contract.billingCycle === 'YEARLY' ? 'year' : 'month'
        }`,
      )}
    </table>

    ${
      contract.isCustomPricing
        ? `<p style="margin:0 0 20px;padding:12px;background:#fef3c7;border-radius:8px;font-size:14px">
             <strong>Negotiated pricing</strong> — do not bill list price.
           </p>`
        : ''
    }

    <p style="margin:0 0 20px;font-size:14px;line-height:1.6">
      <strong>Finance:</strong> raise the setup invoice against ${escapeHtml(contract.number)}.
    </p>

    <a href="${env.APP_PUBLIC_URL}/admin/customers/${tenant.id}" style="display:inline-block;background:#4f46e5;color:#fff;text-decoration:none;padding:11px 22px;border-radius:8px;font-size:14px;font-weight:600">Open the customer</a>`);
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
