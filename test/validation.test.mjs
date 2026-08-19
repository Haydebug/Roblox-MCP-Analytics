const D = "../dist";
const { lookupMetric, validateQuery, operationUrl } = await import(`${D}/analytics.js`);
const { resolveRange } = await import(`${D}/time.js`);
const { METRICS_BY_NAME } = await import(`${D}/catalog.js`);

const now = new Date("2026-08-19T00:00:00Z");
let failures = 0;
const expectErr = (label, fn, mustInclude) => {
  try { fn(); console.log(`FAIL  ${label}: no error`); failures++; }
  catch (e) {
    const good = !mustInclude || e.message.includes(mustInclude);
    console.log(`${good ? "PASS" : "FAIL"}  ${label}: ${e.message.slice(0, 100)}`);
    if (!good) failures++;
  }
};
const expectOk = (label, fn) => {
  try { fn(); console.log(`PASS  ${label}`); }
  catch (e) { console.log(`FAIL  ${label}: ${e.message}`); failures++; }
};

// metric lookup + typo suggestions
expectErr("typo suggests", () => lookupMetric("DailyActiveUser"), "DailyActiveUsers");
expectErr("wrong case", () => lookupMetric("dailyactiveusers"), "case-sensitive");
expectOk("exact metric", () => lookupMetric("DailyActiveUsers"));

const dau = METRICS_BY_NAME.get("DailyActiveUsers");
const crash = METRICS_BY_NAME.get("ClientCrashRate15m");
const r28 = resolveRange({ lastDays: 28 }, now);

expectOk("valid DAU daily", () => validateQuery(dau, "OneDay", r28, [], []));
expectErr("DAU OneMinute unsupported", () => validateQuery(dau, "OneMinute", r28, [], []), "does not support granularity");
expectErr("bad breakdown dim", () => validateQuery(dau, "OneDay", r28, ["Platfrom"], []), "Platform");
expectErr("bad filter dim", () => validateQuery(dau, "OneDay", r28, [], [{dimension:"Nope",values:["x"],operation:"In"}]), "not supported");
expectErr("limit without None", () => validateQuery(dau, "OneDay", r28, ["Country"], [], 5), 'granularity is "None"');
expectErr("limit without breakdown", () => validateQuery(dau, "None", r28, [], [], 5), "together with a breakdown");
expectOk("limit with None+breakdown", () => validateQuery(dau, "None", r28, ["Country"], [], 5));

// retention window
const r60 = resolveRange({ lastDays: 60 }, now);
expectErr("perf metric beyond 28d", () => validateQuery(crash, "OneDay", r60, [], [], undefined, now), "28-day retention");
expectOk("perf metric within 28d", () => validateQuery(crash, "OneDay", r28, [], [], undefined, now));

// >2y range needs coarse granularity
const r3y = resolveRange({ startTime: "2023-01-01", endTime: "2026-08-19" }, now);
expectErr("3y at OneDay", () => validateQuery(dau, "OneDay", r3y, [], []), "longer than two years");
expectOk("3y at OneMonth", () => validateQuery(dau, "OneMonth", r3y, [], []));

// operation url normalization
const base = "https://apis.roblox.com/analytics-query-api/";
const cases = [
  ["v1/universes/1/operations/metrics/a", base + "v1/universes/1/operations/metrics/a"],
  ["/v1/universes/1/operations/metrics/a", base + "v1/universes/1/operations/metrics/a"],
  ["analytics-query-api/v1/universes/1/operations/metrics/a", base + "v1/universes/1/operations/metrics/a"],
  ["https://apis.roblox.com/analytics-query-api/v1/x", "https://apis.roblox.com/analytics-query-api/v1/x"],
];
for (const [input, want] of cases) {
  const got = operationUrl(input);
  const pass = got === want;
  console.log(`${pass ? "PASS" : "FAIL"}  operationUrl(${input.slice(0,45)}) -> ${got}`);
  if (!pass) failures++;
}

console.log(failures ? `\n${failures} FAILURES` : "\nAll validation tests passed.");
process.exitCode = failures ? 1 : 0;
