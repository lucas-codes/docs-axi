import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const DOGFOOD = fileURLToPath(new URL("./dogfood.mjs", import.meta.url));

// Catches a default case file, which would tie the harness to one consumer.
test("refuses to run without an explicit --cases", () => {
  const args = ["--consumer", ".", "--docs-axi", "."];
  const { status, stderr } = spawnSync(process.execPath, [DOGFOOD, ...args], { encoding: "utf8" });
  assert.equal(status, 2, stderr);
  assert.match(stderr, /^usage: .*--cases <file>/);
});
