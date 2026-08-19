import { parseTime, resolveRange, precedingRange, expectedBuckets, utcMidnight } from "../dist/time.js";
const now = new Date("2026-08-19T14:37:00Z");
const ck = (label, actual, expected) => {
  const pass = actual === expected;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}: ${actual}${pass ? "" : `  (expected ${expected})`}`);
  if (!pass) process.exitCode = 1;
};

ck("now", parseTime("now", now).toISOString(), "2026-08-19T14:37:00.000Z");
ck("today", parseTime("today", now).toISOString(), "2026-08-19T00:00:00.000Z");
ck("yesterday", parseTime("yesterday", now).toISOString(), "2026-08-18T00:00:00.000Z");
ck("-30d", parseTime("-30d", now).toISOString(), "2026-07-20T00:00:00.000Z");
ck("30d ago", parseTime("30d ago", now).toISOString(), "2026-07-20T00:00:00.000Z");
ck("-2w", parseTime("-2w", now).toISOString(), "2026-08-05T00:00:00.000Z");
ck("-6mo", parseTime("-6mo", now).toISOString(), "2026-02-19T00:00:00.000Z");
ck("-1y", parseTime("-1y", now).toISOString(), "2025-08-19T00:00:00.000Z");
ck("-48h", parseTime("-48h", now).toISOString(), "2026-08-17T14:37:00.000Z");
ck("iso", parseTime("2026-01-01T00:00:00Z", now).toISOString(), "2026-01-01T00:00:00.000Z");
ck("bare date", parseTime("2026-01-01", now).toISOString(), "2026-01-01T00:00:00.000Z");
ck("naive dt treated as UTC", parseTime("2026-01-01T05:00:00", now).toISOString(), "2026-01-01T05:00:00.000Z");

const r = resolveRange({ lastDays: 7 }, now);
ck("lastDays end", r.endTime, "2026-08-19T00:00:00.000Z");
ck("lastDays start", r.startTime, "2026-08-12T00:00:00.000Z");
const p = precedingRange(r);
ck("preceding start", p.startTime, "2026-08-05T00:00:00.000Z");
ck("preceding end", p.endTime, "2026-08-12T00:00:00.000Z");

const d = resolveRange({}, now);
ck("default span days", (d.end - d.start) / 86400000, 28);

ck("expected daily buckets", expectedBuckets(r, "OneDay").length, 7);
ck("first bucket", expectedBuckets(r, "OneDay")[0], "2026-08-12T00:00:00.000Z");
ck("last bucket", expectedBuckets(r, "OneDay")[6], "2026-08-18T00:00:00.000Z");
ck("hourly buckets", expectedBuckets(r, "OneHour").length, 168);
ck("weekly buckets = null (server-aligned)", expectedBuckets(r, "OneWeek"), null);
ck("None buckets = null", expectedBuckets(r, "None"), null);

const err = (label, fn) => {
  try { fn(); console.log(`FAIL  ${label}: no error thrown`); process.exitCode = 1; }
  catch (e) { console.log(`PASS  ${label}: ${e.message.slice(0, 70)}`); }
};
err("garbage time", () => parseTime("banana"));
err("lastDays+startTime", () => resolveRange({ lastDays: 7, startTime: "-30d" }, now));
err("inverted range", () => resolveRange({ startTime: "2026-08-01", endTime: "2026-07-01" }, now));
