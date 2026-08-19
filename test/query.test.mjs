// Mocked end-to-end: exercises the 202 -> poll -> done path, summary stats,
// anomaly detection, and missing-bucket coverage without touching the network.
process.env.ROBLOX_API_KEY = "test-key-not-real";
const D = "../dist";

const calls = [];
const json = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});

let pollCount = 0;
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), method: init?.method ?? "GET",
               body: init?.body ? JSON.parse(init.body) : null });
  if (String(url).endsWith("/metrics") && init?.method === "POST") {
    // Simulate a large query: accepted, must be polled.
    return json(202, { path: "v1/universes/999/operations/metrics/op-abc", done: false });
  }
  pollCount++;
  if (pollCount < 2) return json(200, { path: "x", done: false });
  // 10 daily buckets; 2026-01-05 omitted (no activity), 2026-01-09 is a spike.
  const days = [10,12,11,13,9,14,12,11,900,13];
  const dataPoints = days.map((v, i) => ({
    time: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`, value: v,
  })).filter(p => !p.time.startsWith("2026-01-05"));
  return json(200, { path: "x", done: true, response: { values: [{ breakdowns: [], dataPoints }] } });
};

const { queryMetric } = await import(`${D}/analytics.js`);
const res = await queryMetric({
  universeId: "999", metric: "DailyActiveUsers", granularity: "OneDay",
  startTime: "2026-01-01", endTime: "2026-01-11",
});

let f = 0;
const ck = (label, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}: ${JSON.stringify(actual)}${pass ? "" : ` (want ${JSON.stringify(expected)})`}`);
  if (!pass) f++;
};

ck("polled to completion", pollCount, 2);
ck("POST body metric", calls[0].body.metric, "DailyActiveUsers");
ck("POST body range", [calls[0].body.startTime, calls[0].body.endTime],
   ["2026-01-01T00:00:00.000Z","2026-01-11T00:00:00.000Z"]);
ck("poll URL", calls[1].url, "https://apis.roblox.com/analytics-query-api/v1/universes/999/operations/metrics/op-abc");
ck("series count", res.seriesCount, 1);

const s = res.series[0];
ck("label", s.label, "total");
ck("points", s.summary.points, 9);
ck("first", s.summary.first, 10);
ck("last", s.summary.last, 13);
ck("min", s.summary.min.value, 10);
ck("max", s.summary.max, { time: "2026-01-09T00:00:00Z", value: 900 });
ck("median", s.summary.median, 12);
ck("sum", s.summary.sum, 996);
ck("changePct", s.summary.changePct, 30);
ck("aggregationHint", res.aggregationHint, "sum-meaningful");
ck("anomaly detected", s.anomalies.map(a => [a.time.slice(0,10), a.direction]), [["2026-01-09","high"]]);
ck("missing bucket count", s.missingBuckets.count, 1);
ck("missing bucket time", s.missingBuckets.times, ["2026-01-05T00:00:00.000Z"]);
ck("dataPoints returned", s.dataPoints.length, 9);
console.log("notes:", res.notes.length, "->", res.notes[0].slice(0, 60));

// Rate-like metric must be flagged average-only.
pollCount = 0; calls.length = 0;
const r2 = await queryMetric({ universeId: "999", metric: "ForwardD1Retention",
  granularity: "OneDay", startTime: "2026-01-01", endTime: "2026-01-11" }, { includeDataPoints: false });
ck("rate metric hint", r2.aggregationHint, "average-only");
ck("dataPoints suppressed", r2.series[0].dataPoints, undefined);

console.log(f ? `\n${f} FAILURES` : "\nAll query pipeline tests passed.");
process.exitCode = f ? 1 : 0;
