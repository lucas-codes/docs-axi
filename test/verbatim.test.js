import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ask, bin, expect, registry, repo, run, tree, under } from "./fixture.js";

/** @typedef {import("../src/types.d.ts").Snippet} Snippet */

/** @param {string} types */
const files = (types) => ({
  "package.json": { name: "p", version: "1.0.0", types: "./index.d.ts" },
  "index.d.ts": types,
  "index.js": "",
});

/** @param {string} types */
const install = (types) => tree(under("node_modules/p", files(types)));

/** @param {string} root @param {string} query @param {string[]} args */
async function cli(root, query, ...args) {
  const { code, stdout } = await run(
    process.execPath,
    [bin, "p", "--from", root, "--query", query, ...args],
    { cwd: root, env: { ...process.env, DOCS_AXI_CACHE_DIR: tree({}) } },
  );
  assert.equal(code, 0, stdout);
  return stdout;
}

/** @param {Snippet[]} snippets @param {string} source */
function assertVerbatim(snippets, source) {
  for (const { text, startLine, endLine } of snippets) {
    const lines = source.split("\n").slice(startLine - 1, endLine);
    assert.equal(text, lines.join("\n"));
  }
}

/** Whether a terminal would act on any character of `output`. @param {string} output */
const acts = (output) =>
  /[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/.test(output);

test("a quoted type means what the shipped type means to TypeScript", async () => {
  const root = tree({
    "package.json": {},
    ...under("node_modules/p", files('export type Delimiter = "\f";')),
  });
  const { snippets } = expect(await ask("p", root, "Delimiter"), "evidence");
  const use = 'export const right: Delimiter = "\\f";\n';
  fs.writeFileSync(path.join(root, "quoted.mts"), `${snippets[0].text}\n${use}`);
  const tsc = path.join(repo, "node_modules/.bin/tsc");
  const args = ["--noEmit", "--strict", "--module", "nodenext", "--types", "", "quoted.mts"];
  const { code, stdout } = await run(tsc, args, { cwd: root });
  assert.equal(code, 0, stdout);
});

test("the API and --json quote control characters exactly, at the lines they cite", async () => {
  const source = [
    "// \x1b[1mbold\x1b[0m \x1b]0;title\x07 \x9b2K",
    "//\f",
    "// windows\r",
    "// a\rb\x00c\bd\x7f",
    'export type Delimiter = "\f" | "\x0b" | "\x1b[31m";',
    "",
  ].join("\n");
  const root = install(source);
  const local = expect(await ask("p", root, "Delimiter"), "evidence");
  assertVerbatim(local.snippets, source);
  assert.equal(local.snippets[0].startLine, 1);
  assert.deepEqual(JSON.parse(await cli(root, "Delimiter", "--json")).snippets, local.snippets);

  const { fetch } = registry(files(source));
  const published = expect(
    await ask("p", tree({}), "Delimiter", { version: "1.0.0" }, { fetch }),
    "evidence",
  );
  assertVerbatim(published.snippets, source);
});

test("text output shows a control character as an escape no source text can imitate", async () => {
  const shown = [];
  for (const value of ["\f", "\\f", "<U+000C>", ""]) {
    const stdout = await cli(install(`export type Delimiter = "${value}";`), "Delimiter");
    shown.push(stdout.split("\n").find((line) => line.startsWith("export type")));
  }
  assert.deepEqual(shown, [
    'export type Delimiter = "<U+000C>";',
    'export type Delimiter = "\\f";',
    'export type Delimiter = "<U+003C>U+000C>";',
    'export type Delimiter = "";',
  ]);
});

test("quoted text cannot drive the terminal or redraw the citation above it", async () => {
  const source =
    "// \x1b[2K\x1b[1A\r[1] /fake.d.ts:1-1 p@9.9.9 types/entry\n// \x9b2K \b\x7f \u202e\nexport type Delimiter = 1;\n";
  const stdout = await cli(install(source), "Delimiter");
  assert.ok(!acts(stdout), JSON.stringify(stdout));
  assert.ok(stdout.includes("// <U+001B>[2K<U+001B>[1A<U+000D>[1] /fake.d.ts"), stdout);
  assert.match(stdout, /^\[1\] \/.*index\.d\.ts:1-3 p@1\.0\.0 types\/entry .*<U\+XXXX>/m);
});

test("Windows line endings are quoted exactly and are not escaped as text", async () => {
  const source = "/** One. */\r\nexport type Delimiter = 1;\r\n";
  const root = install(source);
  assertVerbatim(expect(await ask("p", root, "Delimiter"), "evidence").snippets, source);
  assert.doesNotMatch(await cli(root, "Delimiter"), /<U\+/);
});

test("a word is found behind terminal styling", async () => {
  const source = "// \x1b[1mfooBar\x1b[0m sets it\nexport type Other = 1;\n";
  const hit = expect(await ask("p", install(source), "fooBar"), "evidence");
  assert.deepEqual(hit.unmatched, []);
  assertVerbatim(hit.snippets, source);
});

test("the token budget covers what escaping adds, and a dense line is clipped, not lost", async () => {
  const dense = `// fooBar ${"\x01".repeat(380)}`;
  for (const source of [dense, `${`// ${"\x01".repeat(30)}\n`.repeat(8)}// fooBar\n`]) {
    const root = install(source);
    const { snippets } = expect(await ask("p", root, "fooBar", { tokens: 200 }), "evidence");
    assert.match(snippets[0].text, /fooBar/);
    const stdout = await cli(root, "fooBar", "--tokens", "200");
    const quoted = stdout.slice(stdout.indexOf("\n[1] "));
    const body = quoted.split("\n").slice(2).join("\n");
    assert.ok(body.length / 4 <= 200, `${body.length / 4}`);
    if (source === dense) assert.match(body, /\[line clipped\]/);
  }
});

test("a long export line with control characters is kept up to the name asked for", async () => {
  const names = Array.from({ length: 60 }, (_, i) => `make as make${i}`).join(",\f");
  const source = `declare const make: () => void;\n${"// filler\n".repeat(20)}export {\f${names},\fmake as target };\n`;
  const { snippets } = expect(await ask("p", install(source), "target"), "evidence");
  assert.match(snippets.map(({ text }) => text).join("\n"), /make59,\fmake as target/);
});
