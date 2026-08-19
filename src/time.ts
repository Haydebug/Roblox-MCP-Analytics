import type { Granularity } from "./catalog.js";

const MS = {
  minute: 60_000,
  halfHour: 30 * 60_000,
  hour: 3_600_000,
  day: 86_400_000,
} as const;

/** Milliseconds per bucket, for the granularities with a fixed-width bucket. */
const FIXED_BUCKET_MS: Partial<Record<Granularity, number>> = {
  OneMinute: MS.minute,
  HalfHour: MS.halfHour,
  OneHour: MS.hour,
  OneDay: MS.day,
};

const RELATIVE = /^-?(\d+(?:\.\d+)?)\s*(m|h|d|w|mo|y)(?:\s+ago)?$/i;

/** Midnight UTC on the day containing `at`. */
export function utcMidnight(at: Date): Date {
  return new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()),
  );
}

/**
 * Parse a time expression into a Date.
 *
 * Accepts an RFC 3339 timestamp (`2026-01-01T00:00:00Z`), a plain date
 * (`2026-01-01`), or a relative shorthand resolved against `now`:
 * `now`, `today` (UTC midnight), `yesterday`, and offsets like `-30d`,
 * `90d ago`, `-12w`, `-6mo`, `-2y`, `-48h`.
 */
export function parseTime(expr: string, now: Date = new Date()): Date {
  const value = expr.trim();
  if (!value) throw new Error("Empty time expression.");

  const lower = value.toLowerCase();
  if (lower === "now") return now;
  if (lower === "today") return utcMidnight(now);
  if (lower === "yesterday") {
    return new Date(utcMidnight(now).getTime() - MS.day);
  }

  const relative = lower.match(RELATIVE);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2];
    // A bare "30d" reads as "30 days ago" — every use here looks backwards.
    switch (unit) {
      case "m":
        return new Date(now.getTime() - amount * MS.minute);
      case "h":
        return new Date(now.getTime() - amount * MS.hour);
      case "d":
        return new Date(utcMidnight(now).getTime() - amount * MS.day);
      case "w":
        return new Date(utcMidnight(now).getTime() - amount * 7 * MS.day);
      case "mo": {
        const base = utcMidnight(now);
        return new Date(
          Date.UTC(
            base.getUTCFullYear(),
            base.getUTCMonth() - amount,
            base.getUTCDate(),
          ),
        );
      }
      case "y": {
        const base = utcMidnight(now);
        return new Date(
          Date.UTC(
            base.getUTCFullYear() - amount,
            base.getUTCMonth(),
            base.getUTCDate(),
          ),
        );
      }
    }
  }

  // Bare dates are read as UTC; `new Date("2026-01-01")` already does this, but
  // `new Date("2026-01-01T00:00:00")` would be read as local time.
  const normalized = /^\d{4}-\d{2}-\d{2}T[\d:.]+$/.test(value) ? `${value}Z` : value;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(
      `Cannot parse time "${expr}". Use an RFC 3339 timestamp (2026-01-01T00:00:00Z), ` +
        `a date (2026-01-01), or a relative value (now, today, yesterday, -30d, -12w, -6mo, -2y, -48h).`,
    );
  }
  return parsed;
}

export interface TimeRange {
  startTime: string;
  endTime: string;
  start: Date;
  end: Date;
}

export interface RangeInput {
  startTime?: string;
  endTime?: string;
  /** Convenience: the N complete UTC days ending at today's UTC midnight. */
  lastDays?: number;
}

/**
 * Turn loose range input into the concrete RFC 3339 pair the API wants.
 *
 * `endTime` defaults to today's UTC midnight rather than "now" on purpose: the
 * API's end bound is exclusive, so ending at midnight yields only complete
 * buckets. Ending at "now" would append a partial day that looks like a cliff.
 */
export function resolveRange(input: RangeInput, now: Date = new Date()): TimeRange {
  const { startTime, endTime, lastDays } = input;

  if (lastDays !== undefined && startTime) {
    throw new Error("Pass either lastDays or startTime, not both.");
  }

  const end = endTime ? parseTime(endTime, now) : utcMidnight(now);

  let start: Date;
  if (lastDays !== undefined) {
    if (!Number.isFinite(lastDays) || lastDays <= 0) {
      throw new Error("lastDays must be a positive number of days.");
    }
    start = new Date(end.getTime() - lastDays * MS.day);
  } else if (startTime) {
    start = parseTime(startTime, now);
  } else {
    // No range given at all: a 28-day window works for every metric, including
    // the performance ones that only retain 28 days.
    start = new Date(end.getTime() - 28 * MS.day);
  }

  if (start.getTime() >= end.getTime()) {
    throw new Error(
      `startTime (${start.toISOString()}) must be before endTime (${end.toISOString()}).`,
    );
  }

  return {
    start,
    end,
    startTime: start.toISOString(),
    endTime: end.toISOString(),
  };
}

/** The range of equal length immediately preceding `range`, for deltas. */
export function precedingRange(range: TimeRange): TimeRange {
  const span = range.end.getTime() - range.start.getTime();
  const end = new Date(range.start.getTime());
  const start = new Date(range.start.getTime() - span);
  return {
    start,
    end,
    startTime: start.toISOString(),
    endTime: end.toISOString(),
  };
}

/**
 * Every bucket start the API should return for this range, or null when the
 * bucket boundaries are not something we can derive locally.
 *
 * OneWeek and OneMonth are deliberately excluded: their alignment (which weekday
 * a week starts on) is decided server-side, and guessing would produce a
 * "missing data" report that is simply wrong.
 */
export function expectedBuckets(
  range: TimeRange,
  granularity: Granularity,
): string[] | null {
  const step = FIXED_BUCKET_MS[granularity];
  if (!step) return null;

  const first = Math.ceil(range.start.getTime() / step) * step;
  const out: string[] = [];
  for (let t = first; t < range.end.getTime(); t += step) {
    out.push(new Date(t).toISOString());
    // Guard against a pathological range (e.g. two years at OneMinute) building
    // a multi-million entry array before the API ever gets a say.
    if (out.length > 200_000) return null;
  }
  return out;
}

export function daysBetween(a: Date, b: Date): number {
  return Math.abs(b.getTime() - a.getTime()) / MS.day;
}

export function describeRange(range: TimeRange): string {
  const days = daysBetween(range.start, range.end);
  const span = days >= 1 ? `${Math.round(days)}d` : `${Math.round(days * 24)}h`;
  return `${range.startTime} → ${range.endTime} (${span})`;
}
