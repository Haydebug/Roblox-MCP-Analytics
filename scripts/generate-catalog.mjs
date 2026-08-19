#!/usr/bin/env node
/**
 * Regenerates src/catalog.ts from the official Roblox docs page listing every
 * metric the Analytics Query API supports.
 *
 * The docs are the only source of truth for which granularities and dimensions
 * each metric accepts — the API itself has no discovery endpoint, and guessing
 * wrong returns a generic 400/2001. Baking the table in lets the server reject
 * bad combinations locally and lets an agent browse what is queryable.
 *
 * Run: npm run generate:catalog
 */
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SOURCE_URL =
  "https://create.roblox.com/docs/en-us/cloud/guides/analytics/metrics.md";

const OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "catalog.ts");

/** Pull every `backticked` token out of a markdown fragment. */
function codeTokens(fragment) {
  return [...fragment.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

/**
 * A metric cell looks like:
 *   `MetricA`<br>`MetricB`<br><br>**Granularities:** OneDay, None<br>**Data retention:** 28 days
 * One row can define several metric names that share the same granularities,
 * retention, and dimensions (e.g. the Avg/P10/P50/P90 variants of a stat).
 */
function parseMetricCell(cell) {
  const granMatch = cell.match(/\*\*Granularities:\*\*\s*([^<|]+)/);
  const retMatch = cell.match(/\*\*Data retention:\*\*\s*(\d+)\s*days?/);
  const namesPart = cell.split("**Granularities:**")[0];

  return {
    names: codeTokens(namesPart),
    granularities: granMatch
      ? granMatch[1].split(",").map((g) => g.trim()).filter(Boolean)
      : [],
    retentionDays: retMatch ? Number(retMatch[1]) : null,
  };
}

/** Split a markdown table row into cells, ignoring the leading/trailing pipes. */
function rowCells(line) {
  return line.replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
}

function parse(markdown) {
  const lines = markdown.split("\n");
  /** @type {Map<string, any>} */
  const metrics = new Map();
  const categories = [];

  let category = null;
  let categoryDocs = null;

  for (const line of lines) {
    const heading = line.match(/^###\s+(.+?)\s*$/);
    if (heading) {
      category = heading[1];
      categoryDocs = null;
      categories.push(category);
      continue;
    }

    // The line right after a category heading links to that area's concept docs.
    const see = line.match(/^See \[.+?\]\((.+?)\)\.?\s*$/);
    if (see && category && !categoryDocs) {
      categoryDocs = see[1].replace(/\.md(#.*)?$/, "$1");
      continue;
    }

    if (!category || !line.startsWith("|")) continue;
    const cells = rowCells(line);
    if (cells.length < 3) continue;
    // Skip the header row and the |---|---| separator.
    if (cells[0] === "Name" || /^-+$/.test(cells[0])) continue;

    const displayName = cells[0];
    const { names, granularities, retentionDays } = parseMetricCell(cells[1]);
    const dimensions = codeTokens(cells[2]);
    if (names.length === 0) continue;

    for (const name of names) {
      const existing = metrics.get(name);
      if (existing) {
        // A few metrics appear in two rows with different dimension sets (e.g.
        // "Server memory usage" and "Server memory usage by age"). Union them so
        // validation never rejects a dimension the API actually accepts.
        existing.displayNames.push(displayName);
        existing.dimensions = [
          ...new Set([...existing.dimensions, ...dimensions]),
        ].sort();
        existing.granularities = [
          ...new Set([...existing.granularities, ...granularities]),
        ];
        continue;
      }
      metrics.set(name, {
        name,
        displayNames: [displayName],
        category,
        categoryDocs,
        granularities,
        retentionDays,
        dimensions,
      });
    }
  }

  return { metrics: [...metrics.values()], categories };
}

function render({ metrics, categories }) {
  const sorted = metrics.sort((a, b) => a.name.localeCompare(b.name));
  const rows = sorted
    .map((m) => {
      const displayName = m.displayNames[0];
      // Keep alternate row labels only when a metric really had two rows.
      const aliases = [...new Set(m.displayNames)].slice(1);
      return (
        `  {\n` +
        `    name: ${JSON.stringify(m.name)},\n` +
        `    displayName: ${JSON.stringify(displayName)},\n` +
        (aliases.length ? `    alsoKnownAs: ${JSON.stringify(aliases)},\n` : "") +
        `    category: ${JSON.stringify(m.category)},\n` +
        `    docs: ${JSON.stringify(m.categoryDocs ?? null)},\n` +
        `    granularities: ${JSON.stringify(m.granularities)},\n` +
        `    retentionDays: ${m.retentionDays},\n` +
        `    dimensions: ${JSON.stringify(m.dimensions)},\n` +
        `  }`
      );
    })
    .join(",\n");

  return `// GENERATED FILE — do not edit by hand.
// Regenerate with: npm run generate:catalog
// Source: ${SOURCE_URL}

export interface MetricInfo {
  /** Exact, case-sensitive value for the API's \`metric\` field. */
  name: string;
  /** Human label used in the Creator Dashboard and docs. */
  displayName: string;
  /** Extra labels when the docs list this metric under more than one row. */
  alsoKnownAs?: string[];
  category: MetricCategory;
  /** Path to the concept docs for this category, relative to create.roblox.com. */
  docs: string | null;
  /** Granularities the API accepts for this metric. Anything else returns 400/2001. */
  granularities: string[];
  /** How far back data is queryable, in days. */
  retentionDays: number | null;
  /** Dimensions valid in \`breakdown\` and \`filter\` for this metric. */
  dimensions: string[];
}

export const METRIC_CATEGORIES = ${JSON.stringify(categories, null, 2)} as const;

export type MetricCategory = (typeof METRIC_CATEGORIES)[number];

export const METRICS: MetricInfo[] = [
${rows},
];

export const METRICS_BY_NAME: ReadonlyMap<string, MetricInfo> = new Map(
  METRICS.map((m) => [m.name, m]),
);

/** Every dimension name that appears on at least one metric. */
export const ALL_DIMENSIONS: string[] = [
  ...new Set(METRICS.flatMap((m) => m.dimensions)),
].sort();

/** Granularity values the API accepts, coarsest last. */
export const GRANULARITIES = [
  "OneMinute",
  "HalfHour",
  "OneHour",
  "OneDay",
  "OneWeek",
  "OneMonth",
  "None",
] as const;

export type Granularity = (typeof GRANULARITIES)[number];

/** Comparison operators accepted in a query filter. */
export const FILTER_OPERATIONS = [
  "In",
  "NotIn",
  "GreaterThan",
  "GreaterThanOrEqual",
  "LessThan",
  "LessThanOrEqual",
  "Match",
] as const;

export type FilterOperation = (typeof FILTER_OPERATIONS)[number];
`;
}

const res = await fetch(SOURCE_URL);
if (!res.ok) {
  console.error(`Failed to fetch ${SOURCE_URL}: HTTP ${res.status}`);
  process.exit(1);
}
const markdown = await res.text();
if (!markdown.includes("Supported metrics")) {
  console.error("Fetched page does not look like the metrics reference.");
  process.exit(1);
}

const parsed = parse(markdown);
writeFileSync(OUT, render(parsed));
console.log(
  `Wrote ${parsed.metrics.length} metrics across ${parsed.categories.length} categories to ${OUT}`,
);
