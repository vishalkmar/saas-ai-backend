import { STANDARD_PLANS } from '../config/standard-plans.js';
import { prisma } from '../lib/prisma.js';
import { runAsSystem } from '../lib/tenant-scope.js';
import { limitsOfVersion } from './entitlement.service.js';
import { createPlan, updatePlanPricing } from './plan.service.js';

/**
 * Bring Free, Starter and Growth to the values in `config/standard-plans.js`
 * (Phase 48.6). Report-only unless `apply`.
 *
 * A missing plan is created. An existing one gets only the limits that differ,
 * through the normal plan edit — so workspaces already on it keep their
 * version, and the change is audited like any staff edit.
 *
 * @param {{ apply?: boolean }} [options]
 */
export async function syncStandardPlans({ apply = false } = {}) {
  const report = [];
  for (const standard of STANDARD_PLANS) {
    const plan = await runAsSystem('find a standard plan', () =>
      prisma.plan.findFirst({
        where: { key: standard.key, deletedAt: null },
        include: { versions: { where: { isCurrent: true }, include: { limits: true } } },
      }),
    );

    if (!plan) {
      report.push({ key: standard.key, action: 'create' });
      if (apply) {
        await createPlan({
          key: standard.key,
          name: standard.name,
          description: standard.description,
          sortOrder: standard.sortOrder,
          currency: 'INR',
          isPublic: true,
          isActive: true,
          pricing: standard.pricing,
          features: standard.features ?? {},
          limits: Object.entries(standard.limits).map(([key, limit]) => ({ key, ...limit })),
        });
      }
      continue;
    }

    const current = plan.versions[0] ? limitsOfVersion(plan.versions[0]) : {};
    const changes = Object.entries(standard.limits)
      .filter(([key, wanted]) => {
        const have = current[key];
        return (
          !have ||
          have.unlimited !== wanted.unlimited ||
          have.value !== wanted.value ||
          have.mode !== wanted.mode ||
          (wanted.mode === 'OVERAGE' && (have.overagePriceMinor !== wanted.overagePriceMinor || have.overageUnit !== wanted.overageUnit))
        );
      })
      .map(([key, limit]) => ({ key, ...limit }));

    report.push({ key: standard.key, action: changes.length ? 'update' : 'unchanged', limits: changes.map((change) => change.key) });
    if (apply && changes.length) await updatePlanPricing(plan.id, { limits: changes });
  }
  return report;
}
