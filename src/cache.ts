import envPaths from "env-paths";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";

const paths = envPaths("roblox-analytics", { suffix: "" });
const CACHE_FILE = join(paths.cache, "discovery.json");

interface Entry<T> {
  value: T;
  storedAt: number;
}

type CacheFile = Record<string, Entry<unknown>>;

function read(): CacheFile {
  if (!existsSync(CACHE_FILE)) return {};
  try {
    const parsed = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function write(data: CacheFile): void {
  try {
    mkdirSync(paths.cache, { recursive: true });
    writeFileSync(CACHE_FILE, JSON.stringify(data));
  } catch {
    // A cache that cannot be written is a performance problem, not a failure —
    // every caller can still fall back to a live fetch.
  }
}

const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

function ttlMs(): number {
  const override = Number(process.env.ROBLOX_ANALYTICS_CACHE_TTL_MINUTES);
  return Number.isFinite(override) && override >= 0 ? override * 60_000 : DEFAULT_TTL_MS;
}

export function getCached<T>(key: string): T | undefined {
  const entry = read()[key] as Entry<T> | undefined;
  if (!entry) return undefined;
  if (Date.now() - entry.storedAt > ttlMs()) return undefined;
  return entry.value;
}

export function setCached<T>(key: string, value: T): void {
  const data = read();
  data[key] = { value, storedAt: Date.now() };
  write(data);
}

/**
 * Resolve `key` from cache, or compute and store it.
 *
 * Deliberately caches per owner rather than per whole scan: a group listing
 * that gets rate-limited is the only thing retried next time, while the other
 * thirty-nine come back instantly.
 */
export async function cached<T>(key: string, compute: () => Promise<T>): Promise<T> {
  const hit = getCached<T>(key);
  if (hit !== undefined) return hit;
  const value = await compute();
  setCached(key, value);
  return value;
}

export function clearCache(): boolean {
  if (existsSync(CACHE_FILE)) {
    rmSync(CACHE_FILE);
    return true;
  }
  return false;
}

export function cachePath(): string {
  return CACHE_FILE;
}

/** How many entries are cached and how old the newest is — for status output. */
export function cacheStats(): { entries: number; newestAgeMinutes: number | null } {
  const data = read();
  const entries = Object.values(data) as Entry<unknown>[];
  if (entries.length === 0) return { entries: 0, newestAgeMinutes: null };
  const newest = Math.max(...entries.map((e) => e.storedAt));
  return {
    entries: entries.length,
    newestAgeMinutes: Math.round((Date.now() - newest) / 60_000),
  };
}
