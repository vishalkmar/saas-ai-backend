import Handlebars from 'handlebars';

/**
 * Email template rendering (module 10.02).
 *
 * ## Handlebars, not a hand-rolled substituter
 *
 * Templates are **edited by admin staff** through the Template Manager, and
 * rendered with values that ultimately come from customers — a company name, a
 * person's name, an invoice number. Writing the substitution by hand means
 * writing the escaping by hand, and getting that wrong turns a customer's
 * company name into markup inside somebody else's inbox.
 *
 * Handlebars escapes `{{value}}` by default and only emits raw HTML for the
 * explicit `{{{value}}}`, which is the right way round.
 *
 * ## Not MJML
 *
 * MJML's value is generating responsive, client-safe HTML from a friendlier
 * source. It is also several megabytes of dependency and a second language for
 * template authors to learn. What actually delivers the responsiveness is the
 * table-based **layout** below — one of them, tested once, wrapping every
 * template body. The `EmailTemplate.mjmlSource` column stays in the schema for
 * a future where that trade looks different.
 *
 * ## The sandbox
 *
 * Templates come out of the database. `compile` runs with prototype access
 * disabled so a template cannot reach through a plain object into
 * `constructor` and out of the sandbox — the classic Handlebars escape, and the
 * reason `allowProtoPropertiesByDefault` exists as an option to leave off.
 */

const COMPILE_OPTIONS = {
  strict: false,
  // A missing variable renders empty rather than throwing. An email that goes
  // out with a blank where a name should be is bad; an email that does not go
  // out at all because one field was null is worse.
  noEscape: false,
};

const RUNTIME_OPTIONS = {
  allowProtoPropertiesByDefault: false,
  allowProtoMethodsByDefault: false,
  // A template with no data must not silently pick up globals.
  allowCallsToHelperMissing: false,
};

/** Cache compiled templates by source, so a hot path is not recompiling. */
const compiled = new Map();
const CACHE_LIMIT = 200;

// -----------------------------------------------------------------------------
// Helpers available to every template
// -----------------------------------------------------------------------------

/**
 * Deliberately few, and none of them able to reach anything.
 *
 * Every helper here is a pure formatter. The moment a template can call
 * something that reads the database or the filesystem, "who may edit a
 * template" becomes a security question rather than a permissions one.
 */
Handlebars.registerHelper('money', (minor, currency) => {
  const code = typeof currency === 'string' ? currency : 'INR';
  const amount = new Intl.NumberFormat(code === 'INR' ? 'en-IN' : 'en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format((Number(minor) || 0) / 100);
  return code === 'INR' ? `₹${amount}` : `${code} ${amount}`;
});

Handlebars.registerHelper('date', (value) =>
  value
    ? new Date(value).toLocaleDateString('en-IN', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      })
    : '',
);

Handlebars.registerHelper('plural', (count, singular, pluralForm) => {
  if (Number(count) === 1) return singular;
  // Handlebars passes an options object as the last argument, so a two-argument
  // call arrives with `pluralForm` set to something that is not a string.
  return typeof pluralForm === 'string' ? pluralForm : `${singular}s`;
});

/** `{{#eq a b}}…{{/eq}}` — the one conditional Handlebars does not ship. */
Handlebars.registerHelper('eq', function eq(a, b, options) {
  return a === b ? options.fn(this) : options.inverse(this);
});

/**
 * A URL, escaped for an `href` and checked for scheme.
 *
 * ## Why the default escaping is wrong here
 *
 * Handlebars escapes for *text* content, where `=` is worth neutralising. In a
 * URL it turns `?token=abc` into `?token&#x3D;abc`. A browser decodes that back
 * when it parses the attribute, so the HTML link works — but `htmlToText` sees
 * the raw entity, and **the plain-text part of every email ends up with a link
 * that does not work.** Found by a password-reset test that could not extract
 * its own token.
 *
 * ## Why it also checks the scheme
 *
 * Templates are edited by admins and rendered with data from several sources.
 * `javascript:alert(1)` in an `href` is script execution in whatever client
 * renders it, and nothing else in this pipeline was blocking it. Only `http`,
 * `https` and `mailto` get through; anything else renders as `#`, which is
 * visibly broken rather than quietly dangerous.
 */
