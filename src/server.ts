import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  ALL_DIMENSIONS,
  FILTER_OPERATIONS,
  GRANULARITIES,
  METRICS,
  METRICS_BY_NAME,
  METRIC_CATEGORIES,
} from "./catalog.js";
import {
  getOperation,
  lookupMetric,
  queryDimensionValues,
  queryMetric,
  type QueryFilter,
} from "./analytics.js";
import {
  comparePeriods,
  experienceOverview,
  funnelReport,
  METRIC_PACKS,
  OVERVIEW_METRICS,
  packReport,
  segmentBreakdown,
  type MetricPack,
} from "./reports.js";
import {
  configPath,
  defaultUniverseId,
  resolveApiKey,
  resolveUniverseId,
  saveDefaultUniverseId,
  saveUniverseAlias,
  universeAliases,
} from "./config.js";
import {
  discoverExperiences,
  getPlace,
  getPublicStats,
  getUniverse,
  listGroupUniverses,
  resolveUsername,
} from "./universe.js";
import {
  analyticsAccess,
  getUserProfile,
  introspectKey,
  listUserGroups,
} from "./identity.js";
import { cachePath, cacheStats, clearCache } from "./cache.js";

export const VERSION = "0.1.0";

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

function ok(data: unknown): ToolResult {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text }] };
}

function fail(err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: `Error: ${message}` }], isError: true };
}

/** Wrap a handler so a thrown error becomes an MCP error result, not a crash. */
function handler<A>(fn: (args: A) => Promise<unknown>) {
  return async (args: A): Promise<ToolResult> => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return fail(err);
    }
  };
}

// ---------------------------------------------------------------------------
// Shared schema fragments
// ---------------------------------------------------------------------------

const universeIdSchema = z
  .string()
  .optional()
  .describe(
    "Roblox universe (experience) ID, or a saved alias. Optional when a default " +
      "universe is configured — use get_server_status to check, or find_universes to look one up.",
  );

const granularitySchema = z
  .enum(GRANULARITIES)
  .describe(
    "Time bucket size. OneDay suits most metrics; OneMinute/HalfHour/OneHour are for " +
      "performance metrics; None returns a single aggregate for the whole range " +
      "(the correct way to get distinct users or total revenue for a period).",
  );

const filterSchema = z
  .array(
    z.object({
      dimension: z.string().describe("Dimension name, e.g. Platform or Country."),
      values: z.array(z.string()).describe("Values to match. Use list_dimension_values to discover them."),
      operation: z.enum(FILTER_OPERATIONS).describe("How to compare against the values."),
    }),
  )
  .optional()
  .describe("Narrow results to specific dimension values.");

const rangeSchema = {
  startTime: z
    .string()
    .optional()
    .describe(
      "Inclusive start. RFC 3339 (2026-01-01T00:00:00Z), a date (2026-01-01), or " +
        "relative (-30d, -12w, -6mo, -2y, -48h, today, yesterday).",
    ),
  endTime: z
    .string()
    .optional()
    .describe(
      "Exclusive end. Defaults to today's UTC midnight so only complete buckets are " +
        "returned — pass 'now' if you want the partial current day included.",
    ),
  lastDays: z
    .number()
    .positive()
    .optional()
    .describe("Shorthand for the last N complete UTC days. Cannot be combined with startTime."),
};

function toFilters(filter: unknown): QueryFilter[] | undefined {
  return filter as QueryFilter[] | undefined;
}

// ---------------------------------------------------------------------------
// Catalog tools
// ---------------------------------------------------------------------------

