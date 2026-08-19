import { METRICS, METRICS_BY_NAME, type Granularity, type MetricInfo } from "./catalog.js";
import {
  queryDimensionValues,
  queryMetric,
  type MetricResult,
  type QueryFilter,
  type Series,
} from "./analytics.js";
import {
  describeRange,
  precedingRange,
  resolveRange,
  type RangeInput,
  type TimeRange,
} from "./time.js";

/**
 * Run several queries with bounded concurrency.
 *
 * Individual failures are captured rather than thrown: a report spanning ads,
 * funnels, and custom events will legitimately fail on whichever of those an
 * experience does not use, and losing the other twelve results to one 400 would
 * make these tools useless.
 */
async function settleAll<T, R>(
  items: T[],
  worker: (item: T) => Promise<R>,
  concurrency = 5,
): Promise<{ item: T; value?: R; error?: string }[]> {
  const results: { item: T; value?: R; error?: string }[] = new Array(items.length);
  let cursor = 0;

  async function pump(): Promise<void> {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      const item = items[index];
      try {
        results[index] = { item, value: await worker(item) };
      } catch (err) {
        results[index] = {
          item,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, pump),
  );
  return results;
}

const RATE_LIKE =
  /(Rate|CVR|Retention|Ratio|Stickiness|Percentage|Avg|Average|P10|P50|P90|PerDAU|PerUser|Utilization|FrameRate|Fps)/;

/**
 * How to collapse a metric to one number for the period.
 *
 * Prefer the API's own `None` granularity: for user counts it returns distinct
 * users across the window, whereas adding daily figures would double-count
 * anyone who played on two days. Only when a metric has no `None` support do we
 * aggregate locally, and the choice is reported so the number is never anonymous.
 */
type Aggregation = "api-period-total" | "mean-of-buckets" | "sum-of-buckets";

function aggregationFor(info: MetricInfo): { granularity: Granularity; how: Aggregation } {
  if (info.granularities.includes("None")) {
    return { granularity: "None", how: "api-period-total" };
  }
  const granularity = (info.granularities.includes("OneDay")
    ? "OneDay"
    : info.granularities[0]) as Granularity;
  return {
    granularity,
    how: RATE_LIKE.test(info.name) ? "mean-of-buckets" : "sum-of-buckets",
  };
}

function collapse(series: Series | undefined, how: Aggregation): number | null {
  if (!series) return null;
  const { summary } = series;
  if (how === "mean-of-buckets") return summary.mean;
  if (how === "sum-of-buckets") return summary.sum;
  // A `None` query returns a single bucket covering the whole range.
  return summary.last ?? summary.first;
}

export interface Kpi {
  metric: string;
  displayName: string;
  category: string;
  value: number | null;
  /** How `value` was derived from the API response. */
  aggregation: Aggregation;
  previousValue?: number | null;
  changePct?: number | null;
  error?: string;
  previousError?: string;
}

async function kpiFor(
  universeId: string,
  metric: string,
  range: TimeRange,
): Promise<{ value: number | null; how: Aggregation; result: MetricResult }> {
  const info = METRICS_BY_NAME.get(metric);
  if (!info) throw new Error(`Unknown metric "${metric}".`);
  const { granularity, how } = aggregationFor(info);

  const result = await queryMetric(
    {
      universeId,
      metric,
      granularity,
      startTime: range.startTime,
      endTime: range.endTime,
    },
    { includeDataPoints: false },
  );

  // With no breakdown the API returns a single unlabelled series.
  return { value: collapse(result.series[0], how), how, result };
}

function pctChange(current: number | null, previous: number | null): number | null {
  if (current === null || previous === null || previous === 0) return null;
  return Math.round(((current - previous) / Math.abs(previous)) * 10000) / 100;
}

async function buildKpis(
  universeId: string,
  metrics: string[],
  range: TimeRange,
  previous: TimeRange | null,
): Promise<Kpi[]> {
  const current = await settleAll(metrics, (m) => kpiFor(universeId, m, range));
  const prior = previous
    ? await settleAll(metrics, (m) => kpiFor(universeId, m, previous))
    : [];

  return metrics.map((metric, i) => {
    const info = METRICS_BY_NAME.get(metric)!;
    const now = current[i];
    const before = prior[i];
    const value = now.value?.value ?? null;
    const previousValue = before?.value?.value ?? null;

    return {
      metric,
      displayName: info.displayName,
      category: info.category,
      value,
      aggregation: now.value?.how ?? aggregationFor(info).how,
      ...(previous
        ? {
            previousValue,
            changePct: pctChange(value, previousValue),
            ...(before?.error ? { previousError: before.error } : {}),
          }
        : {}),
      ...(now.error ? { error: now.error } : {}),
    };
  });
}

/**
 * KPIs that describe the health of an experience, ordered so the summary reads
 * top-down: how many players, how engaged, how well retained, how much revenue.
 */
export const OVERVIEW_METRICS = [
  "DailyActiveUsers",
  "MonthlyActiveUsers",
  "DauMauStickiness",
  "UniqueUsersWithPlaySessions",
  "Visits",
  "PeakConcurrentPlayers",
  "AverageSessionLengthMinutes",
  "AveragePlayTimeMinutesPerDAU",
  "TotalPlayTimeHours",
  "ForwardD1Retention",
  "ForwardD7Retention",
  "ForwardD30Retention",
  "DailyRevenue",
  "AverageRevenuePerUser",
  "AverageRevenuePerPayingUser",
  "PayingUsers",
  "PayingUsersCVR",
] as const;

export interface Finding {
  severity: "high" | "medium" | "info";
  metric: string;
  message: string;
}

/**
 * Metrics that get worse as they rise: failures, complaints, resource pressure,
 * and latency. Everything else — players, revenue, retention, session length,
 * frame rate — is better when it goes up, which is the safer default given how
 * much of the catalog is a count or a success rate.
 */
const LOWER_IS_BETTER =
  /(Crash|Oom|Abuse|Churn|MemoryUsage|CpuTime|CpuCoreUtilization|Ping|Difference|StorageUsageBytes|ConsumedListRequests|ConsumedReadRequests|ConsumedRemoveRequests|ConsumedWriteRequests)/;

/**
 * Flag KPIs that moved sharply against the previous period.
 *
 * This is arithmetic on the deltas, not a diagnosis — it points at what changed
 * so the numbers worth investigating surface without reading all seventeen rows.
 */
function findingsFromKpis(kpis: Kpi[]): Finding[] {
  const findings: Finding[] = [];

  for (const kpi of kpis) {
    if (kpi.changePct === null || kpi.changePct === undefined) continue;
    const magnitude = Math.abs(kpi.changePct);
    if (magnitude < 10) continue;

    const bad = LOWER_IS_BETTER.test(kpi.metric)
      ? kpi.changePct > 0
      : kpi.changePct < 0;
    const direction = kpi.changePct > 0 ? "up" : "down";
    findings.push({
      severity: magnitude >= 25 ? (bad ? "high" : "info") : bad ? "medium" : "info",
      metric: kpi.metric,
      message:
        `${kpi.displayName} is ${direction} ${magnitude.toFixed(1)}% vs the previous period ` +
        `(${kpi.previousValue ?? "n/a"} → ${kpi.value ?? "n/a"}).`,
    });
  }

  return findings.sort((a, b) => {
    const rank = { high: 0, medium: 1, info: 2 };
    return rank[a.severity] - rank[b.severity];
  });
}

export interface OverviewOptions extends RangeInput {
  universeId: string;
  metrics?: string[];
  compareToPreviousPeriod?: boolean;
  includeDailySeries?: boolean;
}

export interface Overview {
  universeId: string;
  period: string;
  previousPeriod?: string;
  kpis: Kpi[];
  findings: Finding[];
  dailySeries?: Record<string, MetricResult | { error: string }>;
  notes: string[];
}

export async function experienceOverview(opts: OverviewOptions): Promise<Overview> {
  const {
    universeId,
    metrics = [...OVERVIEW_METRICS],
    compareToPreviousPeriod = true,
    includeDailySeries = false,
  } = opts;

  const range = resolveRange(opts);
  const previous = compareToPreviousPeriod ? precedingRange(range) : null;

  const kpis = await buildKpis(universeId, metrics, range, previous);

  let dailySeries: Overview["dailySeries"];
  if (includeDailySeries) {
    const daily = metrics.filter((m) =>
      METRICS_BY_NAME.get(m)?.granularities.includes("OneDay"),
    );
    const settled = await settleAll(daily, (metric) =>
      queryMetric(
        {
          universeId,
          metric,
          granularity: "OneDay",
          startTime: range.startTime,
          endTime: range.endTime,
        },
        { includeDataPoints: true },
      ),
    );
    dailySeries = Object.fromEntries(
      settled.map((s) => [s.item, s.value ?? { error: s.error ?? "unknown error" }]),
    );
  }

  const notes = [
    "Values marked aggregation=api-period-total come from a single whole-period query, " +
      "so user counts are distinct users, not the sum of daily figures.",
  ];
  const failed = kpis.filter((k) => k.error);
  if (failed.length) {
    notes.push(
      `${failed.length} metric(s) failed and are reported with an error field — usually ` +
        "because the experience has no data for that feature.",
    );
  }

  return {
    universeId,
    period: describeRange(range),
    ...(previous ? { previousPeriod: describeRange(previous) } : {}),
    kpis,
    findings: compareToPreviousPeriod ? findingsFromKpis(kpis) : [],
    ...(dailySeries ? { dailySeries } : {}),
    notes,
  };
}

// ---------------------------------------------------------------------------
// Segment breakdown
// ---------------------------------------------------------------------------

export interface SegmentBreakdownOptions extends RangeInput {
  universeId: string;
  metric: string;
  /** Defaults to every dimension the metric supports. */
  dimensions?: string[];
  filter?: QueryFilter[];
  /** Max series per dimension, ranked by metric value. */
  limitPerDimension?: number;
}

export interface SegmentBreakdown {
  metric: string;
  displayName: string;
  period: string;
  aggregation: Aggregation;
  overall: number | null;
  dimensions: {
    dimension: string;
    segments: {
      value: string;
      displayValue?: string;
      metricValue: number | null;
      /** Ratio to the overall figure; 1.0 means the segment matches the average. */
      vsOverall: number | null;
      shareOfTotalPct?: number | null;
    }[];
    error?: string;
  }[];
  findings: Finding[];
}

/**
 * Slice one metric by every dimension it supports, in one call.
 *
 * This is the fastest way to answer "who is this bad for?" — a crash rate that
 * looks fine overall is often three times worse on one platform, and a single
 * breakdown query per dimension surfaces that without the agent guessing which
 * dimension to try.
 */
export async function segmentBreakdown(
  opts: SegmentBreakdownOptions,
): Promise<SegmentBreakdown> {
  const info = METRICS_BY_NAME.get(opts.metric);
  if (!info) throw new Error(`Unknown metric "${opts.metric}".`);

  const range = resolveRange(opts);
  const dimensions = opts.dimensions ?? info.dimensions;
  const { granularity, how } = aggregationFor(info);
  const supportsLimit = granularity === "None";

  const overallResult = await queryMetric(
    {
      universeId: opts.universeId,
      metric: opts.metric,
      granularity,
      startTime: range.startTime,
      endTime: range.endTime,
      filter: opts.filter,
    },
    { includeDataPoints: false },
  );
  const overall = collapse(overallResult.series[0], how);

  const settled = await settleAll(dimensions, (dimension) =>
    queryMetric(
      {
        universeId: opts.universeId,
        metric: opts.metric,
        granularity,
        startTime: range.startTime,
        endTime: range.endTime,
        breakdown: [dimension],
        filter: opts.filter,
        ...(supportsLimit && opts.limitPerDimension
          ? { limit: opts.limitPerDimension }
          : {}),
      },
      { includeDataPoints: false },
    ),
  );

  const sumMeaningful = how !== "mean-of-buckets";
  const findings: Finding[] = [];

  const byDimension = settled.map(({ item: dimension, value, error }) => {
    if (!value) return { dimension, segments: [], error };

    const segments = value.series
      .map((s) => {
        const metricValue = collapse(s, how);
        return {
          value: s.breakdowns[0]?.value ?? s.label,
          displayValue: s.breakdowns[0]?.displayValue,
          metricValue,
          vsOverall:
            metricValue !== null && overall !== null && overall !== 0
              ? Math.round((metricValue / overall) * 1000) / 1000
              : null,
        };
      })
      .sort((a, b) => (b.metricValue ?? -Infinity) - (a.metricValue ?? -Infinity));

    // Share only means something when the parts genuinely add to the whole.
    const total = sumMeaningful
      ? segments.reduce((acc, s) => acc + (s.metricValue ?? 0), 0)
      : 0;
    const withShare = segments.map((s) => ({
      ...s,
      ...(sumMeaningful && total > 0
        ? {
            shareOfTotalPct:
              Math.round(((s.metricValue ?? 0) / total) * 10000) / 100,
          }
        : {}),
    }));

    // Only rate-like metrics compare meaningfully against the overall figure;
    // a count segment is naturally smaller than the total and says nothing.
    if (!sumMeaningful) {
      for (const s of withShare) {
        if (s.vsOverall === null) continue;
        if (s.vsOverall >= 1.5 || s.vsOverall <= 0.67) {
          findings.push({
            severity: s.vsOverall >= 2 || s.vsOverall <= 0.5 ? "high" : "medium",
            metric: opts.metric,
            message:
              `${dimension}=${s.displayValue ?? s.value} is ${s.vsOverall}x the overall ` +
              `${info.displayName} (${s.metricValue} vs ${overall}).`,
          });
        }
      }
    }

    return { dimension, segments: withShare };
  });

  return {
    metric: info.name,
    displayName: info.displayName,
    period: describeRange(range),
    aggregation: how,
    overall,
    dimensions: byDimension,
    findings,
  };
}

// ---------------------------------------------------------------------------
// Period comparison
// ---------------------------------------------------------------------------

export interface ComparePeriodsOptions {
  universeId: string;
  metrics: string[];
  current: RangeInput;
  /** Defaults to the equally-sized window immediately before `current`. */
  baseline?: RangeInput;
  breakdown?: string[];
  filter?: QueryFilter[];
}

export interface PeriodComparison {
  currentPeriod: string;
  baselinePeriod: string;
  metrics: {
    metric: string;
    displayName: string;
    aggregation: Aggregation;
    series: {
      label: string;
      current: number | null;
      baseline: number | null;
      changePct: number | null;
      absoluteChange: number | null;
    }[];
    error?: string;
  }[];
}

export async function comparePeriods(
  opts: ComparePeriodsOptions,
): Promise<PeriodComparison> {
  const current = resolveRange(opts.current);
  const baseline = opts.baseline ? resolveRange(opts.baseline) : precedingRange(current);

  const runOne = async (metric: string, range: TimeRange) => {
    const info = METRICS_BY_NAME.get(metric);
    if (!info) throw new Error(`Unknown metric "${metric}".`);
    const { granularity, how } = aggregationFor(info);
    const result = await queryMetric(
      {
        universeId: opts.universeId,
        metric,
        granularity,
        startTime: range.startTime,
        endTime: range.endTime,
        breakdown: opts.breakdown,
        filter: opts.filter,
      },
      { includeDataPoints: false },
    );
    return { info, how, result };
  };

  const currentResults = await settleAll(opts.metrics, (m) => runOne(m, current));
  const baselineResults = await settleAll(opts.metrics, (m) => runOne(m, baseline));

  return {
    currentPeriod: describeRange(current),
    baselinePeriod: describeRange(baseline),
    metrics: opts.metrics.map((metric, i) => {
      const now = currentResults[i];
      const before = baselineResults[i];
      const info = METRICS_BY_NAME.get(metric);

      if (!now.value) {
        return {
          metric,
          displayName: info?.displayName ?? metric,
          aggregation: "api-period-total" as Aggregation,
          series: [],
          error: now.error ?? "query failed",
        };
      }

      const how = now.value.how;
      const baselineByLabel = new Map(
        (before?.value?.result.series ?? []).map((s) => [s.label, s] as const),
      );

      return {
        metric,
        displayName: now.value.info.displayName,
        aggregation: how,
        series: now.value.result.series.map((s) => {
          const currentValue = collapse(s, how);
          const baselineValue = collapse(baselineByLabel.get(s.label), how);
          return {
            label: s.label,
            current: currentValue,
            baseline: baselineValue,
            changePct: pctChange(currentValue, baselineValue),
            absoluteChange:
              currentValue !== null && baselineValue !== null
                ? Math.round((currentValue - baselineValue) * 10000) / 10000
                : null,
          };
        }),
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Funnels
// ---------------------------------------------------------------------------

export interface FunnelOptions extends RangeInput {
  universeId: string;
  /** Omit to report on every funnel found in the range. */
  funnelName?: string;
  breakdown?: string[];
}

export interface FunnelReport {
  period: string;
  funnels: {
    funnelName: string;
    steps: {
      step: string;
      displayName?: string;
      users: number | null;
      /** Share of step-1 users still present at this step. */
      overallCompletionPct: number | null;
      /** Share of users reaching this step who go on to the next one. */
      stepCompletionPct: number | null;
      churnPct: number | null;
    }[];
    biggestDropOff: { step: string; churnPct: number } | null;
    error?: string;
  }[];
  notes: string[];
}

/**
 * Resolve a funnel end to end.
 *
 * Funnel step IDs are defined by the experience, not by Roblox, so they have to
 * be discovered before any step metric can be filtered — this runs both halves
 * of that two-request dance and stitches the result into an ordered funnel.
 */
export async function funnelReport(opts: FunnelOptions): Promise<FunnelReport> {
  const range = resolveRange(opts);
  const notes: string[] = [];

  let funnelNames: string[];
  if (opts.funnelName) {
    funnelNames = [opts.funnelName];
  } else {
    const discovered = await queryDimensionValues({
      universeId: opts.universeId,
      metric: "FunnelUserTotalCount",
      dimensions: ["FunnelName"],
      startTime: range.startTime,
      endTime: range.endTime,
    });
    funnelNames = discovered.dimensions[0]?.values.map((v) => v.value) ?? [];
    if (funnelNames.length === 0) {
      notes.push(
        "No funnels found in this range. Funnels come from AnalyticsService:LogFunnelStepEvent " +
          "calls in your experience, and a step only appears on days a player reached it — " +
          "try a longer range if you expect one.",
      );
    }
  }

  const funnels = await settleAll(
    funnelNames,
    async (funnelName) => {
      const nameFilter: QueryFilter = {
        dimension: "FunnelName",
        values: [funnelName],
        operation: "In",
      };
      const common = {
        universeId: opts.universeId,
        granularity: "None" as Granularity,
        startTime: range.startTime,
        endTime: range.endTime,
        breakdown: ["FunnelStep", ...(opts.breakdown ?? [])],
        filter: [nameFilter],
      };

      const [users, overall, stepwise, churn] = await Promise.all([
        queryMetric({ ...common, metric: "FunnelUserTotalCount" }, { includeDataPoints: false }),
        queryMetric(
          { ...common, metric: "FunnelUserOverallCompletionRate" },
          { includeDataPoints: false },
        ),
        queryMetric(
          { ...common, metric: "FunnelUserStepCompletionRate" },
          { includeDataPoints: false },
        ),
        queryMetric({ ...common, metric: "FunnelUserChurnRate" }, { includeDataPoints: false }),
      ]);

      const stepValue = (result: MetricResult, step: string) =>
        collapse(
          result.series.find((s) => s.breakdowns.some((b) => b.value === step)),
          "api-period-total",
        );

      const steps = users.series
        .map((s) => {
          const bd = s.breakdowns.find((b) => b.dimension === "FunnelStep");
          const step = bd?.value ?? s.label;
          return {
            step,
            displayName: bd?.displayValue,
            users: collapse(s, "api-period-total"),
            overallCompletionPct: stepValue(overall, step),
            stepCompletionPct: stepValue(stepwise, step),
            churnPct: stepValue(churn, step),
          };
        })
        // Step IDs are numeric strings; sort numerically so the funnel reads in order.
        .sort((a, b) => Number(a.step) - Number(b.step));

      const worst = steps
        .filter((s) => s.churnPct !== null)
        .sort((a, b) => (b.churnPct ?? 0) - (a.churnPct ?? 0))[0];

      return {
        funnelName,
        steps,
        biggestDropOff: worst ? { step: worst.step, churnPct: worst.churnPct! } : null,
      };
    },
    2,
  );

  return {
    period: describeRange(range),
    funnels: funnels.map((f) =>
      f.value ?? { funnelName: f.item, steps: [], biggestDropOff: null, error: f.error },
    ),
    notes,
  };
}

// ---------------------------------------------------------------------------
// Themed metric packs
// ---------------------------------------------------------------------------

/** Named metric groups behind the themed report tools. */
export const METRIC_PACKS = {
  retention: [
    "ForwardD1Retention",
    "ForwardD7Retention",
    "ForwardD30Retention",
    "DailyCohortRetention",
    "WeeklyCohortRetention",
    "DauMauStickiness",
  ],
  engagement: [
    "DailyActiveUsers",
    "MonthlyActiveUsers",
    "AverageSessionLengthMinutes",
    "AveragePlayTimeMinutesPerDAU",
    "TotalPlayTimeHours",
    "PeakConcurrentPlayers",
    "Visits",
    "SessionDurationSecondsP50",
    "SessionDurationSecondsP90",
    "TotalSessionsEndedInBucket",
  ],
  monetization: [
    "DailyRevenue",
    "AverageRevenuePerUser",
    "AverageRevenuePerPayingUser",
    "PayingUsers",
    "PayingUsersCVR",
    "ItemMonetizationRevenue",
  ],
  acquisition: [
    "UniqueUsersWithImpressions",
    "UniqueUsersWithClicks",
    "UniqueUsersWithPlaySessions",
    "QualifiedUniqueUsersWithPlaySessions",
    "ImpressionCVR",
    "ClickCVR",
    "EndToEndCVR",
    "QualifiedEndToEndCVR",
    "RFYPlayThroughRate",
    "RFYQualifiedPTR",
    "RFYDeepEngagementRate",
  ],
  performance: [
    "ClientCrashRate15m",
    "ClientCrashCount",
    "ServerCrashCount",
    "OomUnexpectedExits",
    "ClientFpsP50",
    "ClientFpsP10",
    "ServerFrameRateP50",
    "ClientMemoryUsageP90",
    "ClientMemoryUsagePercentageP90",
    "MemoryUsageP90",
    "CpuTimeP90",
    "ClientCpuTimeAvg",
    "CpuCoreUtilization",
  ],
  economy: [
    "EconomyTransactionAmount",
    "EconomyTransactionCount",
    "EconomyAverageWalletBalance",
  ],
  thumbnails: [
    "ThumbnailImpressions",
    "ThumbnailQualifiedPlays",
    "ThumbnailQualifiedPTR",
    "ThumbnailL7QualifiedPTR",
    "ThumbnailAverageSessionLengthMinutes",
  ],
  safety: ["TotalAbuseReports", "UniqueAbuseReportSubmittersPer1000PlaytimeHours"],
  ads: [
    "AdsPublisherReportingTotalImpressions",
    "AdsPublisherReportingTotalRevenueRobux",
    "AdsPublisherReportingVideo2DImpressions",
    "AdsPublisherReportingVideo2DRevenueRobux",
    "AdsPublisherReportingVideo2DDailyUniqueViewer",
    "AdsPublisherReportingVideo2DEpmNoUnvalidatedPc",
  ],
  infrastructure: [
    "DataStoreRequests",
    "DataStoreStorageUsageBytes",
    "DataStoreReadRequests",
    "DataStoreWriteRequests",
    "DataStoreRequestsByStatus",
    "MemoryStoreRequests",
    "MemoryStoreMemoryUsageBytes",
  ],
  customEvents: [
    "CustomEventCount",
    "CustomEventCountUser",
    "CustomEventSumValue",
    "CustomEventAvgValue",
    "CustomEventAvgPerUserValue",
  ],
} as const;

export type MetricPack = keyof typeof METRIC_PACKS;

export interface PackReportOptions extends RangeInput {
  universeId: string;
  pack: MetricPack;
  breakdown?: string[];
  filter?: QueryFilter[];
  compareToPreviousPeriod?: boolean;
  includeDataPoints?: boolean;
  granularity?: Granularity;
}

export interface PackReport {
  pack: MetricPack;
  period: string;
  previousPeriod?: string;
  kpis?: Kpi[];
  findings: Finding[];
  series: Record<string, MetricResult | { error: string }>;
}

/**
 * Query a themed group of metrics in one call, optionally sliced and compared.
 *
 * Reaching for "how is monetization doing" as one tool call rather than six
 * keeps the 30-queries-per-minute budget predictable and keeps related numbers
 * on the same time range, which hand-assembled queries tend to get wrong.
 */
export async function packReport(opts: PackReportOptions): Promise<PackReport> {
  const metrics = [...METRIC_PACKS[opts.pack]];
  const range = resolveRange(opts);
  const previous = opts.compareToPreviousPeriod ? precedingRange(range) : null;

  const settled = await settleAll(metrics, async (metric) => {
    const info = METRICS_BY_NAME.get(metric)!;
    const granularity =
      opts.granularity ??
      ((info.granularities.includes("OneDay")
        ? "OneDay"
        : info.granularities[0]) as Granularity);
    // A pack is a convenience grouping, so silently drop breakdowns a given
    // metric cannot take rather than failing the whole entry.
    const breakdown = (opts.breakdown ?? []).filter((d) => info.dimensions.includes(d));
    const filter = (opts.filter ?? []).filter((f) => info.dimensions.includes(f.dimension));

    return queryMetric(
      {
        universeId: opts.universeId,
        metric,
        granularity,
        startTime: range.startTime,
        endTime: range.endTime,
        breakdown,
        filter,
      },
      { includeDataPoints: opts.includeDataPoints ?? false },
    );
  });

  const kpis = previous ? await buildKpis(opts.universeId, metrics, range, previous) : undefined;

  return {
    pack: opts.pack,
    period: describeRange(range),
    ...(previous ? { previousPeriod: describeRange(previous) } : {}),
    ...(kpis ? { kpis } : {}),
    findings: kpis ? findingsFromKpis(kpis) : [],
    series: Object.fromEntries(
      settled.map((s) => [s.item, s.value ?? { error: s.error ?? "unknown error" }]),
    ),
  };
}

/** Metric names in a pack, for tool descriptions and validation messages. */
export function packMetrics(pack: MetricPack): string[] {
  return [...METRIC_PACKS[pack]];
}

export function allMetricNames(): string[] {
  return METRICS.map((m) => m.name);
}