Handlebars.registerHelper('safeUrl', (value) => new Handlebars.SafeString(safeUrl(value)));

export function safeUrl(value) {
  const raw = String(value ?? '').trim();

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return '#';
  }

  if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return '#';

  // Attribute context only: these are the characters that can end the
  // attribute or start a tag. `=`, `?`, `/` and `&` are left alone — `&` is
  // legal unescaped in practice and mangling it breaks multi-parameter links.
  // The parsed, normalised form (security phase): spaces and other raw text
  // cannot survive into an unquoted attribute.
  return parsed.href.replace(/["'<>]/g, (c) => `&#${c.charCodeAt(0)};`);
}

// -----------------------------------------------------------------------------

/**
 * @param {string} source
 * @param {object} data
 * @returns {string}
 */
export function render(source, data = {}) {
  if (!source) return '';

  let template = compiled.get(source);
  if (!template) {
    template = Handlebars.compile(source, COMPILE_OPTIONS);
    // Bounded: an admin editing a template in a loop would otherwise grow this
    // without limit. Oldest out first — insertion order is Map's guarantee.
    if (compiled.size >= CACHE_LIMIT) compiled.delete(compiled.keys().next().value);
    compiled.set(source, template);
  }

  return template(data, RUNTIME_OPTIONS);
}

/** Test seam, and used when a template is saved so the edit takes effect. */
export function clearTemplateCache() {
  compiled.clear();
}

/**
 * Which `{{variables}}` a template actually uses.
 *
 * Powers the Template Manager's "this template expects" panel and the preview's
 * sample data. Parses the AST rather than running a regex over the source, so
 * `{{#if x}}` and `{{obj.field}}` are understood rather than half-matched.
 *
 * @param {string} source
 * @returns {string[]} sorted, de-duplicated top-level paths
 */
export function extractVariables(source) {
  if (!source) return [];

  const found = new Set();

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;

    if (node.type === 'PathExpression' && node.parts?.length > 0 && !node.data) {
      // `parts[0]` is the root — `invoice.number` records `invoice`, which is
      // what a caller has to supply.
      found.add(node.parts[0]);
    }

    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  };

  try {
    walk(Handlebars.parse(source));
  } catch {
    // An unparseable template has no discoverable variables. Validation
    // reports the syntax error separately; this must not throw into a list
    // screen.
    return [];
  }

  // Helpers appear as paths too. Drop the ones we registered.
  const helpers = new Set(['money', 'date', 'plural', 'eq', 'if', 'unless', 'each', 'with', 'log']);
  return [...found].filter((name) => !helpers.has(name)).sort();
}

/**
 * Check a template compiles, without sending anything.
 *
 * Called when a template is **saved**, so a broken one is rejected at the point
 * somebody can fix it rather than at 3am inside a billing job.
 *
 * @returns {{valid: boolean, error?: string, variables: string[]}}
 */
export function validateTemplate(source) {
  try {
    Handlebars.precompile(source, COMPILE_OPTIONS);
    return { valid: true, variables: extractVariables(source) };
  } catch (error) {
    return { valid: false, error: error.message, variables: [] };
  }
}

// -----------------------------------------------------------------------------
// The layout
// -----------------------------------------------------------------------------

const INK = '#1f2430';
const BRAND = '#4f46e5';