function registerCatalogTools(server: McpServer): void {
  server.registerTool(
    "list_metrics",
    {
      description:
        `Browse the ${METRICS.length} metrics the Roblox Analytics Query API supports, across ` +
        `${METRIC_CATEGORIES.length} categories (${METRIC_CATEGORIES.join(", ")}). ` +
        "Start here when you do not already know the exact metric name — names are " +
        "case-sensitive and the API rejects anything it does not recognise. Filter by " +
        "free-text search, category, a dimension the metric must support, or a granularity " +
        "it must allow. Returns names and labels only unless includeDetails is set.",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe("Case-insensitive substring match against metric name and display label."),
        category: z.enum(METRIC_CATEGORIES).optional().describe("Restrict to one category."),
        supportsDimension: z
          .string()
          .optional()
          .describe("Only metrics that can be broken down or filtered by this dimension."),
        supportsGranularity: z
          .enum(GRANULARITIES)
          .optional()
          .describe("Only metrics that accept this bucket size."),
        includeDetails: z
          .boolean()
          .optional()
          .describe("Include granularities, retention, and the full dimension list per metric."),
      },
    },
    handler(async ({ search, category, supportsDimension, supportsGranularity, includeDetails }) => {
      const needle = search?.toLowerCase();
      const matches = METRICS.filter((m) => {
        if (category && m.category !== category) return false;
        if (supportsDimension && !m.dimensions.includes(supportsDimension)) return false;
        if (supportsGranularity && !m.granularities.includes(supportsGranularity)) return false;
        if (needle) {
          const haystack = `${m.name} ${m.displayName} ${m.category}`.toLowerCase();
          if (!haystack.includes(needle)) return false;
        }
        return true;
      });

      return {
        count: matches.length,
        totalAvailable: METRICS.length,
        metrics: matches.map((m) =>
          includeDetails
            ? m
            : {
                name: m.name,
                displayName: m.displayName,
                category: m.category,
                granularities: m.granularities,
                retentionDays: m.retentionDays,
                dimensionCount: m.dimensions.length,
              },
        ),
        ...(matches.length === 0
          ? {
              hint:
                "No metric matched. Try a broader search, or drop the dimension/granularity filter. " +
                `Known dimensions: ${ALL_DIMENSIONS.slice(0, 25).join(", ")}…`,
            }
          : {}),
      };
    }),
  );

  server.registerTool(
    "describe_metric",
    {
      description:
        "Full definition of one or more metrics: display label, category, every granularity " +
        "the API accepts, how many days of history are retained, and every dimension valid " +
        "in breakdown or filter. Check this before querying an unfamiliar metric — an " +
        "unsupported granularity or dimension returns an opaque 400 and burns query budget.",
      inputSchema: {
        metrics: z
          .array(z.string())
          .min(1)
          .describe("Exact, case-sensitive metric names, e.g. ['DailyActiveUsers']."),
      },
    },
    handler(async ({ metrics }) => ({
      metrics: metrics.map((name) => {
        try {
          const info = lookupMetric(name);
          return {
            ...info,
            docsUrl: info.docs ? `https://create.roblox.com${info.docs}` : null,
          };
        } catch (err) {
          return { name, error: err instanceof Error ? err.message : String(err) };
        }
      }),
    })),
  );

  server.registerTool(
    "list_dimensions",
    {
      description:
        `List the ${ALL_DIMENSIONS.length} dimensions available for breakdowns and filters, ` +
        "each with the metrics that support it. Use this to answer 'what can I slice this by' " +
        "or, in reverse, 'which metrics can I break down by Country'. Dimension *values* " +
        "(the actual countries, product IDs, funnel steps) come from list_dimension_values.",
      inputSchema: {
        search: z.string().optional().describe("Case-insensitive substring match on the dimension name."),
        includeMetrics: z
          .boolean()
          .optional()
          .describe("Include the list of metric names supporting each dimension. Verbose."),
      },
    },
    handler(async ({ search, includeMetrics }) => {
      const needle = search?.toLowerCase();
      const dimensions = ALL_DIMENSIONS.filter(
        (d) => !needle || d.toLowerCase().includes(needle),
      ).map((dimension) => {
        const supporting = METRICS.filter((m) => m.dimensions.includes(dimension));
        return {
          dimension,
          metricCount: supporting.length,
          categories: [...new Set(supporting.map((m) => m.category))],
          ...(includeMetrics ? { metrics: supporting.map((m) => m.name) } : {}),
        };
      });
      return { count: dimensions.length, dimensions };
    }),
  );
}

// ---------------------------------------------------------------------------
// Query tools
// ---------------------------------------------------------------------------

