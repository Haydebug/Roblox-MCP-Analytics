#!/usr/bin/env node
// Runs every *.test.mjs in this directory as its own process, so a mocked
// global fetch in one suite cannot leak into another.
import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const suites = readdirSync(here).filter((f) => f.endsWith(".test.mjs")).sort();

let failed = 0;
for (const suite of suites) {
  console.log(`\n${"=".repeat(60)}\n${suite}\n${"=".repeat(60)}`);
  const res = spawnSync(process.execPath, [join(here, suite)], { stdio: "inherit" });
  if (res.status !== 0) failed++;
}

console.log(`\n${"=".repeat(60)}`);
console.log(failed ? `${failed}/${suites.length} suites FAILED` : `All ${suites.length} suites passed.`);
process.exit(failed ? 1 : 0);
