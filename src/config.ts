import envPaths from "env-paths";
import { join } from "node:path";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";

// Standard per-OS config directory, e.g. %APPDATA%\roblox-analytics on Windows.
const paths = envPaths("roblox-analytics", { suffix: "" });
const CONFIG_DIR = paths.config;
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

export type ApiKeySource = "env" | "config";

export interface ResolvedKey {
  key: string;
  source: ApiKeySource;
}

interface StoredConfig {
  apiKey?: string;
  /** Universe used when a tool call omits universeId. */
  defaultUniverseId?: string;
  /** Friendly labels for universe IDs, so reports can name experiences. */
  universeAliases?: Record<string, string>;
}

function read(): StoredConfig {
  if (!existsSync(CONFIG_FILE)) return {};
  try {
    const parsed = JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    // Corrupt config file — behave as if nothing was stored.
    return {};
  }
}

function write(next: StoredConfig): string {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return CONFIG_FILE;
}

/**
 * Resolve the API key. A key saved via `setup` is an explicit choice, so it
 * wins over any ambient ROBLOX_API_KEY that may be lying around in the
 * environment (a stray env var silently overriding the configured key is a
 * footgun). The env var is a fallback for setups that never run `setup`, e.g. CI.
 */
export function resolveApiKey(): ResolvedKey | undefined {
  const stored = read().apiKey?.trim();
  if (stored) return { key: stored, source: "config" };

  const fromEnv = process.env.ROBLOX_API_KEY?.trim();
  if (fromEnv) return { key: fromEnv, source: "env" };

  return undefined;
}

/** Write the key to the config file with owner-only permissions. */
export function saveApiKey(key: string): string {
  return write({ ...read(), apiKey: key.trim() });
}

/** Delete the stored key and all other stored settings. */
export function clearConfig(): boolean {
  if (existsSync(CONFIG_FILE)) {
    rmSync(CONFIG_FILE);
    return true;
  }
  return false;
}

export function saveDefaultUniverseId(universeId: string): string {
  return write({ ...read(), defaultUniverseId: universeId.trim() });
}

export function saveUniverseAlias(alias: string, universeId: string): string {
  const cfg = read();
  return write({
    ...cfg,
    universeAliases: { ...cfg.universeAliases, [alias]: universeId.trim() },
  });
}

export function universeAliases(): Record<string, string> {
  return read().universeAliases ?? {};
}

/**
 * Resolve the universe to query. Accepts a raw ID, a saved alias, or nothing
 * (falling back to the configured default). Every analytics tool routes through
 * this so an agent can say "the game" once the user has set a default.
 */
export function resolveUniverseId(input?: string): string {
  const trimmed = input?.trim();
  if (trimmed) {
    if (/^\d+$/.test(trimmed)) return trimmed;
    const alias = universeAliases()[trimmed];
    if (alias) return alias;
    throw new Error(
      `"${trimmed}" is not a numeric universe ID and is not a saved alias. ` +
        `Known aliases: ${Object.keys(universeAliases()).join(", ") || "(none)"}. ` +
        `Use find_universes to look up an experience's universe ID.`,
    );
  }

  const fallback = read().defaultUniverseId?.trim() ?? process.env.ROBLOX_UNIVERSE_ID?.trim();
  if (fallback) return fallback;

  throw new Error(
    "No universeId given and no default configured. Pass universeId, or run " +
      "`roblox-analytics-mcp setup` to store a default, or set ROBLOX_UNIVERSE_ID.",
  );
}

/** The configured default, if any — for status output and tool descriptions. */
export function defaultUniverseId(): string | undefined {
  return read().defaultUniverseId ?? process.env.ROBLOX_UNIVERSE_ID?.trim();
}

export function configPath(): string {
  return CONFIG_FILE;
}
