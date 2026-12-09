/**
 * Personal data in log lines (security phase): enough to recognise, not enough
 * to harvest. Logs are shipped to aggregation and kept for weeks; a full email
 * address there is personal data with a longer life than it needs.
 */

/** `p•••@gmail.com` */
export function maskEmail(email) {
  const [local = '', domain = ''] = String(email ?? '').split('@');
  if (!domain) return '•••';
  return `${local.slice(0, 1)}•••@${domain}`;
}
