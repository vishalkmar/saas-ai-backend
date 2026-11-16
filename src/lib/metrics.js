/**
 * Process metrics in the Prometheus text format (Phase 32, module 32.05).
 *
 * No client library: the format is a few lines of text, and the only things
 * worth measuring here are counters and one latency histogram. A scraper
 * (Grafana Agent, Prometheus, Better Stack) reads `GET /v1/health/metrics`.
 *
 * ## Labels are bounded on purpose
 *
 * A label value becomes a time series. Labelling by raw URL would create one
 * series per ticket id and run the scraper out of memory, so HTTP requests are
 * labelled by the **route pattern** (`/v1/tickets/:id`), status by its class
 * (`2xx`), and anything that matched no route as `unmatched`. Tenant ids are
 * never a label — per-tenant numbers live in the usage tables (Phase 29).
 *
 * The numbers are per process. Two instances are two scrape targets; adding
 * them up is the scraper's job, as it is for every Prometheus exporter.
 */

/** Seconds. Chosen around the chat SLO (p95 under 2.5 s platform time). */
export const LATENCY_BUCKETS = [0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

/** @type {Map<string, {help: string, type: 'counter'|'gauge'|'histogram', series: Map<string, any>}>} */
const registry = new Map();

function family(name, help, type) {
  let entry = registry.get(name);
  if (!entry) {
    entry = { help, type, series: new Map() };
    registry.set(name, entry);
  }
  return entry;
}

/** Stable key for a label set, so `{a,b}` and `{b,a}` are the same series. */
function labelKey(labels) {
  return Object.keys(labels)
    .sort()
    .map(
      (key) =>
        `${key}="${String(labels[key]).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`,
    )
    .join(',');
}

/**
 * @param {string} name
 * @param {string} help
 * @param {Record<string, string|number>} [labels]
 * @param {number} [by]
 */
export function incCounter(name, help, labels = {}, by = 1) {
  const metric = family(name, help, 'counter');
  const key = labelKey(labels);
  metric.series.set(key, (metric.series.get(key) ?? 0) + by);
}

/** A value read at scrape time, such as uptime or a queue depth. */
export function setGauge(name, help, labels = {}, value = 0) {
  family(name, help, 'gauge').series.set(labelKey(labels), value);
}

/**
 * @param {string} name
 * @param {string} help
 * @param {Record<string, string|number>} labels
 * @param {number} seconds
 */
export function observeHistogram(name, help, labels, seconds) {
  const metric = family(name, help, 'histogram');
  const key = labelKey(labels);
  let series = metric.series.get(key);
  if (!series) {
    series = { buckets: LATENCY_BUCKETS.map(() => 0), sum: 0, count: 0 };
    metric.series.set(key, series);
  }
  LATENCY_BUCKETS.forEach((bound, index) => {
    if (seconds <= bound) series.buckets[index] += 1;
  });
  series.sum += seconds;
  series.count += 1;
}

const withLabels = (name, key, extra) => {
  const all = [key, extra].filter(Boolean).join(',');
  return all ? `${name}{${all}}` : name;
};

/** Everything, in exposition format 0.0.4. */
export function renderMetrics() {
  const lines = [];
  for (const [name, metric] of registry) {
    lines.push(`# HELP ${name} ${metric.help}`, `# TYPE ${name} ${metric.type}`);
    for (const [key, value] of metric.series) {
      if (metric.type !== 'histogram') {
        lines.push(`${withLabels(name, key)} ${value}`);
        continue;
      }
      LATENCY_BUCKETS.forEach((bound, index) => {
        lines.push(`${withLabels(`${name}_bucket`, key, `le="${bound}"`)} ${value.buckets[index]}`);
      });
      lines.push(`${withLabels(`${name}_bucket`, key, 'le="+Inf"')} ${value.count}`);
      lines.push(`${withLabels(`${name}_sum`, key)} ${value.sum}`);
      lines.push(`${withLabels(`${name}_count`, key)} ${value.count}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Tests only. */
export function resetMetrics() {
  registry.clear();
}
