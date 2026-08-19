// Drives the built server over real stdio MCP, exercising the offline and
// public-network tools (no API key required for these).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

const client = new Client({ name: "test", version: "1.0.0" });
await client.connect(new StdioClientTransport({
  command: "node",
  args: [fileURLToPath(new URL("../dist/cli.js", import.meta.url))],
}));

let f = 0;
const ck = (label, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${label}${detail ? `: ${detail}` : ""}`);
  if (!cond) f++;
};
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.map(c => c.text).join("");
  return { isError: !!r.isError, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
};

const { tools } = await client.listTools();
console.log(`\n${tools.length} tools registered:`);
for (const t of tools) console.log(`  - ${t.name}`);
ck("tool count", tools.length === 19, String(tools.length));
ck("all tools have descriptions", tools.every(t => (t.description ?? "").length > 80));

console.log("\n--- offline catalog tools ---");
let r = await call("list_metrics", { search: "retention" });
ck("list_metrics search", r.json?.count > 0, `${r.json?.count} matches`);
ck("list_metrics totalAvailable", r.json?.totalAvailable === 168, String(r.json?.totalAvailable));

r = await call("list_metrics", { category: "Performance & Stability", supportsGranularity: "OneMinute" });
ck("list_metrics category+granularity filter", r.json?.count > 5, `${r.json?.count}`);

r = await call("list_metrics", { supportsDimension: "Country" });
ck("list_metrics by dimension", r.json?.count > 5, `${r.json?.count} metrics support Country`);

r = await call("describe_metric", { metrics: ["DailyActiveUsers", "NotARealMetric"] });
ck("describe_metric ok entry", r.json?.metrics[0]?.retentionDays === 1468);
ck("describe_metric docs url", r.json?.metrics[0]?.docsUrl?.startsWith("https://create.roblox.com"), r.json?.metrics[0]?.docsUrl);
ck("describe_metric bad entry has error", !!r.json?.metrics[1]?.error);

r = await call("list_dimensions", { search: "platform" });
ck("list_dimensions", r.json?.count > 0, `${r.json?.count} matching`);

r = await call("get_server_status");
ck("status catalog counts", r.json?.catalog?.metrics === 168 && r.json?.catalog?.dimensions > 50,
   `${r.json?.catalog?.metrics} metrics / ${r.json?.catalog?.dimensions} dims`);

console.log("\n--- error paths ---");
// Whether a real key is configured depends on the machine, so assert the shape
// of the failure rather than one specific cause: universe 999 must fail cleanly
// either way, never hang or crash the server.
const status = (await call("get_server_status")).json;
const hasKey = status?.apiKey?.configured === true;
console.log(`  (api key ${hasKey ? "IS" : "is NOT"} configured on this machine)`);

r = await call("query_metric", { metric: "DailyActiveUsers", universeId: "999" });
ck(
  "unauthorized universe errors cleanly",
  r.isError && (/API key/i.test(r.text) || /\b40[13]\b/.test(r.text)),
  r.text.slice(0, 90),
);

r = await call("query_metric", { metric: "Bogus", universeId: "999" });
ck("unknown metric rejected locally", r.isError && /Unknown metric/.test(r.text), r.text.slice(0, 70));

// Omitting universeId must either fall back to the configured default or say
// clearly that there isn't one — never fail obscurely.
r = await call("query_metric", { metric: "DailyActiveUsers", lastDays: 1 });
const hasDefaultUniverse = Boolean(status?.defaultUniverseId);
ck(
  hasDefaultUniverse
    ? "omitted universeId falls back to the configured default"
    : "omitted universeId explained",
  hasDefaultUniverse ? !r.isError : r.isError && /universeId/.test(r.text),
  hasDefaultUniverse ? `default ${status.defaultUniverseId}` : r.text.slice(0, 80),
);

console.log("\n--- identity tools ---");
r = await call("whoami");
if (hasKey) {
  ck(
    "whoami resolves an owner from the key alone",
    !r.isError && typeof r.json?.owner?.userId === "number",
    `${r.json?.owner?.name} (${r.json?.owner?.userId}) via key "${r.json?.key?.name}"`,
  );
  ck(
    "whoami reports analytics access",
    typeof r.json?.analyticsAccess?.hasAnalyticsRead === "boolean",
    `read=${r.json?.analyticsAccess?.hasAnalyticsRead} allUniverses=${r.json?.analyticsAccess?.coversAllUniverses}`,
  );
} else {
  ck("whoami without a key errors cleanly", r.isError && /API key/i.test(r.text), r.text.slice(0, 80));
}

const whoamiTool = tools.find((x) => x.name === "whoami");
ck("whoami documents key anonymity", /anonymous/i.test(whoamiTool?.description ?? ""));
const findTool = tools.find((x) => x.name === "find_universes");
ck("find_universes documents group scanning", /group/i.test(findTool?.description ?? ""));
ck(
  "find_universes exposes search + refresh",
  ["search", "refresh"].every((k) => k in (findTool?.inputSchema?.properties ?? {})),
  Object.keys(findTool?.inputSchema?.properties ?? {}).join(","),
);

console.log("\n--- public network tools (no key needed) ---");
r = await call("get_public_game_stats", { universeIds: ["13058"] });
const g = r.json?.games?.[0];
ck("public stats name", g?.name === "Classic: Crossroads", g?.name);
ck("public stats visits", g?.visitsAllTime > 1000000, String(g?.visitsAllTime));
ck("public stats like ratio", typeof g?.votes?.likeRatioPct === "number", `${g?.votes?.likeRatioPct}%`);
ck("public stats favorites", g?.favorites > 0, String(g?.favorites));

r = await call("find_universes", { username: "Roblox", limit: 5, includeGroupGames: false });
ck("find_universes by username", r.json?.experiences?.length > 0,
   `${r.json?.experiences?.length} experiences for userId ${r.json?.identity?.user?.id}`);
ck("find_universes reports scan coverage", r.json?.scanned?.ownAccount === true,
   JSON.stringify(r.json?.scanned));
ck("find_universes surfaces errors array", Array.isArray(r.json?.errors),
   `${r.json?.errors?.length} errors`);

// A large, long-lived Roblox group so the suite is portable to anyone who
// clones it. Assert the contract — shape, ordering, filtering — rather than
// specific universe IDs, which would rot whenever a game is renamed.
const GROUP_ID = "1200769";
r = await call("find_universes", { groupId: GROUP_ID });
const groupGames = r.json?.experiences ?? [];
ck("find_universes by groupId returns experiences", groupGames.length > 0, `${groupGames.length} games`);
ck(
  "group results carry the fields analytics tools need",
  groupGames.every((e) => typeof e.universeId === "number" && typeof e.name === "string"),
);
ck(
  "group results ranked by visits descending",
  groupGames.every((e, i) => i === 0 || (groupGames[i - 1].visits ?? 0) >= (e.visits ?? 0)),
  groupGames.slice(0, 3).map((e) => `${e.name}:${e.visits}`).join(" > "),
);

// Searching must be a strict subset of the unfiltered listing.
const term = groupGames[0]?.name?.split(/\s+/)[0] ?? "a";
r = await call("find_universes", { groupId: GROUP_ID, search: term });
const searched = r.json?.experiences ?? [];
ck(
  `group search "${term}" filters to matching names`,
  searched.length > 0 &&
    searched.length <= groupGames.length &&
    searched.every((e) => e.name.toLowerCase().includes(term.toLowerCase())),
  `${searched.length}/${groupGames.length} matched`,
);

await client.close();
console.log(f ? `\n${f} FAILURES` : "\nAll MCP protocol tests passed.");
process.exitCode = f ? 1 : 0;