function registerQueryTools(server: McpServer): void {
  server.registerTool(
    "query_metric",
    {
      description:
        "Query one analytics metric as a time series. This is the core read tool — everything " +
        "the Analytics Query API exposes is reachable through it.\n\n" +
        "Returns, per series: summary statistics (first, last, min, max, mean, median, stdDev, " +
        "sum, percent change, trend per bucket), outlier buckets beyond 2.5 standard deviations, " +
        "any buckets the API returned no data for, and the raw data points.\n\n" +
        "Use `breakdown` to split into one series per dimension value, and `filter` to narrow " +
        "the population. The request is validated against the metric's documented capabilities " +
        "before it is sent, so mistakes come back as a clear message rather than an opaque 400.\n\n" +
        "Note `aggregationHint`: for rates, averages, and percentiles the `sum` of buckets is " +
        "not a meaningful number — read `mean` instead.",
      inputSchema: {
        universeId: universeIdSchema,
        metric: z
          .string()
          .describe("Exact, case-sensitive metric name. Use list_metrics to find one."),
        granularity: granularitySchema
          .optional()
          .describe(
            "Time bucket size. Defaults to OneDay, or the metric's coarsest supported option " +
              "when it has no daily bucket.",
          ),
        ...rangeSchema,
        breakdown: z
          .array(z.string())
          .optional()
          .describe(
            "Dimensions to split by, one series per value, e.g. ['Platform']. Must be " +
              "supported by the metric — see describe_metric.",
          ),
        filter: filterSchema,
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Cap on breakdown series, ranked by value. Only valid with granularity 'None' " +
              "and a breakdown — the documented way to find the top N segments.",
          ),
        includeDataPoints: z
          .boolean()
          .optional()
          .describe("Include raw per-bucket values. Default true. Turn off for a summary-only view."),
        maxDataPoints: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Cap on data points returned per series (most recent kept). Default 400."),
        skipValidation: z
          .boolean()
          .optional()
          .describe(
            "Send the request even if it fails local validation. Use only if you believe the " +
              "API supports something the bundled catalog does not list.",
          ),
      },
    },
    handler(async (args) =>
      queryMetric(
        {
          universeId: resolveUniverseId(args.universeId),
          metric: args.metric,
          granularity: args.granularity,
          startTime: args.startTime,
          endTime: args.endTime,
          lastDays: args.lastDays,
          breakdown: args.breakdown,
          filter: toFilters(args.filter),
          limit: args.limit,
          skipValidation: args.skipValidation,
        },
        {
          includeDataPoints: args.includeDataPoints,
          maxDataPoints: args.maxDataPoints,
        },
      ),
    ),
  );

  server.registerTool(
    "query_metrics",
    {
      description:
        "Query several metrics over the same time range in one call, with the same breakdown " +
        "and filter applied to each. Prefer this over repeated query_metric calls: the API " +
        "allows only 30 queries per minute per account, and this paces them automatically.\n\n" +
        "A metric that fails (commonly because the experience does not use that feature) is " +
        "reported with an error field and does not abort the rest. Breakdowns and filters a " +
        "given metric does not support are dropped for that metric rather than failing it.",
      inputSchema: {
        universeId: universeIdSchema,
        metrics: z.array(z.string()).min(1).describe("Exact, case-sensitive metric names."),
        granularity: granularitySchema.optional(),
        ...rangeSchema,
        breakdown: z.array(z.string()).optional().describe("Dimensions to split by, where supported."),
        filter: filterSchema,
        includeDataPoints: z
          .boolean()
          .optional()
          .describe("Include raw per-bucket values. Default false for this multi-metric view."),
      },
    },
    handler(async (args) => {
      const universeId = resolveUniverseId(args.universeId);
      const results: Record<string, unknown> = {};

      // Sequential on purpose: the shared limiter would serialize these anyway,
      // and running in order keeps partial output readable when one fails.
      for (const metric of args.metrics) {
        try {
          const info = METRICS_BY_NAME.get(metric);
          const breakdown = (args.breakdown ?? []).filter((d) =>
            info ? info.dimensions.includes(d) : true,
          );
          const filter = (toFilters(args.filter) ?? []).filter((f) =>
            info ? info.dimensions.includes(f.dimension) : true,
          );
          results[metric] = await queryMetric(
            {
              universeId,
              metric,
              granularity: args.granularity,
              startTime: args.startTime,
              endTime: args.endTime,
              lastDays: args.lastDays,
              breakdown,
              filter,
            },
            { includeDataPoints: args.includeDataPoints ?? false },
          );
        } catch (err) {
          results[metric] = { error: err instanceof Error ? err.message : String(err) };
        }
      }
      return { metrics: results };
    }),
  );

  server.registerTool(
    "list_dimension_values",
    {
      description:
        "List the actual values a dimension took over a date range — the countries, product " +
        "IDs, funnel names, funnel step IDs, custom event names, or place versions present in " +
        "your data. Run this before filtering: filters match raw values exactly, and guessing " +
        "them wastes queries.\n\n" +
        "Values only appear for periods with activity, so widen the range if something you " +
        "expect is missing. The `metric` argument selects which namespace of dimensions to " +
        "resolve against; it does not compute the metric.",
      inputSchema: {
        universeId: universeIdSchema,
        metric: z
          .string()
          .describe("Metric providing dimension context, e.g. 'DailyActiveUsers' for Country."),
        dimensions: z.array(z.string()).min(1).describe("Dimension names to resolve, e.g. ['Country']."),
        ...rangeSchema,
        filter: filterSchema,
        granularity: granularitySchema.optional(),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Max values per dimension, ranked by metric value. Needs granularity omitted or 'None'."),
        skipValidation: z.boolean().optional().describe("Bypass local dimension validation."),
      },
    },
    handler(async (args) =>
      queryDimensionValues({
        universeId: resolveUniverseId(args.universeId),
        metric: args.metric,
        dimensions: args.dimensions,
        startTime: args.startTime,
        endTime: args.endTime,
        lastDays: args.lastDays,
        filter: toFilters(args.filter),
        granularity: args.granularity,
        limit: args.limit,
        skipValidation: args.skipValidation,
      }),
    ),
  );

  server.registerTool(
    "get_analytics_operation",
    {
      description:
        "Fetch the result of a long-running analytics operation by its path. Queries normally " +
        "poll themselves to completion; this is the escape hatch for one that timed out, using " +
        "the path reported in the timeout message.",
      inputSchema: {
        operationPath: z
          .string()
          .describe("Operation path from a prior response, e.g. 'v1/universes/123/operations/metrics/abc'."),
      },
    },
    handler(async ({ operationPath }) => getOperation(operationPath)),
  );
}

