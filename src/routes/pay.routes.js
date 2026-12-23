import { randomBytes } from 'node:crypto';

import { Router } from 'express';

/**
 * The hand-over to Cashfree's checkout (Phase 48.18).
 *
 * Cashfree's hosted checkout opens only through its JS SDK, given the order's
 * payment session id; a plain URL is a 404 (found in the sandbox run). This
 * one tiny page loads the SDK and hands over, so a "Pay" link works anywhere:
 * the checkout screen, an invoice email, the invoices page.
 *
 * It is served on the API's own origin, outside `/v1`: the web app proxies
 * only `/v1`, so no sign-in cookie exists where this page runs, and the
 * API's strict "no pages" policy for `/v1` stays as it is. Its own CSP allows
 * Cashfree's SDK and nothing else; the session id is checked before use.
 */
const router = Router();

const SESSION = /^session_[A-Za-z0-9_-]{10,1000}$/;
const MODES = new Set(['sandbox', 'production']);

router.get('/', (req, res) => {
  const session = String(req.query.session ?? '');
  const mode = String(req.query.mode ?? '');
  if (!SESSION.test(session) || !MODES.has(mode)) {
    res.status(400).type('text/plain').send('This payment link is not valid. Open it again from your invoice.');
    return;
  }

  const nonce = randomBytes(16).toString('base64');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'none'",
      `script-src 'nonce-${nonce}' https://sdk.cashfree.com`,
      `style-src 'nonce-${nonce}'`,
      'connect-src https://*.cashfree.com',
      'frame-src https://*.cashfree.com',
      'form-action https://*.cashfree.com',
      'img-src https://*.cashfree.com data:',
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  );
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.type('html').send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Opening secure checkout…</title>
<style nonce="${nonce}">body{font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;color:#333}p{max-width:28rem;text-align:center;padding:1rem}</style>
</head>
<body>
<p id="status">Opening Cashfree’s secure checkout…</p>
<script nonce="${nonce}" src="https://sdk.cashfree.com/js/v3/cashfree.js"></script>
<script nonce="${nonce}">
  (function () {
    var status = document.getElementById('status');
    try {
      Cashfree({ mode: ${JSON.stringify(mode)} })
        .checkout({ paymentSessionId: ${JSON.stringify(session)}, redirectTarget: '_self' })
        .then(function (result) {
          if (result && result.error) status.textContent = 'The checkout could not open: ' + result.error.message + ' Go back and try again.';
        });
    } catch (error) {
      status.textContent = 'The checkout could not open. Check your connection, then go back and try again.';
    }
  })();
</script>
</body>
</html>`);
});

export default router;
