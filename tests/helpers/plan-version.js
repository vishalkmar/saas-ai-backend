import { LEGACY_COLUMN_DEFAULTS, LEGACY_OVERAGE, LIMITS } from '../../src/config/limits.js';

/**
 * Plan-version fixture data from the old quota fields (Phase 48.18: those are
 * no longer columns). `maxAgents: 3` and friends become nested limit rows,
 * translated the way the old columns were read; everything else stays.
 *
 *   prisma.planVersion.create({ data: versionData({ planId, version: 1, maxAgents: 3 }) })
 */
export function versionData(data) {
  const { rest, rows } = legacyRows(data);
  // A price without its quota: the quota is what the old column defaulted to.
  const full = rows.map(({ priceOnly, ...row }) => (priceOnly ? { ...row, ...defaultQuota(row.key) } : row));
  return full.length ? { ...rest, limits: { create: full } } : rest;
}

/** The limit rows the old fields describe, and the fields that are left. */
export function legacyRows(data) {
  const columns = new Set([...LIMITS.filter((l) => l.legacyColumn).map((l) => l.legacyColumn), ...Object.values(LEGACY_OVERAGE).map((o) => o.priceColumn)]);
  const rest = Object.fromEntries(Object.entries(data).filter(([key]) => !columns.has(key)));
  const rows = [];
  for (const limit of LIMITS) {
    const overage = LEGACY_OVERAGE[limit.key];
    const hasQuota = limit.legacyColumn && data[limit.legacyColumn] !== undefined;
    const hasPrice = overage && data[overage.priceColumn] !== undefined;
    if (!hasQuota && !hasPrice) continue;
    const { value, unlimited } = hasQuota ? limit.fromColumn(data[limit.legacyColumn]) : { value: 0, unlimited: true };
    const price = hasPrice ? data[overage.priceColumn] : 0;
    rows.push({
      priceOnly: !hasQuota,
      key: limit.key,
      value: BigInt(Math.round(value)),
      unlimited,
      mode: price > 0 ? 'OVERAGE' : 'HARD',
      overageUnit: BigInt(overage?.unit ?? 1),
      overagePriceMinor: price,
    });
  }
  return { rest, rows };
}

/** Change one version's old-style fields in a test (replaces its rows for those limits). */
export async function setVersionLegacy(prisma, planVersionId, data) {
  const { rows } = legacyRows(data);
  for (const { priceOnly, ...row } of rows) {
    const price = { mode: row.mode, overageUnit: row.overageUnit, overagePriceMinor: row.overagePriceMinor };
    await prisma.planLimit.upsert({
      where: { planVersionId_key: { planVersionId, key: row.key } },
      create: { ...row, ...(priceOnly ? defaultQuota(row.key) : {}), planVersionId },
      update: priceOnly ? price : row,
    });
  }
}

function defaultQuota(key) {
  const limit = LIMITS.find((item) => item.key === key);
  const { value, unlimited } = limit.fromColumn(LEGACY_COLUMN_DEFAULTS[limit.legacyColumn]);
  return { value: BigInt(Math.round(value)), unlimited };
}
