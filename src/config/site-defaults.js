/**
 * The public website's settings before anybody has edited them (Phase 41).
 *
 * Admins change these on the Site Configuration screen; the stored row is
 * merged over these, field by field, so a setting added in a release has a
 * sensible value on every environment without a manual insert.
 */
export const SITE_DEFAULTS = {
  company: {
    name: 'Nexatech Innovation',
    productName: 'Agent Platform',
    tagline: 'AI agents, bots and automations — trained on your business, live on every channel.',
  },
  contact: {
    email: 'info@nexatechinnovation.in',
    phone: '+91 9540 792 427',
    /** Digits only, with the country code: where the contact form opens a WhatsApp chat. */
    whatsapp: '919540792427',
    address: 'R-11 Welcome Shahdara, North East Delhi-110053, India',
  },
  theme: {
    /** The brand colour every screen is built from: a deep olive (Phase 41). */
    brandColor: '#4d5d2a',
  },
  legal: {
    privacy: '',
    terms: '',
    refund: '',
  },
};

/** The three legal pages, in footer order: route slug → title. */
export const LEGAL_PAGES = {
  privacy: 'Privacy Policy',
  terms: 'Terms and Conditions',
  refund: 'Refund Policy',
};
