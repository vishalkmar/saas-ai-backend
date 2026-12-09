# Phase 41: public website and Site Configuration

Asked for on 2026-12-09 by the platform owner, Nexatech Innovation.

## What was built

**Site Configuration (admin).** `/admin/site`, which needs the `site:manage` permission. Super Admin has it by default. It has four tabs:

| Tab | What it sets |
|---|---|
| Company & contact | company name, product name, tagline, email, phone, WhatsApp number, address |
| Logo | PNG, JPEG or WebP up to 512 KB. The bytes are checked against the type. SVG is refused, because it can carry script. |
| Legal pages | Privacy Policy, Terms and Conditions, Refund Policy, written in a Markdown editor with a toolbar and a preview |
| Theme | the brand colour, from presets or any hex, previewed live before saving |

**Storage.**

- `site_config` holds one row (migration `20261209100000_phase41_site_config`).
- Stored values are merged over `src/config/site-defaults.js`, which carries the owner's real contact details.
- Saves are audited as `site.updated`, `site.logo_changed` and `site.logo_removed`.

**Public API** (no sign-in):

- `GET /v1/public/site`
- `GET /v1/public/site/logo`
- `GET /v1/public/site/legal/:slug`, where slug is `privacy`, `terms` or `refund`. It answers 404 until the page has text.

**Theme.**

- `src/lib/site.js` turns the brand colour into the whole `--color-brand-*` and `--color-link` scale for light and dark mode.
- It keeps the measured lightness steps from `styles/index.css` and changes only the hue, so the contrast pairs still hold.
- The result applies to every surface: website, console and dashboards.

**Website.**

- New landing page with ten sections: hero, channels, features, how it works, flow builder, developers, security, FAQ, contact, call to action. Every claim maps to a feature that exists. There are no invented customers or numbers.
- Fonts: Inter for text, Plus Jakarta Sans for headings.
- The footer has product, resources and contact columns, the three legal links, and the line "A product by Nexatech Innovation".
- A floating WhatsApp button.
- The contact form saves a lead, so Sales is notified, and opens WhatsApp with the message already typed.
- Legal pages live at `/privacy`, `/terms` and `/refund`. They render Markdown as React elements and never as raw HTML.

**Tests.**

- Backend: `tests/integration/site-config.test.js` (9).
- Frontend: `tests/site-41.test.jsx` (5) and the footer case in `marketing-layout.test.jsx`.

**Deploying.**

- Run `prisma migrate deploy`.
- The three legal pages are empty until they are written. Until then each page says it is being prepared and gives the contact email.

## Design pass (2026-12-09)

The owner shared a reference mockup. The website now follows it, without its decorative plants and stones.

- Cream, warm-grey surfaces, scoped to the website (`.site-warm` in `styles/index.css`). The console and the dashboards keep their own neutrals.
- Serif headings in Fraunces, with italic emphasis in the hero.
- Pill buttons (`components/marketing/SiteButton.jsx`).
- A laptop mock in the hero and soft bordered cards.
- A deep band for the developers section, using the `--color-site-deep` token, which follows the brand hue.
- The default brand colour is now a deep olive, `#4d5d2a`, everywhere. Change it under Site Configuration → Theme.
