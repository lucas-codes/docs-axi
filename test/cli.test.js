import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { before, test } from "node:test";
import { lookup } from "../src/index.js";
import { assertContract, repo, run, schemaErrors, tree, under, zod } from "./fixture.js";

/** @type {string} */
let installed;
/** @type {string} */
let project;

before(async () => {
  const packed = tree({});
  const pack = await run("npm", ["pack", "--json", "--pack-destination", packed], { cwd: repo });
  assert.equal(pack.code, 0, pack.stderr);
  const [tarball] = fs.readdirSync(packed);
  assert.ok(tarball);
  installed = tree({ "package.json": { private: true, type: "module" } });
  const args = ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"];
  const install = await run("npm", [...args, "--cache", tree({}), path.join(packed, tarball)], {
    cwd: installed,
  });
  assert.equal(install.code, 0, install.stderr);
  project = tree({ "package.json": {}, ...under("node_modules/zod", zod("4.6.7")) });
});

/** @param {string[]} args */
const cli = (...args) =>
  run(path.join(installed, "node_modules/.bin/docs-axi"), args, {
    cwd: project,
    env: { ...process.env, DOCS_AXI_CACHE_DIR: tree({}) },
  });

test("the installed CLI and API agree", async () => {
  const { code, stdout } = await cli("zod/v3", "--query", "safeParse", "--json");
  assert.equal(code, 0);
  const fromCli = JSON.parse(stdout);
  assertContract(fromCli);
  const program = `import { lookup } from "@lucaslim/docs-axi";
    console.log(JSON.stringify(await lookup(${JSON.stringify({
      kind: "package",
      specifier: "zod/v3",
      from: project,
      query: "safeParse",
    })})));`;
  const api = await run(process.execPath, ["--input-type=module", "-e", program], {
    cwd: installed,
  });
  const fromApi = JSON.parse(api.stdout);
  fromApi.freshness.observedAt = fromCli.freshness.observedAt;
  assert.deepEqual(fromApi, fromCli);
});

test("text output cites a path and lines that hold the quoted text", async () => {
  const { stdout } = await cli("zod", "--from", project, "--query", "safeParse");
  assert.match(stdout, /zod@4\.6\.7/);
  const cite = stdout.match(/(\/\S+classic\.d\.cts):(\d+)-(\d+)/);
  assert.ok(cite, stdout);
  const lines = fs.readFileSync(String(cite[1]), "utf8").split("\n");
  for (const line of lines.slice(Number(cite[2]) - 1, Number(cite[3]))) {
    assert.ok(stdout.includes(line));
  }
});

test("exit codes and JSON separate hits, misses and errors", async () => {
  for (const [args, code, status] of /** @type {[string[], number, string][]} */ ([
    [["zod", "--query", "safeParse"], 0, "evidence"],
    [["absent", "--query", "safeParse"], 3, "missing"],
    [["zod", "--query", "x", "--version", "latest"], 2, "error"],
    [["zod"], 2, "error"],
    [["zod", "--query", "x", "--nope"], 2, "error"],
  ])) {
    const result = await cli(...args, "--json");
    assert.equal(result.code, code, args.join(" "));
    assertContract(JSON.parse(result.stdout));
    assert.equal(JSON.parse(result.stdout).status, status);
  }
});

test("--tokens bounds the output", async () => {
  const big = Array.from(
    { length: 400 },
    (_, i) => `export declare function parse${i}(parse: string): void;`,
  );
  const from = tree({
    "node_modules/big/package.json": { name: "big", version: "1.0.0", types: "index.d.ts" },
    "node_modules/big/index.d.ts": big.join("\n\n\n"),
  });
  const sizes = [];
  for (const tokens of ["200", "1000"]) {
    const { code, stdout } = await cli(
      "big",
      "--from",
      from,
      "--query",
      "parse",
      "--tokens",
      tokens,
    );
    assert.equal(code, 0);
    sizes.push(stdout.length / 4);
  }
  assert.ok(Number(sizes[0]) < 200 + 150, `${sizes}`);
  assert.ok(Number(sizes[1]) < 1000 + 150 && Number(sizes[1]) > 500, `${sizes}`);
});

test("help and the schema are machine-readable", async () => {
  const help = JSON.parse((await cli("--help", "--json")).stdout);
  assert.ok(help.flags.some((/** @type {{ name: string }} */ flag) => flag.name === "--query"));
  assert.deepEqual(help.exitCodes, {
    0: "evidence",
    1: "internal error",
    2: "error",
    3: "missing",
  });
  const schema = JSON.parse((await cli("schema")).stdout);
  assert.deepEqual(schema, JSON.parse(fs.readFileSync(path.join(repo, "schema.json"), "utf8")));
  assert.match((await cli("--version")).stdout, /^\d+\.\d+\.\d+\n$/);
});

test("the schema rejects evidence without provenance", async () => {
  const hit = await lookup({
    kind: "package",
    specifier: "zod",
    from: project,
    query: "safeParse",
  });
  assert.deepEqual(schemaErrors("result", hit), []);
  for (const field of ["source", "path", "startLine", "endLine", "subject"]) {
    const broken = structuredClone(/** @type {any} */ (hit));
    delete broken.snippets[0][field];
    assert.notDeepEqual(schemaErrors("result", broken), [], field);
  }
  assert.notDeepEqual(schemaErrors("result", { ...hit, snippets: [] }), []);
  assert.notDeepEqual(schemaErrors("result", { ...hit, identity: undefined }), []);
});