// ---------------------------------------------------------------------------
// Analysis tools
// ---------------------------------------------------------------------------

function registerAnalysisTools(server: McpServer): void {
  server.registerTool(
    "get_experience_overview",
    {
      description:
        "One-call health check for an experience. Pulls the headline KPIs — DAU, MAU, " +
        "stickiness, visits, peak CCU, session length, playtime, D1/D7/D30 retention, revenue, " +
        "ARPU, ARPPU, paying users and conversion — for a period, compares each against the " +
        "immediately preceding period of equal length, and flags the ones that moved sharply.\n\n" +
        "Start here when asked how a game is doing, then drill in with " +
        "breakdown_metric_by_segments or get_metric_report.\n\n" +
        "Each KPI reports how it was aggregated: `api-period-total` values come from a " +
        "whole-period query, so user counts are distinct users rather than summed daily figures. " +
        "This issues roughly two queries per metric against a 30-per-minute budget, so a full " +
        "comparison run takes about a minute.",
      inputSchema: {
        universeId: universeIdSchema,
        ...rangeSchema,
        metrics: z
          .array(z.string())
          .optional()
          .describe(`Override the KPI set. Defaults to: ${OVERVIEW_METRICS.join(", ")}.`),
        compareToPreviousPeriod: z
          .boolean()
          .optional()
          .describe("Compare against the preceding equal-length window. Default true. Doubles query count."),
        includeDailySeries: z
          .boolean()
          .optional()
          .describe("Also return the daily time series per KPI. Adds one query per metric."),
      },
    },
    handler(async (args) =>
      experienceOverview({
        universeId: resolveUniverseId(args.universeId),
        startTime: args.startTime,
        endTime: args.endTime,
        lastDays: args.lastDays,
        metrics: args.metrics,
        compareToPreviousPeriod: args.compareToPreviousPeriod,
        includeDailySeries: args.includeDailySeries,
      }),
    ),
  );

  const packNames = Object.keys(METRIC_PACKS) as MetricPack[];

  server.registerTool(
    "get_metric_report",
    {
      description:
        "Query a themed group of related metrics in one call. Packs:\n" +
        packNames.map((p) => `  • ${p}: ${METRIC_PACKS[p].join(", ")}`).join("\n") +
        "\n\nUse this when a question is about an area rather than a single number — 'how is " +
        "monetization doing', 'is performance regressing', 'where is acquisition leaking'. " +
        "Optionally break every metric down by a dimension and compare against the preceding " +
        "period. Metrics the experience has no data for come back with an error field rather " +
        "than failing the report.\n\n" +
        "Note the performance pack only retains 28 days of history.",
      inputSchema: {
        universeId: universeIdSchema,
        pack: z.enum(packNames as [MetricPack, ...MetricPack[]]).describe("Which themed group to query."),
        ...rangeSchema,
        granularity: granularitySchema.optional(),
        breakdown: z
          .array(z.string())
          .optional()
          .describe("Dimensions to split by. Silently skipped for metrics that do not support them."),
        filter: filterSchema,
        compareToPreviousPeriod: z
          .boolean()
          .optional()
          .describe("Add per-metric KPI deltas vs the preceding window. Doubles query count."),
        includeDataPoints: z.boolean().optional().describe("Include raw per-bucket values. Default false."),
      },
    },
    handler(async (args) =>
      packReport({
        universeId: resolveUniverseId(args.universeId),
        pack: args.pack,
        startTime: args.startTime,
        endTime: args.endTime,
        lastDays: args.lastDays,
        granularity: args.granularity,
        breakdown: args.breakdown,
        filter: toFilters(args.filter),
        compareToPreviousPeriod: args.compareToPreviousPeriod,
        includeDataPoints: args.includeDataPoints,
      }),
    ),
  );

  server.registerTool(
    "breakdown_metric_by_segments",
    {
      description:
        "Slice one metric by every dimension it supports — platform, country, age group, new " +
        "vs returning, payer status, device, locale, place version, and so on — in a single " +
        "call, ranked within each dimension.\n\n" +
        "This is the fastest way to answer 'who is this bad for?'. A crash rate or retention " +
        "figure that looks acceptable overall is often far worse on one platform or in one " +
        "country, and this surfaces that without guessing which dimension to try. For rate-like " +
        "metrics it flags segments running at least 1.5x or at most 0.67x the overall value.\n\n" +
        "Costs one query per dimension, so restrict `dimensions` if you only care about a few.",
      inputSchema: {
        universeId: universeIdSchema,
        metric: z.string().describe("Exact, case-sensitive metric name."),
        ...rangeSchema,
        dimensions: z
          .array(z.string())
          .optional()
          .describe("Dimensions to slice by. Defaults to every dimension the metric supports."),
        filter: filterSchema,
        limitPerDimension: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Cap segments per dimension, ranked by value. Useful for Country and ProductKey."),
      },
    },
    handler(async (args) =>
      segmentBreakdown({
        universeId: resolveUniverseId(args.universeId),
        metric: args.metric,
        startTime: args.startTime,
        endTime: args.endTime,
        lastDays: args.lastDays,
        dimensions: args.dimensions,
        filter: toFilters(args.filter),
        limitPerDimension: args.limitPerDimension,
      }),
    ),
  );

  server.registerTool(
    "compare_periods",
    {
      description:
        "Compare metrics between two time ranges, with absolute and percent change per series. " +
        "Use it to measure the effect of an update, an event, or a marketing push: set " +
        "`current` to the window after the change and leave `baseline` empty to compare against " +
        "the equal-length window immediately before it, or set `baseline` explicitly to compare " +
        "against, say, the same week last year.\n\n" +
        "With a `breakdown`, series are matched by label so you can see which platform or " +
        "country actually moved.",
      inputSchema: {
        universeId: universeIdSchema,
        metrics: z.array(z.string()).min(1).describe("Exact, case-sensitive metric names."),
        currentStartTime: z.string().optional().describe("Start of the period of interest."),
        currentEndTime: z.string().optional().describe("End of the period of interest."),
        currentLastDays: z.number().positive().optional().describe("Or: the last N complete days."),
        baselineStartTime: z
          .string()
          .optional()
          .describe("Start of the comparison period. Omit to use the window immediately before current."),
        baselineEndTime: z.string().optional().describe("End of the comparison period."),
        baselineLastDays: z.number().positive().optional().describe("Or: N days for the baseline window."),
        breakdown: z.array(z.string()).optional().describe("Dimensions to split both periods by."),
        filter: filterSchema,
      },
    },
    handler(async (args) => {
      const hasBaseline =
        args.baselineStartTime !== undefined ||
        args.baselineEndTime !== undefined ||
        args.baselineLastDays !== undefined;

      return comparePeriods({
        universeId: resolveUniverseId(args.universeId),
        metrics: args.metrics,
        current: {
          startTime: args.currentStartTime,
          endTime: args.currentEndTime,
          lastDays: args.currentLastDays,
        },
        ...(hasBaseline
          ? {
              baseline: {
                startTime: args.baselineStartTime,
                endTime: args.baselineEndTime,
                lastDays: args.baselineLastDays,
              },
            }
          : {}),
        breakdown: args.breakdown,
        filter: toFilters(args.filter),
      });
    }),
  );

  server.registerTool(
    "analyze_funnel",
    {
      description:
        "Resolve an experience's funnels end to end: discover which funnels exist, discover " +
        "their step IDs, then pull users, overall completion, step-to-step completion, and " +
        "churn for every step — ordered, with the biggest drop-off called out.\n\n" +
        "Funnel step IDs are defined by your own AnalyticsService:LogFunnelStepEvent calls " +
        "rather than by Roblox, so they must be discovered before they can be queried; this " +
        "handles that two-stage lookup for you. Omit funnelName to report on every funnel found.\n\n" +
        "Steps only appear for days a player actually reached them, so use a generous range " +
        "(90 days is a safe default) or late steps will look absent rather than unreached.",
      inputSchema: {
        universeId: universeIdSchema,
        funnelName: z.string().optional().describe("Restrict to one funnel. Omit to cover all of them."),
        ...rangeSchema,
        breakdown: z
          .array(z.string())
          .optional()
          .describe("Extra dimensions to split each step by, e.g. ['Platform']."),
      },
    },
    handler(async (args) =>
      funnelReport({
        universeId: resolveUniverseId(args.universeId),
        funnelName: args.funnelName,
        startTime: args.startTime,
        endTime: args.endTime,
        lastDays: args.lastDays,
        breakdown: args.breakdown,
      }),
    ),
  );
}

