/**
 * Throwaway-mail domains refused at sign-up (Phase 48.7). Not exhaustive —
 * a short list of the commonest, so the Free plan is not farmed by the
 * dozen with addresses nobody reads. Staff can still suspend what slips by.
 */
export const DISPOSABLE_DOMAINS = new Set([
  '10minutemail.com',
  'dispostable.com',
  'emailondeck.com',
  'fakeinbox.com',
  'getnada.com',
  'guerrillamail.com',
  'guerrillamail.net',
  'maildrop.cc',
  'mailinator.com',
  'mailnesia.com',
  'mintemail.com',
  'mohmal.com',
  'sharklasers.com',
  'spamgourmet.com',
  'temp-mail.org',
  'tempmail.com',
  'tempmailo.com',
  'throwawaymail.com',
  'trashmail.com',
  'yopmail.com',
]);

/** @param {string} email */
export function isDisposableEmail(email) {
  const domain = String(email).split('@').pop()?.toLowerCase() ?? '';
  return DISPOSABLE_DOMAINS.has(domain);
}
