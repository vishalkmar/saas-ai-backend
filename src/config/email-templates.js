import { button } from '../lib/email-template.js';

/**
 * Every email this platform can send (modules 10.04–10.07).
 *
 * ## Why the defaults live in code
 *
 * The registry is the **source of truth for which templates exist**; the
 * database holds edits. A template somebody deleted from the admin screen must
 * not stop a payment receipt from going out, and a new template added in a
 * release must not need a manual insert on every environment.
 *
 * So: the seed writes these into `EmailTemplate` on first run, admins edit the
 * rows afterwards, and the resolver falls back here if a row is missing. Same
 * shape as `feature-flags.js`, for the same reason — a test asserts every key
 * here is documented in `docs/emails.md`.
 *
 * ## Categories decide who can opt out
 *
 * | Category | Suppressible | What it is |
 * | -------- | ------------ | ---------- |
 * | `transactional` | **never** | Password reset, receipt, contract, anything they asked for or must have |
 * | `lifecycle` | yes | Renewal reminders, trial nudges, quota warnings |
 * | `marketing` | yes | Win-back, announcements |
 *
 * Getting this wrong in the safe direction — marking something transactional
 * that is really marketing — is the abuse people rightly complain about. The
 * test at the bottom of `tests/integration/emails.test.js` asserts the split.
 */

const h1 = (text) => `<h1 style="margin:0 0 16px;font-size:20px;font-weight:600">${text}</h1>`;
const p = (text) => `<p style="margin:0 0 16px">${text}</p>`;
const muted = (text) => `<p style="margin:16px 0 0;font-size:13px;color:#6b7280">${text}</p>`;
/** A small two-column box of facts (Phase 40.9): label on the left, value on the right. */
const detailRows = (rows) =>
  `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 16px;background:#f6f7f9;border-radius:8px">${rows
    .map(
      ([label, value]) =>
        `<tr><td style="padding:8px 14px;font-size:13px;color:#6b7280;width:110px">${label}</td><td style="padding:8px 14px;font-size:14px">${value}</td></tr>`,
    )
    .join('')}</table>`;