// ---------------------------------------------------------------------------
// Context and discovery tools
// ---------------------------------------------------------------------------

function registerContextTools(server: McpServer): void {
  server.registerTool(
    "get_universe_info",
    {
      description:
        "Metadata and public storefront stats for an experience: name, description, creator, " +
        "creation and last-update dates, root place, live player count, lifetime visits, " +
        "favourites, and the like/dislike ratio.\n\n" +
        "The like ratio, favourite count, and lifetime visits are not available through the " +
        "Analytics Query API at all, so this complements the metric tools — a retention problem " +
        "alongside a falling like ratio reads very differently from one without.\n\n" +
        "Public stats need no API key and work for experiences you do not own, which makes this " +
        "usable for competitor comparison. The Open Cloud metadata portion needs a key with " +
        "universe read access and is reported as an error if the key is analytics-only.",
      inputSchema: {
        universeId: universeIdSchema,
        includeOpenCloudMetadata: z
          .boolean()
          .optional()
          .describe("Also fetch Open Cloud universe metadata. Default true."),
      },
    },
    handler(async (args) => {
      const universeId = resolveUniverseId(args.universeId);
      const [publicStats] = await getPublicStats([universeId]);

      let openCloud: unknown;
      if (args.includeOpenCloudMetadata !== false) {
        try {
          openCloud = await getUniverse(universeId);
        } catch (err) {
          openCloud = {
            error: err instanceof Error ? err.message : String(err),
            hint:
              "Open Cloud universe metadata needs the universe read scope. Analytics queries " +
              "work without it — this field is optional context.",
          };
        }
      }

      return {
        universeId,
        publicStats: publicStats ?? {
          error: "No public data returned. Check the universe ID, or the experience may be private.",
        },
        ...(openCloud ? { openCloud } : {}),
      };
    }),
  );

  server.registerTool(
    "get_public_game_stats",
    {
      description:
        "Public storefront stats for up to 50 universes at once: live player count, lifetime " +
        "visits, favourites, like/dislike ratio, genre, server size, and last-update date. " +
        "No API key needed, so this works for any public experience.\n\n" +
        "Use it to benchmark against competitors, or to size up several of your own " +
        "experiences before deciding which to analyse in depth.",
      inputSchema: {
        universeIds: z.array(z.string()).min(1).max(50).describe("Universe IDs to look up."),
      },
    },
    handler(async ({ universeIds }) => ({
      count: universeIds.length,
      games: await getPublicStats(universeIds),
    })),
  );

  server.registerTool(
    "whoami",
    {
      description:
        "Identify the owner of the configured API key, and report exactly what it can read.\n\n" +
        "Open Cloud keys are otherwise anonymous — no analytics endpoint reveals the caller — so " +
        "call this first whenever you need to know whose experiences these are, or when a query " +
        "fails and you cannot tell whether the cause is a missing scope, a disabled key, or the " +
        "wrong universe.\n\n" +
        "Returns the key's name, the Roblox account that created it (with username), whether it " +
        "is enabled and unexpired, its scopes, and which universes it covers — where `*` means " +
        "every experience the owner can access. Optionally also lists the owner's groups, which " +
        "is usually where a studio's real titles live.",
      inputSchema: {
        includeGroups: z
          .boolean()
          .optional()
          .describe("Also list the key owner's group memberships and roles. Default true."),
      },
    },
    handler(async ({ includeGroups = true }) => {
      const key = await introspectKey();
      const access = analyticsAccess(key);

      let profile;
      try {
        profile = await getUserProfile(key.authorizedUserId);
      } catch (err) {
        profile = { error: err instanceof Error ? err.message : String(err) };
      }

      let groups;
      if (includeGroups) {
        try {
          // Highest rank first: the owner's own studio groups outrank fan groups.
          groups = (await listUserGroups(key.authorizedUserId)).sort(
            (a, b) => b.rank - a.rank,
          );
        } catch (err) {
          groups = { error: err instanceof Error ? err.message : String(err) };
        }
      }

      return {
        key: {
          name: key.keyName,
          enabled: key.enabled,
          expired: key.expired,
          ...(key.expirationTimeUtc ? { expiresAt: key.expirationTimeUtc } : {}),
          scopes: key.scopes,
        },
        owner: profile,
        analyticsAccess: {
          hasAnalyticsRead: access.hasAnalyticsRead,
          coversAllUniverses: access.allUniverses,
          universeIds: access.universeIds,
          ...(access.problems.length ? { problems: access.problems } : {}),
        },
        ...(groups ? { groups } : {}),
        hint:
          "Use find_universes (with no arguments, or with search) to turn this identity into " +
          "the universe IDs the analytics tools need.",
      };
    }),
  );

  server.registerTool(
    "find_universes",
    {
      description:
        "Find universe IDs for experiences, by name or by creator.\n\n" +
        "With no arguments it identifies the API key's owner automatically and returns every " +
        "experience on their account plus every experience in all of their groups — which is " +
        "where studio titles usually live, so a personal-account-only search will often miss the " +
        "game you want. Add `search` to filter by name; results are ranked by lifetime visits, " +
        "so the real title outranks similarly-named test places.\n\n" +
        "Pass username, userId, or groupId to target someone else instead.\n\n" +
        "Scanning many groups takes several requests. Any source that could not be read is " +
        "reported in `errors` rather than silently omitted — an empty result with errors present " +
        "means the scan was throttled, not that the creator has no games.",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe("Case-insensitive substring match on the experience name, e.g. 'party'."),
        username: z.string().optional().describe("Target a specific Roblox username."),
        userId: z.string().optional().describe("Target a specific numeric user ID."),
        groupId: z.string().optional().describe("Target a single group's experiences only."),
        includeGroupGames: z
          .boolean()
          .optional()
          .describe(
            "Scan the user's groups as well as their own account. Default true. Turn off for a " +
              "faster, personal-account-only lookup.",
          ),
        limit: z.number().int().positive().max(200).optional().describe("Max experiences returned. Default 200."),
        refresh: z
          .boolean()
          .optional()
          .describe(
            "Re-fetch instead of using the cached game lists. Results are cached for 6 hours; " +
              "use this after publishing a new experience.",
          ),
      },
    },
    handler(async ({ search, username, userId, groupId, includeGroupGames = true, limit = 200, refresh }) => {
      if (refresh) clearCache();
      // A single group is a direct lookup; no identity resolution needed.
      if (groupId) {
        const universes = await listGroupUniverses(groupId, 50);
        const needle = search?.trim().toLowerCase();
        return {
          source: { groupId },
          experiences: (needle
            ? universes.filter((u) => u.name.toLowerCase().includes(needle))
            : universes
          ).sort((a, b) => (b.visits ?? 0) - (a.visits ?? 0)),
        };
      }

      let resolvedUserId = userId;
      let identity: Record<string, unknown> = {};

      if (!resolvedUserId && username) {
        const user = await resolveUsername(username);
        if (!user) throw new Error(`No Roblox user found with username "${username}".`);
        resolvedUserId = String(user.id);
        identity = { resolvedFrom: "username", user };
      }

      if (!resolvedUserId) {
        // Nothing specified: fall back to whoever owns the API key.
        const key = await introspectKey();
        resolvedUserId = String(key.authorizedUserId);
        identity = { resolvedFrom: "apiKey", keyName: key.keyName, userId: resolvedUserId };
        try {
          identity.user = await getUserProfile(key.authorizedUserId);
        } catch {
          // Profile lookup is decoration; the ID is what actually matters.
        }
      }

      let groups: { groupId: number; name: string; role: string }[] = [];
      const groupErrors: { source: string; error: string }[] = [];
      if (includeGroupGames) {
        try {
          groups = await listUserGroups(resolvedUserId);
        } catch (err) {
          groupErrors.push({
            source: `groups:${resolvedUserId}`,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const result = await discoverExperiences({
        userId: resolvedUserId,
        groups,
        search,
        maxResults: limit,
      });

      return {
        identity,
        ...result,
        errors: [...groupErrors, ...result.errors],
        ...(result.experiences.length === 0
          ? {
              hint:
                "Nothing matched. Try a shorter search term, or check `errors` — a throttled " +
                "group scan looks the same as a creator with no games.",
            }
          : {}),
      };
    }),
  );

  server.registerTool(
    "get_place_info",
    {
      description:
        "Open Cloud metadata for one place within a universe: name, description, server size, " +
        "and current server fill behaviour. Useful when performance metrics broken down by " +
        "Place point at a specific place ID you need to identify.",
      inputSchema: {
        universeId: universeIdSchema,
        placeId: z.string().describe("The place ID."),
      },
    },
    handler(async ({ universeId, placeId }) =>
      getPlace(resolveUniverseId(universeId), placeId),
    ),
  );
}

// ---------------------------------------------------------------------------
// Server configuration tools
// ---------------------------------------------------------------------------

function registerConfigTools(server: McpServer): void {
  server.registerTool(
    "get_server_status",
    {
      description:
        "Check how this MCP server is configured: whether an API key is available and where it " +
        "came from, the default universe, saved aliases, and the query budget. Call this first " +
        "if an analytics tool returns an authentication error — it distinguishes a missing key " +
        "from a key that lacks the analytics scope.",
      inputSchema: {},
    },
    handler(async () => {
      const key = resolveApiKey();
      return {
        version: VERSION,
        apiKey: key
          ? {
              configured: true,
              source: key.source === "env" ? "ROBLOX_API_KEY environment variable" : configPath(),
              requiredScope:
                "universe.analytics:read (under the universe-analytics system), with each " +
                "experience added to the key's Access Permissions",
            }
          : {
              configured: false,
              howToFix:
                "Run `roblox-analytics-mcp setup`, or set ROBLOX_API_KEY. Create a key at " +
                "https://create.roblox.com/dashboard/credentials.",
            },
        defaultUniverseId: defaultUniverseId() ?? null,
        universeAliases: universeAliases(),
        catalog: {
          metrics: METRICS.length,
          categories: METRIC_CATEGORIES.length,
          dimensions: ALL_DIMENSIONS.length,
        },
        discoveryCache: { ...cacheStats(), path: cachePath(), ttl: "6 hours" },
        rateLimits: {
          queries: "30 POST queries per minute per API-key owner (this server paces to 26)",
          polling: "3000 GET polls per minute per API-key owner",
        },
        dataRetention: {
          standardMetrics: "up to 1468 days (4 years)",
          performanceMetrics: "28 days",
        },
      };
    }),
  );

  server.registerTool(
    "set_default_universe",
    {
      description:
        "Store a default universe ID so later tool calls can omit universeId, and optionally " +
        "save a short alias for it. Writes to this server's local config file; it does not " +
        "change anything on Roblox.",
      inputSchema: {
        universeId: z.string().regex(/^\d+$/).describe("Numeric universe ID to use as the default."),
        alias: z
          .string()
          .optional()
          .describe("Optional short name for this universe, usable anywhere universeId is accepted."),
      },
    },
    handler(async ({ universeId, alias }) => {
      const path = saveDefaultUniverseId(universeId);
      if (alias) saveUniverseAlias(alias, universeId);
      return {
        defaultUniverseId: universeId,
        ...(alias ? { alias } : {}),
        configFile: path,
      };
    }),
  );
}

export async function runServer(): Promise<void> {
  const server = new McpServer({ name: "roblox-analytics", version: VERSION });

  registerCatalogTools(server);
  registerQueryTools(server);
  registerAnalysisTools(server);
  registerContextTools(server);
  registerConfigTools(server);

  // stdio transport: stdout is the protocol channel — never write logs there.
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
