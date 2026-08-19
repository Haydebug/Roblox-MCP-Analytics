import { resolveApiKey } from "./config.js";

export const OPEN_CLOUD_BASE = "https://apis.roblox.com";

export class RobloxApiError extends Error {
  status: number;
  body: unknown;
  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "RobloxApiError";
    this.status = status;
    this.body = body;
  }
}

export class MissingKeyError extends Error {
  constructor() {
    super(
      "No Roblox API key configured. Run `roblox-analytics-mcp setup` to add one, " +
        "or set the ROBLOX_API_KEY environment variable. The key needs the " +
        "`universe.analytics:read` operation under the `universe-analytics` system, " +
        "with your experience added to the key's Access Permissions.",
    );
    this.name = "MissingKeyError";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Sliding-window limiter for the analytics query endpoints, which allow 30
 * POSTs per minute per API-key *owner* — not per key, so other tooling on the
 * same account shares the budget. Composite reports fire a dozen queries at
 * once, so without this a single call would trip the limit.
 *
 * Default leaves four requests of headroom; override with
 * ROBLOX_ANALYTICS_QUERIES_PER_MINUTE.
 */
class SlidingWindowLimiter {
  private readonly timestamps: number[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
  ) {}

  /** Serialize admission so concurrent callers cannot all pass the check. */
  acquire(): Promise<void> {
    const next = this.queue.then(() => this.admit());
    // Swallow rejections on the chain itself so one failure cannot poison it.
    this.queue = next.catch(() => {});
    return next;
  }

  private async admit(): Promise<void> {
    for (;;) {
      const now = Date.now();
      while (this.timestamps.length && now - this.timestamps[0] >= this.windowMs) {
        this.timestamps.shift();
      }
      if (this.timestamps.length < this.limit) {
        this.timestamps.push(now);
        return;
      }
      await sleep(this.windowMs - (now - this.timestamps[0]) + 50);
    }
  }
}

const queriesPerMinute = Number(
  process.env.ROBLOX_ANALYTICS_QUERIES_PER_MINUTE ?? 26,
);

export const analyticsQueryLimiter = new SlidingWindowLimiter(
  Number.isFinite(queriesPerMinute) && queriesPerMinute > 0 ? queriesPerMinute : 26,
  60_000,
);

export interface RequestOptions {
  method?: string;
  /** JSON request body. Sets Content-Type automatically. */
  json?: unknown;
  /** Skip the `x-api-key` header — for the public roblox.com endpoints. */
  anonymous?: boolean;
  /** Wait for a slot in the analytics query budget before sending. */
  limiter?: SlidingWindowLimiter;
  /** How many times to retry throttling and transient server errors. */
  retries?: number;
  signal?: AbortSignal;
}

const RETRYABLE = new Set([429, 500, 502, 503, 504]);

/** Parse a body as JSON when possible, falling back to raw text. */
async function readBody(res: Response): Promise<unknown> {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function retryDelayMs(res: Response, attempt: number): number {
  const header = res.headers.get("retry-after");
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  }
  // 1s, 2s, 4s, 8s — the docs recommend exponential backoff starting at 1s.
  return Math.min(1000 * 2 ** attempt, 15_000);
}

export async function request(url: string, opts: RequestOptions = {}): Promise<unknown> {
  const { method = "GET", json, anonymous = false, limiter, retries = 3, signal } = opts;

  const headers: Record<string, string> = { accept: "application/json" };
  if (!anonymous) {
    const resolved = resolveApiKey();
    if (!resolved) throw new MissingKeyError();
    headers["x-api-key"] = resolved.key;
  }
  if (json !== undefined) headers["content-type"] = "application/json";

  let lastError: RobloxApiError | undefined;

  for (let attempt = 0; attempt <= retries; attempt++) {
    if (limiter) await limiter.acquire();

    const res = await fetch(url, {
      method,
      headers,
      body: json === undefined ? undefined : JSON.stringify(json),
      signal,
    });

    const body = await readBody(res);

    if (res.ok || res.status === 202) return body;

    const detail =
      typeof body === "string" ? body : body ? JSON.stringify(body) : res.statusText;
    lastError = new RobloxApiError(
      res.status,
      `HTTP ${res.status} from ${new URL(url).pathname}: ${detail}`,
      body,
    );

    if (!RETRYABLE.has(res.status) || attempt === retries) break;
    await sleep(retryDelayMs(res, attempt));
  }

  throw lastError ?? new Error(`Request to ${url} failed.`);
}
