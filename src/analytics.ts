import {
  METRICS_BY_NAME,
  type FilterOperation,
  type Granularity,
  type MetricInfo,
} from "./catalog.js";
import { analyticsQueryLimiter, OPEN_CLOUD_BASE, request, sleep } from "./http.js";
import {
  daysBetween,
  describeRange,
  expectedBuckets,
  resolveRange,
  utcMidnight,
  type RangeInput,
  type TimeRange,
} from "./time.js";

const ANALYTICS_BASE = `${OPEN_CLOUD_BASE}/analytics-query-api`;

export interface QueryFilter {
  dimension: string;
  values: string[];
  operation: FilterOperation;
}

export interface MetricQuery extends RangeInput {
  universeId: string;
  metric: string;
  granularity?: Granularity;
  breakdown?: string[];
  filter?: QueryFilter[];
  limit?: number;
  /** Send the request even if it fails local catalog validation. */
  skipValidation?: boolean;
  /** Seconds to wait for a long-running operation before giving up. */
  pollTimeoutSeconds?: number;
}

export interface DataPoint {
  time: string;
  value: number;
  status?: string;
  stringValues?: string[];
}

interface RawSeries {
  breakdowns?: { dimension: string; value: string; displayValue?: string }[];
  dataPoints?: DataPoint[];
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

/** Cheap edit-distance ranking, only used to suggest a name after a typo. */
function closestNames(needle: string, haystack: string[], count = 5): string[] {
  const lower = needle.toLowerCase();
  return haystack
    .map((candidate) => {
      const c = candidate.toLowerCase();
      let score = 0;
      if (c === lower) score = 1000;
      else if (c.startsWith(lower) || lower.startsWith(c)) score = 500;
      else if (c.includes(lower) || lower.includes(c)) score = 250;
      // Reward shared prefix length so "DailyActive" ranks DailyActiveUsers first.
      let shared = 0;
      while (shared < c.length && shared < lower.length && c[shared] === lower[shared]) {
        shared++;
      }
      return { candidate, score: score + shared };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((x) => x.candidate);
}

export function lookupMetric(name: string): MetricInfo {
  const found = METRICS_BY_NAME.get(name);
  if (found) return found;

  const suggestions = closestNames(name, [...METRICS_BY_NAME.keys()]);
  throw new Error(
    `Unknown metric "${name}". Metric names are case-sensitive. ` +
      (suggestions.length
        ? `Did you mean: ${suggestions.join(", ")}? `
        : "") +
      `Use list_metrics to browse all ${METRICS_BY_NAME.size} supported metrics.`,
  );
}

/**
 * Check a query against the documented capabilities of its metric.
 *
 * The API answers every invalid combination with the same opaque 400/2001, and
 * each attempt burns one of 30 queries per minute — so it is worth catching
 * these locally and saying exactly what went wrong.
 */
export function validateQuery(
  info: MetricInfo,
  granularity: Granularity,
  range: TimeRange,
  breakdown: string[] = [],
  filter: QueryFilter[] = [],
  limit?: number,
  now: Date = new Date(),
): void {
  if (info.granularities.length && !info.granularities.includes(granularity)) {
    throw new Error(
      `Metric "${info.name}" does not support granularity "${granularity}". ` +
        `Supported: ${info.granularities.join(", ")}.`,
    );
  }

  if (info.retentionDays !== null) {
    // Retention is expressed in whole days and buckets are UTC-aligned, so the
    // boundary is midnight N days back — not a timestamp N*24h before this
    // instant. Measuring from "now" would reject `lastDays: 28` on a 28-day
    // metric for any call made after midnight, which is the obvious query.
    const earliest = new Date(
      utcMidnight(now).getTime() - info.retentionDays * 86_400_000,
    );
    if (range.start.getTime() < earliest.getTime()) {
      const age = daysBetween(range.start, now);
      throw new Error(
        `startTime ${range.startTime} is ${Math.round(age)} days ago, beyond the ` +
          `${info.retentionDays}-day retention for "${info.name}". ` +
          `Earliest queryable time is ${earliest.toISOString()}.`,
      );
    }
  }

  const spanDays = daysBetween(range.start, range.end);
  const COARSE: Granularity[] = ["OneWeek", "OneMonth", "None"];
  if (spanDays > 730 && !COARSE.includes(granularity)) {
    throw new Error(
      `Ranges longer than two years (this one is ${Math.round(spanDays)} days) only ` +
        `support OneWeek, OneMonth, or None granularity, not "${granularity}".`,
    );
  }

  const unknownDimension = (dimension: string, where: string) => {
    const suggestions = closestNames(dimension, info.dimensions, 3);
    throw new Error(
      `Dimension "${dimension}" in ${where} is not supported by metric "${info.name}". ` +
        (suggestions.length ? `Did you mean: ${suggestions.join(", ")}? ` : "") +
        `Supported dimensions: ${info.dimensions.join(", ") || "(none)"}.`,
    );
  };

  for (const dimension of breakdown) {
    if (!info.dimensions.includes(dimension)) unknownDimension(dimension, "breakdown");
  }
  for (const f of filter) {
    if (!info.dimensions.includes(f.dimension)) unknownDimension(f.dimension, "filter");
  }

  if (limit !== undefined && limit > 0) {
    // The docs restrict `limit` to the aggregate case; sending it otherwise is
    // silently ignored at best, so flag it rather than let it look effective.
    if (granularity !== "None") {
      throw new Error(
        `limit only applies when granularity is "None" (got "${granularity}"). ` +
          `Query with granularity "None" to rank breakdown series, then query the ` +
          `time series filtered to the winners.`,
      );
    }
    if (breakdown.length === 0) {
      throw new Error("limit only applies together with a breakdown.");
    }
  }
}

// ---------------------------------------------------------------------------
// Long-running operations
// ---------------------------------------------------------------------------

interface OperationEnvelope {
  path?: string;
  done?: boolean;
  response?: unknown;
  error?: { code?: number; message?: string };
}

/** Build the poll URL from the server-issued path, however it is formatted. */
export function operationUrl(path: string): string {
  const trimmed = path.replace(/^\/+/, "");
  if (/^https?:\/\//i.test(path)) return path;
  const withoutPrefix = trimmed.replace(/^analytics-query-api\//, "");
  return `${ANALYTICS_BASE}/${withoutPrefix}`;
}

function throwOperationError(err: { code?: number; message?: string }): never {
  const code = err.code ?? "unknown";
  const message = err.message ?? "Analytics query failed.";
  const hint =
    code === 2001
      ? " (code 2001 usually means an unsupported metric/granularity/dimension combination, or a startTime beyond the metric's retention window)"
      : code === 3000
        ? " (code 3000 means the query exceeded the data point budget — shorten the range, use a coarser granularity, or add a limit)"
        : "";
  throw new Error(`Analytics API error ${code}: ${message}${hint}`);
}

/**
 * Send an analytics query and follow it to completion.
 *
 * Small queries answer inline with `done: true`; anything larger returns a path
 * to poll. Note that a failed query still comes back as HTTP 200 with an `error`
 * body, so success has to be read off the envelope rather than the status code.
 */
async function runOperation(
  url: string,
  body: unknown,
  pollTimeoutSeconds: number,
): Promise<unknown> {
  const first = (await request(url, {
    method: "POST",
    json: body,
    limiter: analyticsQueryLimiter,
  })) as OperationEnvelope | null;

  let envelope = first ?? {};
  const deadline = Date.now() + pollTimeoutSeconds * 1000;
  let delay = 500;

  while (!envelope.done) {
    if (!envelope.path) {
      throw new Error(
        "Analytics API returned a pending operation with no path to poll. " +
          `Raw response: ${JSON.stringify(envelope)}`,
      );
    }
    if (Date.now() > deadline) {
      throw new Error(
        `Analytics query did not finish within ${pollTimeoutSeconds}s. Poll it later with ` +
          `get_analytics_operation using path "${envelope.path}", or narrow the query.`,
      );
    }
    await sleep(delay);
    delay = Math.min(delay * 1.5, 3000);
    envelope = ((await request(operationUrl(envelope.path), {})) ??
      {}) as OperationEnvelope;
  }

  if (envelope.error) throwOperationError(envelope.error);
  return envelope.response ?? null;
}

/** Fetch an already-issued operation without re-running the query. */
export async function getOperation(path: string): Promise<unknown> {
  const envelope = ((await request(operationUrl(path), {})) ?? {}) as OperationEnvelope;
  if (envelope.error) throwOperationError(envelope.error);
  return envelope;
}

// ---------------------------------------------------------------------------
// Summarization
// ---------------------------------------------------------------------------

export interface SeriesSummary {
  points: number;
  first: number | null;
  last: number | null;
  min: { time: string; value: number } | null;
  max: { time: string; value: number } | null;
  mean: number | null;
  median: number | null;
  stdDev: number | null;
  /** Total across buckets. Meaningless for rates and averages — see aggregationHint. */
  sum: number | null;
  /** Percent change from the first bucket to the last. */
  changePct: number | null;
  /** Least-squares slope in metric units per bucket. */
  trendPerBucket: number | null;
}

export interface Anomaly {
  time: string;
  value: number;
  zScore: number;
  direction: "high" | "low";
}

function round(n: number, places = 4): number {
  const factor = 10 ** places;
  return Math.round(n * factor) / factor;
}

function summarize(points: DataPoint[]): SeriesSummary {
  const values = points.map((p) => p.value).filter((v) => typeof v === "number" && Number.isFinite(v));
  if (values.length === 0) {
    return {
      points: 0,
      first: null,
      last: null,
      min: null,
      max: null,
      mean: null,
      median: null,
      stdDev: null,
      sum: null,
      changePct: null,
      trendPerBucket: null,
    };
  }

  const sum = values.reduce((a, b) => a + b, 0);
  const mean = sum / values.length;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const variance =
    values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length;

  let minPoint = points[0];
  let maxPoint = points[0];
  for (const p of points) {
    if (p.value < minPoint.value) minPoint = p;
    if (p.value > maxPoint.value) maxPoint = p;
  }

  const first = values[0];
  const last = values[values.length - 1];

  // Least-squares slope over bucket index; x is 0..n-1 so the denominator is a
  // constant of the sample size.
  let slope: number | null = null;
  if (values.length >= 2) {
    const xMean = (values.length - 1) / 2;
    let num = 0;
    let den = 0;
    values.forEach((y, i) => {
      num += (i - xMean) * (y - mean);
      den += (i - xMean) ** 2;
    });
    slope = den === 0 ? null : num / den;
  }

  return {
    points: values.length,
    first: round(first),
    last: round(last),
    min: { time: minPoint.time, value: round(minPoint.value) },
    max: { time: maxPoint.time, value: round(maxPoint.value) },
    mean: round(mean),
    median: round(median),
    stdDev: round(Math.sqrt(variance)),
    sum: round(sum),
    changePct: first === 0 ? null : round(((last - first) / Math.abs(first)) * 100, 2),
    trendPerBucket: slope === null ? null : round(slope),
  };
}

/** Buckets more than `threshold` standard deviations from the series mean. */
function findAnomalies(points: DataPoint[], threshold = 2.5): Anomaly[] {
  if (points.length < 8) return [];
  const values = points.map((p) => p.value);
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const stdDev = Math.sqrt(
    values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / values.length,
  );
  if (stdDev === 0) return [];

  return points
    .map((p) => ({
      time: p.time,
      value: round(p.value),
      zScore: round((p.value - mean) / stdDev, 2),
      direction: (p.value >= mean ? "high" : "low") as "high" | "low",
    }))
    .filter((a) => Math.abs(a.zScore) >= threshold);
}

const RATE_LIKE =
  /(Rate|CVR|Retention|Ratio|Stickiness|Percentage|Avg|Average|P10|P50|P90|PerDAU|PerUser|Utilization|FrameRate|Fps)/;

/**
 * Whether adding buckets together means anything. Retention percentages and
 * P90 latencies are the classic trap: their `sum` is a number, just not one
 * that describes anything real.
 */
function aggregationHint(metric: string): "sum-meaningful" | "average-only" {
  return RATE_LIKE.test(metric) ? "average-only" : "sum-meaningful";
}

export interface Series {
  label: string;
  breakdowns: { dimension: string; value: string; displayValue?: string }[];
  summary: SeriesSummary;
  anomalies: Anomaly[];
  /** Buckets in the requested range that the API returned no data for. */
  missingBuckets?: { count: number; times: string[] };
  dataPoints?: DataPoint[];
}

export interface MetricResult {
  metric: string;
  displayName: string;
  category: string;
  granularity: Granularity;
  range: { startTime: string; endTime: string; description: string };
  breakdown: string[];
  filter: QueryFilter[];
  aggregationHint: "sum-meaningful" | "average-only";
  seriesCount: number;
  series: Series[];
  notes: string[];
}

function seriesLabel(breakdowns: Series["breakdowns"]): string {
  if (!breakdowns.length) return "total";
  return breakdowns
    .map((b) => `${b.dimension}=${b.displayValue ?? b.value}`)
    .join(" / ");
}

// ---------------------------------------------------------------------------
// Public query surface
// ---------------------------------------------------------------------------

export interface QueryOptions {
  /** Include the raw per-bucket values. Off for wide reports, which only need summaries. */
  includeDataPoints?: boolean;
  /** Cap on data points returned per series; the summary still covers them all. */
  maxDataPoints?: number;
}

export async function queryMetric(
  query: MetricQuery,
  options: QueryOptions = {},
): Promise<MetricResult> {
  const { includeDataPoints = true, maxDataPoints = 400 } = options;
  const info = lookupMetric(query.metric);

  // OneDay suits nearly every metric; fall back to the metric's own default when
  // it does not support daily buckets (some monetization metrics are hourly).
  const granularity: Granularity =
    query.granularity ??
    ((info.granularities.includes("OneDay")
      ? "OneDay"
      : (info.granularities[0] as Granularity)) ?? "OneDay");

  const range = resolveRange(query);
  const breakdown = query.breakdown ?? [];
  const filter = query.filter ?? [];

  if (!query.skipValidation) {
    validateQuery(info, granularity, range, breakdown, filter, query.limit);
  }

  const body: Record<string, unknown> = {
    metric: info.name,
    granularity,
    startTime: range.startTime,
    endTime: range.endTime,
  };
  if (breakdown.length) body.breakdown = breakdown;
  if (filter.length) body.filter = filter;
  if (query.limit) body.limit = query.limit;

  const response = (await runOperation(
    `${ANALYTICS_BASE}/v1/universes/${query.universeId}/metrics`,
    body,
    query.pollTimeoutSeconds ?? 120,
  )) as { values?: RawSeries[] } | null;

  const rawSeries = response?.values ?? [];
  const expected = expectedBuckets(range, granularity);
  const notes: string[] = [];

  const series: Series[] = rawSeries.map((raw) => {
    const points = raw.dataPoints ?? [];
    const breakdowns = raw.breakdowns ?? [];

    let missing: Series["missingBuckets"];
    if (expected) {
      const present = new Set(points.map((p) => new Date(p.time).toISOString()));
      const absent = expected.filter((t) => !present.has(t));
      if (absent.length) {
        // The API omits empty buckets rather than returning zeros, so a gap is
        // ambiguous: no activity, or no data. Report it instead of inventing a 0.
        missing = { count: absent.length, times: absent.slice(0, 50) };
      }
    }

    return {
      label: seriesLabel(breakdowns),
      breakdowns,
      summary: summarize(points),
      anomalies: findAnomalies(points),
      ...(missing ? { missingBuckets: missing } : {}),
      ...(includeDataPoints
        ? {
            dataPoints:
              points.length > maxDataPoints ? points.slice(-maxDataPoints) : points,
          }
        : {}),
    };
  });

  if (series.length === 0) {
    notes.push(
      "No data returned. The experience may have had no activity in this range, " +
        "or the API key may lack analytics access to this universe.",
    );
  }
  if (series.some((s) => s.missingBuckets)) {
    notes.push(
      "Some buckets are absent. The API omits buckets with no activity rather than " +
        "returning zero, so treat gaps as 'no recorded activity', not as a data error.",
    );
  }
  if (includeDataPoints && series.some((s) => (s.dataPoints?.length ?? 0) >= maxDataPoints)) {
    notes.push(
      `Data points were truncated to the most recent ${maxDataPoints} per series; ` +
        "summary statistics still cover the full range.",
    );
  }
  if (series.some((s) => s.dataPoints?.some((p) => p.status === "Projected"))) {
    notes.push("Some data points are Projected — estimates that may still change.");
  }
  if (
    series.some((s) => s.dataPoints?.some((p) => p.status === "NotStatisticallySignificant"))
  ) {
    notes.push(
      "Some data points are NotStatisticallySignificant — the sample was too small to trust.",
    );
  }

  return {
    metric: info.name,
    displayName: info.displayName,
    category: info.category,
    granularity,
    range: {
      startTime: range.startTime,
      endTime: range.endTime,
      description: describeRange(range),
    },
    breakdown,
    filter,
    aggregationHint: aggregationHint(info.name),
    seriesCount: series.length,
    series,
    notes,
  };
}

export interface DimensionValuesQuery extends RangeInput {
  universeId: string;
  metric: string;
  dimensions: string[];
  filter?: QueryFilter[];
  granularity?: Granularity;
  limit?: number;
  skipValidation?: boolean;
  pollTimeoutSeconds?: number;
}

export interface DimensionValuesResult {
  metric: string;
  range: { startTime: string; endTime: string; description: string };
  dimensions: {
    dimension: string;
    valueCount: number;
    values: { value: string; displayValue?: string }[];
  }[];
}

export async function queryDimensionValues(
  query: DimensionValuesQuery,
): Promise<DimensionValuesResult> {
  const info = lookupMetric(query.metric);
  const range = resolveRange(query);

  if (!query.skipValidation) {
    for (const dimension of query.dimensions) {
      if (!info.dimensions.includes(dimension)) {
        throw new Error(
          `Dimension "${dimension}" is not supported by metric "${info.name}". ` +
            `Supported dimensions: ${info.dimensions.join(", ") || "(none)"}.`,
        );
      }
    }
  }

  const body: Record<string, unknown> = {
    metric: info.name,
    dimensions: query.dimensions,
    startTime: range.startTime,
    endTime: range.endTime,
  };
  if (query.filter?.length) body.filter = query.filter;
  if (query.granularity) body.granularity = query.granularity;
  if (query.limit) body.limit = query.limit;

  const response = (await runOperation(
    `${ANALYTICS_BASE}/v1/universes/${query.universeId}/dimension-values`,
    body,
    query.pollTimeoutSeconds ?? 120,
  )) as
    | { values?: { dimension: string; values?: { value: string; displayValue?: string }[] }[] }
    | null;

  return {
    metric: info.name,
    range: {
      startTime: range.startTime,
      endTime: range.endTime,
      description: describeRange(range),
    },
    dimensions: (response?.values ?? []).map((d) => ({
      dimension: d.dimension,
      valueCount: d.values?.length ?? 0,
      values: d.values ?? [],
    })),
  };
}