export const EMAIL_TEMPLATES = {
  // ---------------------------------------------------------------- accounts
  'account.welcome': {
    name: 'Welcome — account created',
    category: 'transactional',
    subject: 'Set your password for {{tenantName}}',
    description: 'Sent to a workspace owner when their account is provisioned.',
    body: [
      h1('Your workspace is ready'),
      p('Hi {{firstName}},'),
      p(
        '{{tenantName}} has been set up on the AI Agent Platform. Set a password and you are in — ' +
          'nobody here can see it, including us.',
      ),
      button('{{inviteUrl}}', 'Set your password'),
      muted('This link expires in {{expiryHours}} hours. If it has, ask your admin for a new one.'),
    ].join('\n'),
  },

  'account.password_reset': {
    name: 'Password reset',
    category: 'transactional',
    subject: 'Reset your password',
    description: 'Sent on request. Always delivered — never suppressible.',
    body: [
      h1('Reset your password'),
      p('Hi,'),
      p('Use the link below to choose a new password. It is valid for {{expiryMinutes}} minutes.'),
      button('{{resetUrl}}', 'Choose a new password'),
      muted(
        'If you did not ask for this, nothing has changed and you can ignore this message. ' +
          'Your current password still works.',
      ),
    ].join('\n'),
  },

  'staff.invited': {
    name: 'Staff invitation',
    category: 'transactional',
    subject: 'You have been added to the admin console',
    description: 'Sent when a Super Admin adds a member of staff.',
    body: [
      h1('Welcome to the team'),
      p('Hi {{firstName}},'),
      p('You have been given access to the admin console as <strong>{{roleLabel}}</strong>.'),
      p('Choose a password to sign in. The link is valid for {{expiryHours}} hours.'),
      button('{{inviteUrl}}', 'Choose a password'),
      muted('If you were not expecting this, you can ignore it: nothing happens until a password is set.'),
    ].join('\n'),
  },

  'account.activated': {
    name: 'Account activated',
    category: 'transactional',
    subject: 'Your {{planName}} workspace is live',
    description: 'Sent when an admin activates a tenant after contract signature.',
    body: [
      h1('You are live'),
      p('Hi {{firstName}},'),
      p('{{tenantName}} is now active on the <strong>{{planName}}</strong> plan.'),
      button('{{appUrl}}', 'Open your workspace'),
      muted('Your first agent is waiting in the AI Training Studio.'),
    ].join('\n'),
  },

  // --------------------------------------------------------------- contracts
  'contract.sent': {
    name: 'Contract sent for signature',
    category: 'transactional',
    subject: 'Please review and sign — {{contractNumber}}',
    description: 'Sent to the signatory when a contract is issued.',
    body: [
      h1('A contract is ready for you'),
      p('Hi {{signerName}},'),
      p('{{contractTitle}} is ready to review and sign.'),
      button('{{signUrl}}', 'Review and sign'),
      muted('This link is unique to you and expires on {{date expiresAt}}.'),
    ].join('\n'),
  },

  'contract.signed': {
    name: 'Contract signed',
    category: 'transactional',
    subject: 'Signed — {{contractNumber}}',
    description: 'Confirmation to the signatory, with a copy of what was signed.',
    body: [
      h1('Thank you — that is signed'),
      p('Hi {{signerName}},'),
      p('{{contractTitle}} was signed on {{date signedAt}}. A copy is attached to your account.'),
      button('{{contractUrl}}', 'View the contract'),
      muted('Signed from {{ipAddress}}. Keep this email — it is your record of the signature.'),
    ].join('\n'),
  },

  // ----------------------------------------------------------------- billing
  'billing.receipt': {
    name: 'Payment receipt',
    category: 'transactional',
    subject: 'Payment received — {{invoiceNumber}}',
    description: 'Sent when a payment settles an invoice.',
    body: [
      h1('Payment received'),
      p('Thank you — we have received {{money amountMinor currency}} for {{invoiceNumber}}.'),
      p('Paid on {{date paidAt}}.'),
      button('{{invoicesUrl}}', 'Download your invoice'),
    ].join('\n'),
  },

  'billing.payment_failed': {
    name: 'Payment failed',
    category: 'transactional',
    subject: 'We could not take your payment',
    description: 'First step of the dunning sequence. Helpful, not threatening.',
    body: [
      h1('We could not take your payment'),
      p('Hi,'),
      p(
        'Your payment of {{money amountMinor currency}} did not go through. This is usually an ' +
          'expired or replaced card — nothing has changed on your account.',
      ),
      button('{{payUrl}}', 'Update payment details'),
      muted('Invoice {{invoiceNumber}}.'),
    ].join('\n'),
  },

  'billing.payment_overdue': {
    name: 'Payment overdue — final notice',
    category: 'transactional',
    subject: 'Final notice — {{tenantName}}',
    description: 'Last step of dunning, before suspension.',
    body: [
      h1('Your workspace will be suspended'),
      p('Hi,'),
      p(
        'We have not been able to collect {{money amountMinor currency}}. Access will be suspended ' +
          'shortly if it stays unpaid.',
      ),
      p('<strong>Nothing will be deleted</strong>, and everything resumes the moment payment goes through.'),
      button('{{payUrl}}', 'Settle the invoice'),
      muted('Invoice {{invoiceNumber}}.'),
    ].join('\n'),
  },

  // ----------------------------------------------------------- subscriptions
  'subscription.plan_changed': {
    name: 'Plan changed',
    category: 'transactional',
    subject: 'Your plan has changed — now on {{planName}}',
    description: 'Sent on an upgrade, or when a scheduled downgrade is booked.',
    body: [
      h1(
        '{{#if effectiveAt}}Your plan changes on {{date effectiveAt}}{{else}}You are now on {{planName}}{{/if}}',
      ),
      p('Hi {{firstName}},'),
      p(
        '{{#if effectiveAt}}Your workspace moves to the <strong>{{planName}}</strong> plan on ' +
          '{{date effectiveAt}}, at the end of the period you have already paid for. Nothing ' +
          'changes before then.{{else}}Your workspace has moved to the <strong>{{planName}}</strong> ' +
          'plan.{{/if}}',
      ),
      p('You will be billed {{money amountMinor currency}} per {{period}}.'),
      button('{{billingUrl}}', 'View your subscription'),
    ].join('\n'),
  },

  'subscription.renewal_reminder': {
    name: 'Renewal reminder (T-7)',
    category: 'lifecycle',
    subject: 'Your subscription renews on {{date renewsAt}}',
    description: 'A courtesy so nobody is surprised by a charge. Suppressible.',
    body: [
      h1('Your subscription renews soon'),
      p('Hi,'),
      p(
        'Your <strong>{{planName}}</strong> subscription renews in {{daysUntil}} ' +
          '{{plural daysUntil "day"}}, on {{date renewsAt}}. We will charge ' +
          '{{money amountMinor currency}} to your saved payment method.',
      ),
      p('There is nothing to do if that all looks right.'),
      button('{{billingUrl}}', 'Manage your subscription'),
    ].join('\n'),
  },

  'subscription.trial_ending': {
    name: 'Trial ending',
    category: 'lifecycle',
    subject: 'Your trial ends on {{date trialEndsAt}}',
    description: 'Sent a few days before a trial converts. Suppressible.',
    body: [
      h1('Your trial ends on {{date trialEndsAt}}'),
      p('Hi,'),
      p(
        'Your free trial of <strong>{{planName}}</strong> ends in {{daysUntil}} ' +
          '{{plural daysUntil "day"}}. After that your subscription starts at ' +
          '{{money amountMinor currency}} per {{period}}.',
      ),
      p('Everything you have built stays exactly as it is.'),
      button('{{billingUrl}}', 'Manage your subscription'),
    ].join('\n'),
  },

  'subscription.cancelled': {
    name: 'Subscription cancelled',
    category: 'transactional',
    subject: 'Your subscription has been cancelled',
    description: 'Confirms a cancellation. States the end date; does not argue.',
    body: [
      h1('Your subscription has been cancelled'),
      p(
        '{{#if immediate}}Your {{planName}} subscription has been cancelled and access has ended ' +
          'today. Any unused part of the period you paid for is on your account as credit.' +
          '{{else}}Your {{planName}} subscription has been cancelled. You keep full access until ' +
          '{{date endsAt}} — the period you have already paid for.{{/if}}',
      ),
      '{{#unless immediate}}',
      button('{{billingUrl}}', 'Undo cancellation'),
      '{{/unless}}',
      muted('Your data is kept safe either way — nothing is deleted when a subscription ends.'),
    ].join('\n'),
  },

  'subscription.expired': {
    name: 'Subscription expired',
    category: 'transactional',
    subject: 'Your subscription has ended',
    description: 'Sent when service actually stops.',
    body: [
      h1('Your subscription has ended'),
      p('Your <strong>{{planName}}</strong> subscription has now ended.'),
      p(
        'Your workspace and everything in it is kept safe. If you come back it will all be exactly ' +
          'where you left it — you will not have to train your agent again.',
      ),
      button('{{billingUrl}}', 'Restart your subscription'),
    ].join('\n'),
  },

  'subscription.win_back': {
    name: 'Win-back',
    category: 'marketing',
    subject: 'Your {{tenantName}} workspace is still here',
    description: 'One email, weeks after they left. Marketing — always suppressible.',
    body: [
      h1('Your workspace is still here'),
      p('Everything is exactly as you left it — your agent, its training, every document.'),
      p('Restarting takes one click, and you would not be starting over.'),
      button('{{billingUrl}}', 'Restart your subscription'),
      muted('If we were not the right fit, a one-line reply telling us why would genuinely help.'),
    ].join('\n'),
  },

  // -------------------------------------------------------------------- usage
  // Phase 48.14: an alarm the workspace set went off.
  'usage.alarm': {
    name: 'Alarm',
    category: 'lifecycle',
    subject: 'Alarm: {{alarmName}}',
    description: 'Sent when one of the workspace’s own alarms goes off. Once per change. Suppressible.',
    body: [
      h1('{{alarmName}}'),
      p('Hi,'),
      p('This alarm went off: the value is <strong>{{valueText}}</strong>, {{comparator}} your threshold of {{thresholdText}}.'),
      button('{{monitoringUrl}}', 'See monitoring'),
      muted('You will not hear about it again until it has gone back to normal and crossed again. Change or switch it off in Usage & Billing → Monitoring.'),
    ].join('\n'),
  },

  'usage.quota_warning': {
    name: 'Usage quota warning',
    category: 'lifecycle',
    subject: 'You have used {{percentUsed}}% of your {{metricLabel}}',
    description: 'Warns before overage is charged. Suppressible.',
    body: [
      h1('You are approaching your limit'),
      p('Hi,'),
      p(
        '{{tenantName}} has used <strong>{{percentUsed}}%</strong> of the {{metricLabel}} included ' +
          'in the {{planName}} plan this period.',
      ),
      p(
        '{{#if overagePriced}}Going over is charged at {{money overageRateMinor currency}} per ' +
          '{{overageUnit}}.{{else}}Going over is not charged — the limit simply applies.{{/if}}',
      ),
      button('{{usageUrl}}', 'View your usage'),
    ].join('\n'),
  },

  // ------------------------------------------------------------------ leads
  'lead.acknowledged': {
    name: 'Enquiry acknowledged',
    category: 'transactional',
    subject: 'Thanks for getting in touch',
    description: 'Auto-reply to a public enquiry form submission.',
    body: [
      h1('Thanks for getting in touch'),
      p('Hi {{firstName}},'),
      p('We have your enquiry about {{companyName}} and somebody will reply within one working day.'),
      muted('This is an automatic acknowledgement — you do not need to reply to it.'),
    ].join('\n'),
  },

  'lead.new_internal': {
    name: 'New lead — internal',
    category: 'transactional',
    subject: 'New lead: {{companyName}}',
    description: 'Sent to Sales when a public enquiry arrives. Internal, not to a customer.',
    body: [
      h1('New lead'),
      p('<strong>{{companyName}}</strong> — {{contactName}} &lt;{{contactEmail}}&gt;'),
      p('{{#if planInterest}}Interested in: {{planInterest}}{{/if}}'),
      `<blockquote style="margin:0 0 16px;padding:12px 16px;border-left:3px solid #d8dbe2;color:#4b5563">{{notes}}</blockquote>`,
      button('{{leadUrl}}', 'Open the lead'),
    ].join('\n'),
  },

  'contract.signed_internal': {
    name: 'Contract signed — internal',
    category: 'transactional',
    subject: 'Signed: {{contractNumber}} — {{companyName}}',
    description: 'Tells the team a contract came back signed, so activation can start.',
    body: [
      h1('A contract was signed'),
      p(
        '{{contractNumber}} for <strong>{{companyName}}</strong> was signed by {{signerName}} on {{date signedAt}}.',
      ),
      button('{{contractUrl}}', 'Review and activate'),
    ].join('\n'),
  },

  'account.activated_internal': {
    name: 'Workspace activated — internal',
    category: 'transactional',
    subject: 'Activated: {{tenantName}} on {{planName}}',
    description: 'Tells the team a workspace went live.',
    body: [
      h1('Workspace activated'),
      p(
        '<strong>{{tenantName}}</strong> is live on {{planName}}, billing {{money amountMinor currency}} per {{period}}.',
      ),
      p('Owner: {{ownerEmail}}'),
      button('{{tenantUrl}}', 'Open the customer'),
    ].join('\n'),
  },

  'account.suspended': {
    name: 'Workspace suspended',
    category: 'transactional',
    subject: 'Your workspace has been suspended',
    description: 'Sent when access is cut off. States the reason and that nothing is deleted.',
    body: [
      h1('Your workspace has been suspended'),
      p('Hi {{firstName}},'),
      p('Access to {{tenantName}} has been suspended.'),
      p('<strong>Reason:</strong> {{reason}}'),
      p(
        'Your data is safe and nothing has been deleted. Reply to this email or contact your ' +
          'account manager and we will get it resolved.',
      ),
    ].join('\n'),
  },

  'subscription.trial_started': {
    name: 'Trial started',
    category: 'transactional',
    subject: 'Your {{planName}} trial has started',
    description: 'Sent when a workspace is activated onto a plan with a trial.',
    body: [
      h1('Your trial has started'),
      p('Hi,'),
      p(
        'Your <strong>{{planName}}</strong> trial is live until {{date trialEndsAt}}. Nothing is ' +
          'charged until then, and we will remind you before it ends.',
      ),
      button('{{appUrl}}', 'Open your workspace'),
    ].join('\n'),
  },

  // ---------------------------------------------------- notifications (P11)
  'notification.digest': {
    name: 'Notification digest',
    category: 'lifecycle',
    subject: '{{count}} {{plural count "update"}} from your workspace',
    description:
      'Batched low-priority notifications. Only ever contains items the recipient has not already read.',
    body: [
      h1('{{count}} {{plural count "update"}} for you'),
      p('Here is what happened while you were away.'),
      `{{#each items}}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 12px;border-left:3px solid #d8dbe2">
  <tr><td style="padding:2px 0 2px 12px">
    <p style="margin:0;font-size:15px;font-weight:600">{{#if link}}<a href="{{safeUrl link}}" style="color:#1f2430;text-decoration:none">{{title}}</a>{{else}}{{title}}{{/if}}</p>
    {{#if body}}<p style="margin:2px 0 0;font-size:14px;color:#6b7280">{{body}}</p>{{/if}}
  </td></tr>
</table>
{{/each}}`,
      button('{{notificationsUrl}}', 'See everything'),
      muted('Anything urgent is emailed the moment it happens — this is the rest.'),
    ].join('\n'),
  },

  // ---------------------------------------------------------------- support
  'support.ticket_raised_internal': {
    name: 'New support ticket — internal',
    category: 'transactional',
    subject: '[{{priority}}] {{ticketNumber}}: {{ticketSubject}}',
    description: 'Tells the support team a customer raised a ticket. Internal, not to a customer.',
    body: [
      h1('New support ticket'),
      p('<strong>{{tenantName}}</strong> raised {{ticketNumber}} at {{priority}} priority.'),
      `<blockquote style="margin:0 0 16px;padding:12px 16px;border-left:3px solid #d8dbe2;color:#4b5563">{{message}}</blockquote>`,
      button('{{ticketUrl}}', 'Open the ticket'),
    ].join('\n'),
  },

  'support.ticket_update': {
    name: 'Support ticket updated',
    category: 'transactional',
    subject: 'Re: {{ticketSubject}} ({{ticketNumber}})',
    description: 'Sent when support replies publicly on a ticket. Internal notes never send it.',
    body: [
      h1('{{ticketSubject}}'),
      p('{{authorName}} replied to your ticket:'),
      `<blockquote style="margin:0 0 16px;padding:12px 16px;border-left:3px solid #d8dbe2;color:#4b5563">{{message}}</blockquote>`,
      button('{{ticketUrl}}', 'View the ticket'),
      muted('Ticket {{ticketNumber}} · {{ticketStatus}}'),
    ].join('\n'),
  },

  // ------------------------------------------- people and access (Phase 40.9)
  // Sent to the one person something happened to. All transactional: these
  // are about their own account and their own access, never optional.

  'staff.account_created': {
    name: 'Staff account created',
    category: 'transactional',
    subject: 'Your admin console account is ready',
    description: 'Sent when a member of staff is created with a Login ID and a temporary password. Never contains the password.',
    body: [
      h1('Your account is ready'),
      p('Hi {{firstName}},'),
      p('{{createdBy}} has given you access to the admin console as <strong>{{roleNames}}</strong>.'),
      detailRows([
        ['Sign in at', '{{signInUrl}}'],
        ['Login ID', '<span style="font-family:monospace">{{loginId}}</span>'],
      ]),
      p('{{createdBy}} will hand you a temporary password. You choose your own the first time you sign in.'),
      button('{{signInUrl}}', 'Sign in'),
      muted('We never send passwords by email. If you were not expecting this, tell your administrator.'),
    ].join('\n'),
  },

  'member.account_created': {
    name: 'Workspace member account created',
    category: 'transactional',
    subject: 'You have been added to {{tenantName}}',
    description: 'Sent when an Owner adds somebody with a temporary password. Never contains the password.',
    body: [
      h1('Welcome to {{tenantName}}'),
      p('Hi {{firstName}},'),
      p('{{createdBy}} has added you to <strong>{{tenantName}}</strong> as <strong>{{roleName}}</strong>.'),
      detailRows([
        ['Sign in at', '{{signInUrl}}'],
        ['Email', '{{email}}'],
      ]),
      p('{{createdBy}} will hand you a temporary password. You choose your own the first time you sign in.'),
      button('{{signInUrl}}', 'Sign in'),
      muted('We never send passwords by email. If you were not expecting this, you can ignore it.'),
    ].join('\n'),
  },

  'account.access_changed': {
    name: 'Your access changed',
    category: 'transactional',
    subject: 'Your access to {{placeName}} has changed',
    description: 'Sent when somebody changes a person\'s role or their own permissions, on either side.',
    body: [
      h1('Your access has changed'),
      p('Hi {{firstName}},'),
      p('{{changedBy}} changed what you can do in {{placeName}}. Your role is now <strong>{{roleNames}}</strong>.'),
      `{{#if gained.length}}<p style="margin:0 0 6px;font-weight:600;color:#047857">You can now</p>
<ul style="margin:0 0 16px;padding-left:20px">{{#each gained}}<li>{{this}}</li>{{/each}}</ul>{{/if}}
{{#if lost.length}}<p style="margin:0 0 6px;font-weight:600;color:#b91c1c">You can no longer</p>
<ul style="margin:0 0 16px;padding-left:20px">{{#each lost}}<li>{{this}}</li>{{/each}}</ul>{{/if}}`,
      `{{#if signedOut}}${p('For safety you were signed out everywhere. Sign in again to carry on.')}{{/if}}`,
      button('{{signInUrl}}', 'Open {{placeName}}'),
      muted('If this looks wrong, ask {{changedBy}} or another administrator.'),
    ].join('\n'),
  },

  'account.disabled': {
    name: 'Account disabled',
    category: 'transactional',
    subject: 'Your access to {{placeName}} has been turned off',
    description: 'Sent when a member of staff is disabled, or a member is removed from a workspace.',
    body: [
      h1('Your access has been turned off'),
      p('Hi {{firstName}},'),
      p('{{changedBy}} turned off your access to <strong>{{placeName}}</strong>. You have been signed out.'),
      muted('If you think this is a mistake, contact {{changedBy}} or your administrator.'),
    ].join('\n'),
  },

  'account.enabled': {
    name: 'Account re-enabled',
    category: 'transactional',
    subject: 'Your access to {{placeName}} is back',
    description: 'Sent when a disabled member of staff is enabled again.',
    body: [
      h1('Welcome back'),
      p('Hi {{firstName}},'),
      p('{{changedBy}} turned your access to <strong>{{placeName}}</strong> back on.'),
      button('{{signInUrl}}', 'Sign in'),
    ].join('\n'),
  },

  'account.password_reset_by_admin': {
    name: 'Password reset by an administrator',
    category: 'transactional',
    subject: 'Your password was reset',
    description: 'Security notice when an administrator issues a new temporary password. Never contains it.',
    body: [
      h1('Your password was reset'),
      p('Hi {{firstName}},'),
      p(
        '{{changedBy}} reset your password and signed you out everywhere. They will give you a ' +
          'temporary password; you choose your own when you next sign in.',
      ),
      button('{{signInUrl}}', 'Sign in'),
      muted('If you did not ask for this, tell another administrator straight away.'),
    ].join('\n'),
  },

  'account.two_factor_reset': {
    name: 'Two-step sign-in turned off',
    category: 'transactional',
    subject: 'Two-step sign-in was turned off on your account',
    description: 'Security notice when an administrator removes somebody\'s authenticator app.',
    body: [
      h1('Two-step sign-in is off'),
      p('Hi {{firstName}},'),
      p(
        '{{changedBy}} turned off two-step sign-in on your account, usually because a phone was ' +
          'lost. Set it up again from your account page.',
      ),
      button('{{signInUrl}}', 'Set it up again'),
      muted('If you did not ask for this, tell another administrator straight away.'),
    ].join('\n'),
  },

  'account.login_id_changed': {
    name: 'Login ID changed',
    category: 'transactional',
    subject: 'Your Login ID has changed',
    description: 'Sent when an administrator changes or removes somebody\'s Login ID.',
    body: [
      h1('Your Login ID has changed'),
      p('Hi {{firstName}},'),
      `{{#if loginId}}${p('{{changedBy}} changed your Login ID to <strong style="font-family:monospace">{{loginId}}</strong>. Your password is unchanged.')}{{else}}${p('{{changedBy}} removed your Login ID. Sign in with your email address; your password is unchanged.')}{{/if}}`,
      button('{{signInUrl}}', 'Sign in'),
    ].join('\n'),
  },

  'account.password_changed': {
    name: 'Password changed',
    category: 'transactional',
    subject: 'Your password was changed',
    description: 'Security notice after somebody changes their own password, on either side.',
    body: [
      h1('Your password was changed'),
      p('Hi {{firstName}},'),
      p('The password for your account was changed on {{date changedAt}}. Every other device was signed out.'),
      muted(
        'If this was you, there is nothing to do. If it was not, reset your password now and tell ' +
          'your administrator: {{resetUrl}}',
      ),
    ].join('\n'),
  },

  // Security phase. The code is in the body only: the subject is stored in the
  // email log, and a code must never be readable anywhere but the inbox.
  // Phase 48.7: self-serve sign-up.
  'account.signup_welcome': {
    name: 'Welcome — signed up on the website',
    category: 'transactional',
    subject: 'Welcome to {{tenantName}} on the AI Agent Platform',
    description: 'Sent to the owner of a workspace created from the website sign-up.',
    body: [
      h1('Your workspace is ready'),
      p('Hi {{firstName}},'),
      p(
        '{{tenantName}} is set up on the Free plan. Train your first agent with a document or your website, ' +
          'then put it on your site with the chat widget.',
      ),
      button('{{appUrl}}', 'Open your workspace'),
      muted('You can upgrade any time from Usage & Billing.'),
    ].join('\n'),
  },

  'account.signup_existing': {
    name: 'Sign-up with an existing account',
    category: 'transactional',
    subject: 'You already have an account',
    description: 'Sent when someone tries to sign up with an email that already has a workspace. Says so only in the inbox.',
    body: [
      h1('You already have an account'),
      p('Hi {{firstName}},'),
      p('Someone, probably you, tried to create a new workspace with this email. You already have one, so sign in instead.'),
      button('{{loginUrl}}', 'Sign in'),
      muted('If this was not you, you can ignore this email; nothing has changed.'),
    ].join('\n'),
  },

  'account.security_code': {
    name: 'Security code',
    category: 'transactional',
    subject: 'Your security code',
    description: 'A one-time code to finish signing in or to confirm a security change. Never stored.',
    body: [
      h1('Your security code'),
      p('Hi {{firstName}},'),
      p('Use this code to {{action}}:'),
      h1('{{code}}'),
      p('It works once and expires in {{minutes}} minutes.'),
      muted(
        'We will never ask you for this code by phone, chat or email. If you did not ask for it, ' +
          'somebody may know your password: change it now.',
      ),
    ].join('\n'),
  },

  'account.locked': {
    name: 'Account locked after failed sign-ins',
    category: 'transactional',
    subject: 'Your account was locked',
    description: 'Security notice when repeated wrong passwords lock an account for a while.',
    body: [
      h1('Your account is locked for now'),
      p('Hi {{firstName}},'),
      p(
        'Somebody typed a wrong password for your account {{attempts}} times, so sign-in is locked ' +
          'for {{minutes}} minutes.',
      ),
      p('If it was you, wait and try again, or reset your password.'),
      button('{{resetUrl}}', 'Reset my password'),
      muted('If it was not you, your password still kept them out. Consider changing it.'),
    ].join('\n'),
  },

  'lead.assigned': {
    name: 'Lead assigned to you',
    category: 'transactional',
    subject: 'Lead assigned to you: {{companyName}}',
    description: 'Sent to the member of staff a lead is given to.',
    body: [
      h1('A lead is yours'),
      p('Hi {{firstName}},'),
      p('{{assignedBy}} gave you <strong>{{companyName}}</strong>.'),
      detailRows([
        ['Contact', '{{contactName}}'],
        ['Email', '{{email}}'],
        ['Stage', '{{stage}}'],
      ]),
      button('{{leadUrl}}', 'Open the lead'),
    ].join('\n'),
  },

  'support.ticket_assigned': {
    name: 'Ticket assigned to you',
    category: 'transactional',
    subject: '[{{priority}}] {{ticketNumber}} is yours: {{ticketSubject}}',
    description: 'Sent to the member of staff a support ticket is given to.',
    body: [
      h1('A ticket is yours'),
      p('Hi {{firstName}},'),
      p('{{assignedBy}} gave you {{ticketNumber}} from <strong>{{tenantName}}</strong> at {{priority}} priority.'),
      p('<strong>{{ticketSubject}}</strong>'),
      button('{{ticketUrl}}', 'Open the ticket'),
    ].join('\n'),
  },
};

/** Categories a recipient may unsubscribe from. `transactional` is not one. */
export const SUPPRESSIBLE_CATEGORIES = ['lifecycle', 'marketing'];

export const EMAIL_CATEGORIES = ['transactional', 'lifecycle', 'marketing'];

/** @param {string} key */
export function isKnownTemplate(key) {
  return Object.hasOwn(EMAIL_TEMPLATES, key);
}

export function templateKeys() {
  return Object.keys(EMAIL_TEMPLATES).sort();
}
