import { LEGAL_PAGES, SITE_DEFAULTS } from '../config/site-defaults.js';
import { NotFoundError, ValidationError } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';
import { prisma } from '../lib/prisma.js';
import { getContext } from '../lib/request-context.js';
import { storage } from '../lib/storage.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { recordAudit } from './audit.service.js';

const log = createLogger('site');

/**
 * The public website's settings (Phase 41): who runs the platform and how to
 * reach them, the logo, the three legal pages and the brand colour.
 *
 * One row. Whatever is stored is merged over SITE_DEFAULTS section by section,
 * so the site always has every field, and a field added in a release has a
 * value before anybody edits it.
 */

const ID = 'default';
const SECTIONS = ['company', 'contact', 'theme', 'legal'];

async function readRow() {
  return runAsSystem('read site config', () => prisma.siteConfig.findUnique({ where: { id: ID } }));
}

function merged(row) {
  const data = (row?.data && typeof row.data === 'object' ? row.data : {}) ?? {};
  const out = {};
  for (const section of SECTIONS) out[section] = { ...SITE_DEFAULTS[section], ...(data[section] ?? {}) };
  return out;
}

const logoUrl = (row) => (row?.logoKey ? `/v1/public/site/logo?v=${row.updatedAt.getTime()}` : null);

/** Everything, for the Site Configuration screen. */
export async function getSiteConfig() {
  const row = await readRow();
  return { ...merged(row), logoUrl: logoUrl(row), updatedAt: row?.updatedAt ?? null };
}

/**
 * What the public site needs on every page: no legal text (each page fetches
 * its own), and only which legal pages have been written.
 */
export async function getPublicSite() {
  const row = await readRow();
  const site = merged(row);
  return {
    company: site.company,
    contact: site.contact,
    theme: site.theme,
    legal: Object.fromEntries(
      Object.entries(LEGAL_PAGES).map(([slug, title]) => [
        slug,
        { title, available: Boolean(site.legal[slug]) },
      ]),
    ),
    logoUrl: logoUrl(row),
  };
}

/** One legal page, as Markdown. 404 until somebody has written it. */
export async function getLegalPage(slug) {
  if (!Object.hasOwn(LEGAL_PAGES, slug)) throw new NotFoundError('Page');
  const row = await readRow();
  const body = merged(row).legal[slug];
  if (!body) throw new NotFoundError('Page');
  return { slug, title: LEGAL_PAGES[slug], body, updatedAt: row?.updatedAt ?? null };
}

/** Save one or more sections. Fields not sent keep their value. */
export async function updateSiteConfig(patch) {
  const row = await readRow();
  const before = merged(row);
  const stored = (row?.data && typeof row.data === 'object' ? row.data : {}) ?? {};
  const data = { ...stored };
  for (const section of SECTIONS) {
    if (patch[section]) data[section] = { ...(stored[section] ?? {}), ...patch[section] };
  }

  await runAsSystem('save site config', () =>
    prisma.siteConfig.upsert({
      where: { id: ID },
      create: { id: ID, data, updatedById: getContext()?.actorId ?? null },
      update: { data, updatedById: getContext()?.actorId ?? null },
    }),
  );

  // The audit keeps which sections changed, not 60 KB of policy text twice.
  const changed = SECTIONS.filter((section) => patch[section]).map((section) => ({
    section,
    fields: Object.keys(patch[section]).filter(
      (key) => String(before[section]?.[key] ?? '') !== String(patch[section][key] ?? ''),
    ),
  }));
  await recordAudit({ action: 'site.updated', entityType: 'SiteConfig', entityId: null, after: { changed } });
  log.info({ changed }, 'Site configuration saved');
  return getSiteConfig();
}

const SIGNATURES = {
  'image/png': (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/webp': (b) =>
    b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP',
};

/**
 * Replace the logo. The bytes must be what the data URL says they are: SVG is
 * not accepted, because an SVG is a document that can carry script.
 */
export async function setSiteLogo(dataUrl) {
  const [, type, base64] = /^data:(image\/(?:png|jpeg|webp));base64,(.+)$/.exec(dataUrl) ?? [];
  const bytes = Buffer.from(base64 ?? '', 'base64');
  if (!type || bytes.length === 0 || !SIGNATURES[type](bytes)) {
    throw new ValidationError([{ path: 'dataUrl', message: 'That file is not the image it claims to be.' }]);
  }
  if (bytes.length > 512 * 1024) {
    throw new ValidationError([{ path: 'dataUrl', message: 'The logo must be 512 KB or smaller.' }]);
  }
  const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[type];
  const key = `site/logo-${Date.now()}.${extension}`;
  await storage().put(key, bytes, { contentType: type });

  await runAsSystem('save the logo', () =>
    prisma.siteConfig.upsert({
      where: { id: ID },
      create: { id: ID, logoKey: key, logoType: type, updatedById: getContext()?.actorId ?? null },
      update: { logoKey: key, logoType: type, updatedById: getContext()?.actorId ?? null },
    }),
  );
  await recordAudit({
    action: 'site.logo_changed',
    entityType: 'SiteConfig',
    entityId: null,
    after: { type },
  });
  return getSiteConfig();
}

export async function removeSiteLogo() {
  await runAsSystem('remove the logo', () =>
    prisma.siteConfig.upsert({
      where: { id: ID },
      create: { id: ID },
      update: { logoKey: null, logoType: null },
    }),
  );
  await recordAudit({ action: 'site.logo_removed', entityType: 'SiteConfig', entityId: null });
  return getSiteConfig();
}

/** The logo's bytes, for the public route. */
export async function getSiteLogo() {
  const row = await readRow();
  if (!row?.logoKey) throw new NotFoundError('Logo');
  return { bytes: await storage().get(row.logoKey), type: row.logoType ?? 'application/octet-stream' };
}
