import { Router } from 'express';

import { asyncHandler } from '../lib/async-handler.js';
import { createLogger } from '../lib/logger.js';
import { unsubscribeQuerySchema } from '../schemas/email.schemas.js';
import { suppress, verifyUnsubscribeToken } from '../services/email.service.js';
import { maskEmail } from '../lib/pii.js';

const router = Router();
const log = createLogger('unsubscribe');

/**
 * One-click unsubscribe (module 10.10).
 *
 * ## No authentication, by design
 *
 * The person clicking this is reading an email, probably on a phone, probably
 * not logged in, and may not have an account at all. Requiring a login to stop
 * receiving mail is how you get spam complaints instead of unsubscribes — and a
 * spam complaint costs the sending domain far more than the unsubscribe would
 * have.
 *
 * What replaces authentication is the **signed token**: an HMAC over
 * `email:category` that cannot be forged without the server secret and cannot
 * be enumerated, because guessing a valid one means guessing the address too.
 *
 * ## Why GET does something
 *
 * A GET with a side effect is normally wrong, and here it is right: this link
 * is clicked from a mail client, and mail clients issue GETs. Making it a POST
 * means a landing page with a button, which is one more step between somebody
 * wanting out and being out.
 *
 * The mitigation for the usual objection — a scanner prefetching the link — is
 * that the action is idempotent and reversible, and the outcome (fewer emails)
 * is what the recipient asked for by clicking. RFC 8058's `POST` variant is
 * worth adding when a provider requires it.
 */
router.get(
  '/unsubscribe',
  asyncHandler(async (req, res) => {
    const parsed = unsubscribeQuerySchema.safeParse(req.query);

    if (!parsed.success) {
      res
        .status(400)
        .type('html')
        .send(
          page(
            'That link is not valid',
            'The link may have been cut short by your email client. Copy the whole address from the message and try again.',
          ),
        );
      return;
    }

    const { email, category, token } = parsed.data;

    if (!verifyUnsubscribeToken(email, category, token)) {
      // Deliberately the same message as a malformed link. Telling an attacker
      // "the address is right but the signature is wrong" confirms the address
      // exists on this platform.
      log.warn({ email: maskEmail(email), category }, 'Unsubscribe token did not verify');
      res
        .status(400)
        .type('html')
        .send(
          page(
            'That link is not valid',
            'The link may have been cut short by your email client. Copy the whole address from the message and try again.',
          ),
        );
      return;
    }

    await suppress({ email, category, reason: 'unsubscribed', source: 'recipient' });

    res
      .status(200)
      .type('html')
      .send(
        page(
          'You are unsubscribed',
          category === 'all'
            ? `We will stop sending optional email to ${escapeHtml(email)}. You will still receive service messages about your account — invoices, password resets, and anything that affects how the platform works for you.`
            : `We will stop sending ${escapeHtml(category)} email to ${escapeHtml(email)}. Service messages about your account will still arrive.`,
        ),
      );
  }),
);

/**
 * A self-contained HTML page.
 *
 * No stylesheet, no script, no framework: this renders in whatever in-app
 * browser the mail client opened, which may be old and may block external
 * requests entirely.
 */
function page(heading, body) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(heading)}</title>
</head>
<body style="margin:0;padding:48px 20px;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1f2430">
  <div style="max-width:480px;margin:0 auto;background:#fff;border-radius:12px;padding:32px">
    <h1 style="margin:0 0 12px;font-size:20px;font-weight:600">${escapeHtml(heading)}</h1>
    <p style="margin:0;font-size:15px;line-height:1.6;color:#4b5563">${body}</p>
  </div>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

export default router;