/**
 * The one HTML shell every email is rendered into.
 *
 * Four services each had their own copy of this before Phase 10, which meant
 * four subtly different emails and four places to change when the footer needed
 * an unsubscribe link.
 *
 * The markup is deliberately old-fashioned — nested tables, inline styles, no
 * flexbox, no `<style>` block. Email clients are not browsers: Outlook renders
 * with Word's engine, Gmail strips `<style>` in some contexts, and a layout
 * that looks fine in every browser can arrive as a single unstyled column.
 *
 * @param {object} params
 * @param {string} params.body        already-rendered HTML for the message
 * @param {string} [params.preheader] the grey line the inbox shows after the subject
 * @param {string} [params.footer]    extra footer HTML, e.g. an unsubscribe link
 * @param {string} params.brandName
 */
export function layout({ body, preheader, footer = '', brandName = 'AI Agent Platform' }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(brandName)}</title>
</head>
<body style="margin:0;padding:0;background:#f6f7f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:${INK}">
${
  preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(preheader)}</div>`
    : ''
}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f6f7f9">
  <tr>
    <td align="center" style="padding:24px 12px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px">
        <tr>
          <td style="padding:0 4px 18px">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0">
              <tr>
                <td width="32" height="32" align="center" valign="middle" bgcolor="${BRAND}" style="width:32px;height:32px;border-radius:8px;font-size:13px;font-weight:700;color:#ffffff">AI</td>
                <td style="padding-left:10px;font-size:15px;font-weight:600;color:${INK}">${escapeHtml(brandName)}</td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td style="background:#ffffff;border-radius:14px;border-top:4px solid ${BRAND};padding:32px;font-size:15px;line-height:1.6;box-shadow:0 1px 3px rgba(16,24,40,0.06)">
            ${body}
          </td>
        </tr>
        <tr>
          <td style="padding:20px 8px 0;font-size:12px;line-height:1.6;color:#9aa1ad;text-align:center">
            ${footer}
            <p style="margin:8px 0 0">${escapeHtml(brandName)} · This is an automatic message about your account.</p>
          </td>
        </tr>
      </table>
    </td>
  </tr>
</table>
</body>
</html>`;
}

/**
 * A primary action button.
 *
 * A table, not an `<a>` with padding: Outlook ignores padding on inline
 * elements, and the button collapses to a bare link.
 */
export function button(href, label) {
  // `{{safeUrl x}}` rather than `{{x}}`: the default escaping mangles a query
  // string into `?token&#x3D;abc`, which survives an HTML parser and does not
  // survive conversion to plain text. See the helper for the whole story.
  const target = /^\{\{[^{}]+\}\}$/.test(href) ? `{{safeUrl ${href.slice(2, -2).trim()}}}` : href;

  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0">
  <tr><td align="center" bgcolor="${BRAND}" style="border-radius:8px">
    <a href="${target}" style="display:inline-block;padding:12px 24px;font-size:15px;font-weight:600;color:#ffffff;text-decoration:none">${escapeHtml(label)}</a>
  </td></tr>
</table>`;
}

/**
 * Plain text from rendered HTML.
 *
 * Every message gets a text alternative: some clients prefer it, some people
 * choose it, and a message with no text part scores worse with spam filters.
 * Deliberately crude — it is a fallback, and a template that needs a carefully
 * written text version supplies its own `textBody`.
 */
export function htmlToText(html) {
  return (
    String(html ?? '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<head[\s\S]*?<\/head>/gi, '')
      // Keep the destination of a link — a text email whose links have vanished
      // is one the reader cannot act on.
      .replace(/<a\b[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '$2 ($1)')
      .replace(/<\/(p|div|tr|h[1-6]|li)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/&nbsp;/g, ' ')
      // Numeric references first, and this line is load-bearing: Handlebars emits
      // `=` as `&#x3D;`, so without it every link in the plain-text part of every
      // email arrives as `?token&#x3D;abc` and does not work.
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
      .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      // `&amp;` last, so a double-encoded `&amp;lt;` does not become a tag.
      .replace(/&amp;/g, '&')
      .replace(/\n{3,}/g, '\n\n')
      .split('\n')
      .map((line) => line.trim())
      .join('\n')
      .trim()
  );
}

export function escapeHtml(value) {
  return String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
