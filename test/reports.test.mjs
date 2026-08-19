process.env.ROBLOX_API_KEY = "test-key";
process.env.ROBLOX_ANALYTICS_QUERIES_PER_MINUTE = "100000"; // don't pace the mock
const D = "../dist";

const seen = [];
const json = (b) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });

// Canned figures per metric so we can assert the aggregation path taken.
const VALUES = {
  DailyActiveUsers: 1000, MonthlyActiveUsers: 9000, DauMauStickiness: 0.11,
  ForwardD1Retention: 0.30, DailyRevenue: 5000, PayingUsers: 40,
};
const BASELINE = { DailyActiveUsers: 2000, ForwardD1Retention: 0.25, DailyRevenue: 5100 };

globalThis.fetch = async (url, init) => {
  const u = String(url), body = init?.body ? JSON.parse(init.body) : null;
  seen.push({ u, body });

  if (u.endsWith("/dimension-values")) {
    // Funnel discovery
    return json({ done: true, response: { values: [
      { dimension: body.dimensions[0], values: [{ value: "Levels" }, { value: "Onboarding" }] } ] } });
  }

  const isBaseline = body.startTime < "2026-06-01";
  const base = (isBaseline ? BASELINE[body.metric] : undefined) ?? VALUES[body.metric] ?? 100;

  // Metrics the experience doesn't use fail, as the real API does.
  if (body.metric.startsWith("AdsPublisher")) {
    return json({ done: true, error: { code: 2001, message: "no data for metric" } });
  }

  if (body.breakdown?.length) {
    const dim = body.breakdown[0];
    const values = dim === "FunnelStep" ? ["1","2","3"]
                 : dim === "Platform" ? ["Computer","Phone","Console"]
                 : ["A","B"];
    return json({ done: true, response: { values: values.map((v, i) => ({
      breakdowns: [{ dimension: dim, value: v }],
      dataPoints: [{ time: body.startTime, value: base * (i === 1 ? 0.25 : 1) }],
    })) } });
  }
  return json({ done: true, response: { values: [
    { breakdowns: [], dataPoints: [{ time: body.startTime, value: base }] } ] } });
};

const { experienceOverview, segmentBreakdown, funnelReport, comparePeriods, packReport } =
  await import(`${D}/reports.js`);

