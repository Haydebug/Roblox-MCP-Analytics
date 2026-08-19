// Guards the hand-written metric lists in reports.ts against typos and against
// the catalog changing under them when it is regenerated from the docs.
const { METRICS_BY_NAME } = await import("../dist/catalog.js");
const { METRIC_PACKS, OVERVIEW_METRICS, experienceOverview } = await import(
  "../dist/reports.js"
);

let f = 0;
const check = (label, names) => {
  const missing = names.filter((n) => !METRICS_BY_NAME.has(n));
  const ok = missing.length === 0;
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${label} (${names.length} metrics)` +
      (ok ? "" : ` — unknown: ${missing.join(", ")}`),
  );
  if (!ok) f++;
};

check("OVERVIEW_METRICS", [...OVERVIEW_METRICS]);
for (const [pack, names] of Object.entries(METRIC_PACKS)) check(`pack:${pack}`, [...names]);

// Every pack metric must support at least one granularity we can actually ask for.
for (const [pack, names] of Object.entries(METRIC_PACKS)) {
  const bad = names.filter((n) => (METRICS_BY_NAME.get(n)?.granularities.length ?? 0) === 0);
  if (bad.length) {
    console.log(`FAIL  pack:${pack} has metrics with no granularities: ${bad.join(", ")}`);
    f++;
  }
}
console.log(f ? `\n${f} catalog FAILURES` : "\nAll pack metric names resolve against the catalog.");

// --- finding polarity: a rise must read as good or bad per metric ---
process.env.ROBLOX_API_KEY = "test-key";
process.env.ROBLOX_ANALYTICS_QUERIES_PER_MINUTE = "100000";

// Every metric doubles between baseline and current. The baseline window is
// whichever startTime is earlier, so this works for any range the test picks.
const firstSeen = new Map();
globalThis.fetch = async (url, init) => {
  const body = JSON.parse(init.body);
  const prev = firstSeen.get(body.metric);
  if (prev === undefined) firstSeen.set(body.metric, body.startTime);
  const isBaseline = prev !== undefined && body.startTime < prev;
  return new Response(
    JSON.stringify({
      done: true,
      response: {
        values: [
          {
            breakdowns: [],
            dataPoints: [{ time: body.startTime, value: isBaseline ? 100 : 200 }],
          },
        ],
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
};

// A 7-day window keeps performance metrics inside their 28-day retention.
const polarity = async (metric) => {
  const ov = await experienceOverview({ universeId: "1", metrics: [metric], lastDays: 7 });
  const kpi = ov.kpis[0];
  if (kpi.error) return "ERROR: " + kpi.error.slice(0, 60);
  return ov.findings[0]?.severity;
};

const cases = [
  ["DailyActiveUsers", "info"], // more players, up = good
  ["AverageSessionLengthMinutes", "info"], // longer sessions, up = good
  ["ClientFpsP50", "info"], // higher frame rate, up = good
  ["DailyRevenue", "info"], // more revenue, up = good
  ["ClientCrashRate15m", "high"], // more crashes, up = bad
  ["TotalAbuseReports", "high"], // more reports, up = bad
  ["ClientMemoryUsageP90", "high"], // more memory, up = bad
  ["OomUnexpectedExits", "high"], // more OOM kills, up = bad
];

let g = 0;
for (const [metric, want] of cases) {
  const got = await polarity(metric);
  const ok = got === want;
  console.log(
    `${ok ? "PASS" : "FAIL"}  polarity ${metric} doubling -> ${got}` +
      (ok ? "" : ` (want ${want})`),
  );
  if (!ok) g++;
}

console.log(g ? `\n${g} polarity FAILURES` : "\nFinding polarity correct in both directions.");
process.exitCode = f + g ? 1 : 0;
