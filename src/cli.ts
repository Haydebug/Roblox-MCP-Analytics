#!/usr/bin/env node
import { runServer, VERSION } from "./server.js";
import {
  saveApiKey,
  clearConfig,
  configPath,
  resolveApiKey,
  saveDefaultUniverseId,
  defaultUniverseId,
  universeAliases,
} from "./config.js";
import { queryMetric } from "./analytics.js";
import { METRICS, METRIC_CATEGORIES } from "./catalog.js";

const HELP = `roblox-analytics-mcp ${VERSION} — MCP server for Roblox experience analytics

Usage:
  roblox-analytics-mcp              Run the MCP server (stdio). This is what Claude Code calls.
  roblox-analytics-mcp setup        Prompt for an Open Cloud API key and a default universe.
  roblox-analytics-mcp setup --clear    Remove all stored settings.
  roblox-analytics-mcp status       Show the current configuration.
  roblox-analytics-mcp whoami       Show who the API key belongs to and what it can read.
  roblox-analytics-mcp test [id]    Run a live DAU query to verify the key works.
  roblox-analytics-mcp help         Show this help.

Your API key needs the 'universe.analytics:read' operation under the
'universe-analytics' system, with each experience added to the key's Access
Permissions. Create one at https://create.roblox.com/dashboard/credentials

A stored key takes precedence over the ROBLOX_API_KEY environment variable.
`;

async function setup(): Promise<void> {
  // @inquirer/prompts is imported lazily so it never loads in server mode.
  const { password, input } = await import("@inquirer/prompts");

  const key = await password({
    message: "Paste your Roblox Open Cloud API key:",
    mask: true,
  });
  if (!key.trim()) {
    console.error("No key entered. Aborted.");
    process.exitCode = 1;
    return;
  }
  const path = saveApiKey(key);

  const universeId = await input({
    message: "Default universe ID (optional, press Enter to skip):",
  });
  if (universeId.trim()) {
    if (!/^\d+$/.test(universeId.trim())) {
      console.error("Universe ID must be numeric — skipping.");
    } else {
      saveDefaultUniverseId(universeId.trim());
    }
  }

  console.log(`\nSaved to ${path}`);
  console.log(
    "The key needs 'universe.analytics:read' under the 'universe-analytics' system, " +
      "and each experience you want to query must be listed in the key's Access Permissions.",
  );
  console.log("\nVerify it with: roblox-analytics-mcp test");
}

async function test(universeIdArg?: string): Promise<void> {
  const resolved = resolveApiKey();
  if (!resolved) {
    console.error("No API key configured. Run: roblox-analytics-mcp setup");
    process.exitCode = 1;
    return;
  }

  const universeId = universeIdArg ?? defaultUniverseId();
  if (!universeId) {
    console.error(
      "No universe ID. Pass one (roblox-analytics-mcp test 123456) or set a default via setup.",
    );
    process.exitCode = 1;
    return;
  }

  console.log(`Querying DailyActiveUsers for universe ${universeId} over the last 7 days…`);
  try {
    const result = await queryMetric(
      { universeId, metric: "DailyActiveUsers", granularity: "OneDay", lastDays: 7 },
      { includeDataPoints: true },
    );
    const series = result.series[0];
    if (!series) {
      console.log("Connected, but no data was returned for this range.");
      console.log("Notes:", result.notes.join(" "));
      return;
    }
    console.log(`\nOK — ${series.summary.points} daily data point(s).`);
    for (const point of series.dataPoints ?? []) {
      console.log(`  ${point.time.slice(0, 10)}  ${point.value}`);
    }
    console.log(
      `\nmean ${series.summary.mean}, min ${series.summary.min?.value}, max ${series.summary.max?.value}`,
    );
  } catch (err) {
    console.error(`\nFailed: ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2];

  switch (cmd) {
    case "setup": {
      if (process.argv.includes("--clear")) {
        const removed = clearConfig();
        console.log(
          removed
            ? `Removed stored settings (${configPath()}).`
            : "No stored settings to remove.",
        );
        return;
      }
      await setup();
      return;
    }

    case "status": {
      const resolved = resolveApiKey();
      console.log(
        resolved
          ? `API key: configured (source: ${
              resolved.source === "env" ? "ROBLOX_API_KEY env var" : configPath()
            })`
          : "API key: not configured. Run: roblox-analytics-mcp setup",
      );
      console.log(`Default universe: ${defaultUniverseId() ?? "(none)"}`);
      const aliases = universeAliases();
      const aliasNames = Object.keys(aliases);
      console.log(
        `Aliases: ${aliasNames.length ? aliasNames.map((a) => `${a}=${aliases[a]}`).join(", ") : "(none)"}`,
      );
      console.log(
        `Catalog: ${METRICS.length} metrics across ${METRIC_CATEGORIES.length} categories`,
      );
      return;
    }

    case "whoami": {
      try {
        const { introspectKey, analyticsAccess, getUserProfile } = await import("./identity.js");
        const key = await introspectKey();
        const access = analyticsAccess(key);
        const profile = await getUserProfile(key.authorizedUserId);
        console.log(`Key:      ${key.keyName} (enabled: ${key.enabled}, expired: ${key.expired})`);
        console.log(`Owner:    ${profile.name} (${profile.displayName}) — user ID ${profile.userId}`);
        console.log(
          `Scopes:   ${key.scopes.map((s) => `${s.name}:${s.operations.join("/")}`).join(", ") || "(none)"}`,
        );
        console.log(
          `Universes: ${access.allUniverses ? "all experiences the owner can access" : access.universeIds.join(", ") || "(none)"}`,
        );
        for (const problem of access.problems) console.log(`WARNING:  ${problem}`);
      } catch (err) {
        console.error(err instanceof Error ? err.message : err);
        process.exitCode = 1;
      }
      return;
    }

    case "test":
      await test(process.argv[3]);
      return;

    case "help":
    case "--help":
    case "-h":
      console.log(HELP);
      return;

    case "--version":
    case "-v":
      console.log(VERSION);
      return;

    case undefined:
      // No subcommand: run the MCP server over stdio.
      await runServer();
      return;

    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.error(HELP);
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