let f = 0;
const ck = (label, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? `: ${detail}` : ""}`);
  if (!cond) f++;
};

console.log("--- experienceOverview ---");
const ov = await experienceOverview({ universeId: "1", startTime: "2026-07-01", endTime: "2026-08-01" });
const dau = ov.kpis.find(k => k.metric === "DailyActiveUsers");
ck("kpi count", ov.kpis.length === 17, String(ov.kpis.length));
ck("DAU value", dau.value === 1000, String(dau.value));
ck("DAU baseline", dau.previousValue === 2000, String(dau.previousValue));
ck("DAU changePct -50", dau.changePct === -50, String(dau.changePct));
ck("DAU uses api-period-total", dau.aggregation === "api-period-total", dau.aggregation);
const d1 = ov.kpis.find(k => k.metric === "ForwardD1Retention");
ck("D1 has no None granularity -> mean-of-buckets", d1.aggregation === "mean-of-buckets", d1.aggregation);
ck("D1 changePct +20", d1.changePct === 20, String(d1.changePct));
const highFindings = ov.findings.filter(x => x.severity === "high");
ck("DAU drop flagged high", highFindings.some(x => x.metric === "DailyActiveUsers"), highFindings[0]?.message);
ck("D1 rise flagged info not high", ov.findings.find(x=>x.metric==="ForwardD1Retention")?.severity === "info");
ck("period described", /2026-07-01.*2026-08-01.*31d/.test(ov.period), ov.period);

console.log("\n--- segmentBreakdown (rate metric) ---");
const sb = await segmentBreakdown({ universeId: "1", metric: "ForwardD1Retention",
  dimensions: ["Platform"], startTime: "2026-07-01", endTime: "2026-08-01" });
ck("overall value", sb.overall === 0.3, String(sb.overall));
const phone = sb.dimensions[0].segments.find(s => s.value === "Phone");
ck("Phone is 0.25x overall", phone.vsOverall === 0.25, String(phone.vsOverall));
ck("no shareOfTotal on rate metric", phone.shareOfTotalPct === undefined);
ck("underperforming segment flagged high", sb.findings.some(x => /Phone/.test(x.message) && x.severity === "high"),
   sb.findings.find(x=>/Phone/.test(x.message))?.message);
ck("segments sorted desc", sb.dimensions[0].segments[0].metricValue >= sb.dimensions[0].segments[2].metricValue);

console.log("\n--- segmentBreakdown (count metric) ---");
const sb2 = await segmentBreakdown({ universeId: "1", metric: "DailyActiveUsers",
  dimensions: ["Platform"], startTime: "2026-07-01", endTime: "2026-08-01" });
const shares = sb2.dimensions[0].segments.map(s => s.shareOfTotalPct);
ck("shareOfTotal present on count metric", shares.every(s => typeof s === "number"), JSON.stringify(shares));
ck("shares sum to 100", Math.abs(shares.reduce((a,b)=>a+b,0) - 100) < 0.05, String(shares.reduce((a,b)=>a+b,0)));
ck("count metric not flagged vs overall", sb2.findings.length === 0, `${sb2.findings.length} findings`);

console.log("\n--- funnelReport ---");
const fr = await funnelReport({ universeId: "1", lastDays: 90 });
ck("both funnels resolved", fr.funnels.length === 2, fr.funnels.map(x=>x.funnelName).join(","));
ck("steps ordered numerically", JSON.stringify(fr.funnels[0].steps.map(s=>s.step)) === '["1","2","3"]',
   fr.funnels[0].steps.map(s=>s.step).join(","));
ck("step carries users + rates", fr.funnels[0].steps[0].users !== null && fr.funnels[0].steps[0].churnPct !== null);
ck("biggest drop-off identified", fr.funnels[0].biggestDropOff !== null,
   JSON.stringify(fr.funnels[0].biggestDropOff));

console.log("\n--- comparePeriods ---");
const cp = await comparePeriods({ universeId: "1", metrics: ["DailyActiveUsers"],
  current: { startTime: "2026-07-01", endTime: "2026-08-01" } });
ck("baseline auto-derived", /2026-05-31|2026-06-01/.test(cp.baselinePeriod), cp.baselinePeriod);
ck("change computed", cp.metrics[0].series[0].changePct === -50, String(cp.metrics[0].series[0].changePct));
ck("absolute change", cp.metrics[0].series[0].absoluteChange === -1000, String(cp.metrics[0].series[0].absoluteChange));

console.log("\n--- packReport resilience ---");
const pr = await packReport({ universeId: "1", pack: "ads", lastDays: 28 });
const entries = Object.values(pr.series);
ck("failing metrics reported, not thrown", entries.every(e => e.error), `${entries.length} entries all errored`);
ck("error mentions API code", /2001/.test(entries[0].error), entries[0].error.slice(0, 60));

const pr2 = await packReport({ universeId: "1", pack: "monetization", lastDays: 28, breakdown: ["ProductKey"] });
ck("unsupported breakdown dropped per-metric", !pr2.series.DailyRevenue.error, pr2.series.DailyRevenue.error ?? "ok");
ck("supported breakdown applied", pr2.series.ItemMonetizationRevenue.breakdown[0] === "ProductKey",
   JSON.stringify(pr2.series.ItemMonetizationRevenue.breakdown));

console.log(f ? `\n${f} FAILURES` : `\nAll report tests passed (${seen.length} mocked requests).`);
process.exitCode = f ? 1 : 0;
