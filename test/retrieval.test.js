import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, registry, tree, under } from "./fixture.js";

/** @typedef {import("../src/types.d.ts").Snippet} Snippet */

/** @param {{ snippets: Snippet[] }} result */
const text = ({ snippets }) => snippets.map((snippet) => snippet.text).join("\n");

/** The position of the snippet that quotes `line`, or -1. @param {Snippet[]} snippets @param {string} line */
const quoting = (snippets, line) =>
  snippets.findIndex((snippet) => snippet.text.split("\n").some((l) => l.trim() === line));

/** @param {Snippet[]} snippets @param {string[]} lines */
function assertQuotes(snippets, lines) {
  for (const line of lines) {
    const seen = snippets.map((s) => `${s.path}:${s.startLine}\n${s.text}`).join("\n---\n");
    assert.notEqual(quoting(snippets, line), -1, `no snippet quotes: ${line}\n${seen}`);
  }
}

const usages = Array.from(
  { length: 40 },
  (_, i) =>
    `    /** Call \`useThing\` like this. */\n    interface Use${i} {\n        useThing: typeof useThing;\n    }\n${"    // filler\n".repeat(12)}`,
).join("");

/** A hook declared after a long namespace of the same name, as Apollo Client does. */
const hooks = {
  "package.json": {
    name: "hooks",
    version: "1.0.0",
    exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
  },
  "index.js": 'export { useThing } from "./a/useThing.js";\n',
  "index.d.ts": 'export { useThing } from "./a/useThing.js";\n',
  "a/useThing.js": "export function useThing() {}\n",
  "a/useThing.d.ts": `export declare namespace useThing {\n${usages}}\nexport declare const useThing: useThing.Use1;\n`,
};

test("the declaration of an export outranks a namespace and usages that mention it", async () => {
  const root = tree(under("node_modules/hooks", hooks));
  const { fetch } = registry(hooks);
  for (const result of [
    await ask("hooks", root, "useThing"),
    await ask("hooks", tree({}), "useThing", { version: "1.0.0" }, { fetch }),
  ]) {
    const { snippets } = expect(result, "evidence");
    assert.equal(quoting(snippets, "export declare const useThing: useThing.Use1;"), 0);
    assertQuotes(snippets, ['export { useThing } from "./a/useThing.js";']);
  }
});

test("a declaration inside an `export =` namespace outranks usages", async () => {
  const root = tree({
    "node_modules/p/package.json": { name: "p", version: "1.0.0", types: "index.d.ts" },
    "node_modules/p/index.d.ts": `export = P;\ndeclare namespace P {\n${usages}    function useThing(): void;\n}\n`,
  });
  const { snippets } = expect(await ask("p", root, "useThing"), "evidence");
  assert.equal(quoting(snippets, "function useThing(): void;"), 0);
});

test("a declaration file that re-exports `.ts` paths reaches the `.d.ts` beside them", async () => {
  const files = {
    "package.json": {
      name: "dates",
      version: "1.0.0",
      exports: { ".": { types: "./index.d.ts", default: "./index.js" } },
    },
    "index.js": 'export * from "./en-CA.js";\nexport * from "./fr.js";\n',
    "index.d.ts": 'export * from "./en-CA.ts";\nexport * from "./fr.mts";\n',
    "en-CA.js": "export const enCA = {};\n",
    "en-CA.d.ts": "export declare const enCA: object;\n",
    "fr.js": "export const frFR = {};\n",
    "fr.d.mts": "export declare const frFR: object;\n",
  };
  const root = tree(under("node_modules/dates", files));
  for (const [query, line] of [
    ["enCA", "export declare const enCA: object;"],
    ["frFR", "export declare const frFR: object;"],
  ]) {
    const { snippets } = expect(await ask("dates", root, String(query)), "evidence");
    assert.equal(quoting(snippets, String(line)), 0);
  }
});

/** An adapter whose public types come from a core package that only it can resolve. */
const adapter = () =>
  tree({
    "node_modules/adapter": { link: ".store/adapter/node_modules/adapter" },
    ...under("node_modules/.store/adapter/node_modules", {
      "adapter/package.json": { name: "adapter", version: "2.0.0", types: "index.d.ts" },
      "adapter/index.d.ts":
        'import { Hidden } from "secret";\nexport * from "./adapter.js";\nexport { Named as Renamed } from "named";\n',
      "adapter/adapter.d.ts":
        'import { CellContext } from "core";\nexport * from "core";\nexport interface Own { cell: CellContext }\n',
      "core/package.json": { name: "core", version: "9.3.1", types: "index.d.ts" },
      "core/index.d.ts":
        'import { CellContext } from "./cell.js";\nexport { CellContext };\nexport * from "deeper";\nexport declare function onlyInCore(): void;\n',
      "core/cell.d.ts":
        "export interface CellContext {\n  value: string;\n}\nexport interface NotExported {\n  other: CellContext;\n}\n",
      "named/package.json": { name: "named", version: "3.0.0", types: "index.d.ts" },
      "named/index.d.ts": "export interface Named { a: 1 }\nexport interface Unlisted { a: 1 }\n",
      "secret/package.json": { name: "secret", version: "1.0.0", types: "index.d.ts" },
      "secret/index.d.ts": "export interface Hidden { secretMember: 1 }\n",
      "deeper/package.json": { name: "deeper", version: "1.0.0", types: "index.d.ts" },
      "deeper/index.d.ts": "export interface Deeper { a: 1 }\n",
    }),
  });

test("a symbol re-exported from another package is quoted from that package", async () => {
  const root = adapter();
  const hit = expect(await ask("adapter", root, "CellContext"), "evidence");
  const [first] = hit.snippets;
  const store = path.join(root, "node_modules/.store/adapter/node_modules");
  assert.match(first.text, /^export interface CellContext \{/);
  assert.doesNotMatch(first.text, /NotExported/);
  assert.deepEqual(first.subject, { name: "core", version: "9.3.1" });
  assert.deepEqual(first.source, { type: "file", file: path.join(store, "core/cell.d.ts") });
  assertQuotes(hit.snippets, ['export * from "core";', 'export * from "./adapter.js";']);
  assert.equal(/** @type {any} */ (hit.identity).name, "adapter");
  assert.match(hit.notes.join("\n"), /core@9\.3\.1/);

  const unnamed = expect(await ask("adapter", root, "onlyInCore"), "evidence");
  assert.match(unnamed.snippets[0].text, /function onlyInCore/);
  assert.equal(unnamed.snippets[0].subject.name, "core");
  assert.deepEqual(unnamed.unmatched, []);

  const renamed = expect(await ask("adapter", root, "Renamed"), "evidence");
  assert.match(renamed.snippets[0].text, /interface Named/);
  assert.equal(renamed.snippets[0].subject.name, "named");
});

test("other packages' symbols are a miss unless the entry re-exports them", async () => {
  const root = adapter();
  for (const query of ["NotExported", "Unlisted", "secretMember", "Deeper"]) {
    assert.equal(expect(await ask("adapter", root, query), "missing").reason, "no_match", query);
  }
  const hidden = expect(await ask("adapter", root, "Hidden"), "evidence");
  assert.deepEqual([...new Set(hidden.snippets.map((s) => s.subject.name))], ["adapter"]);
});

/** A schema library whose method sits on an abstract class and whose builders are renamed on export. */
const schemas = {
  "package.json": {
    name: "schemas",
    version: "3.0.0",
    exports: { "./v3": { types: "./v3/index.d.cts", default: "./v3/index.js" } },
  },
  "v3/index.js": "export const string = () => ({ check() {} });\n",
  "v3/index.d.cts": 'export * from "./types.cjs";\n',
  "v3/types.d.cts": [
    "export declare abstract class Base<Out = any> {",
    "    readonly _out: Out;",
    "    /** Runs the schema. `;{` */",
    "    checkValue(data: unknown): { success: boolean };",
    "}",
    ...Array(20).fill("// filler"),
    "export declare class Text extends Base<string> {",
    "}",
    "export declare class Unrelated {",
    "}",
    ...Array(20).fill("// filler"),
    "declare const customType: (check: () => void) => Base<string>;",
    "declare const anyBaseType: (check?: () => void) => Base<string>;",
    "declare const otherType: (params?: { a: 1 }) => Unrelated;",
    "declare const stringType: (params?: {",
    "    coerce?: true;",
    "}) => Text;",
    ...Array(20).fill("// filler"),
    `export { ${Array.from({ length: 40 }, (_, i) => `customType as custom${i}`).join(", ")}, otherType as other, anyBaseType as anyBase, stringType as text };`,
    "",
  ].join("\n"),
};

test("a method comes with its class, an exported builder and the lines that export it", async () => {
  const root = tree(under("node_modules/schemas", schemas));
  const { snippets } = expect(await ask("schemas/v3", root, "checkValue"), "evidence");
  assert.equal(quoting(snippets, "checkValue(data: unknown): { success: boolean };"), 0);
  assertQuotes(snippets, [
    "export declare abstract class Base<Out = any> {",
    "export declare class Text extends Base<string> {",
    "declare const stringType: (params?: {",
    "}) => Text;",
    'export * from "./types.cjs";',
  ]);
  assert.match(text({ snippets }), /stringType as text/);
  assert.doesNotMatch(text({ snippets }), /const (?:otherType|anyBaseType)/);

  const small = expect(
    await ask("schemas/v3", root, "checkValue", { tokens: 200 }),
    "evidence",
  ).snippets;
  assert.equal(quoting(small, "checkValue(data: unknown): { success: boolean };"), 0);
  const cost = small.reduce((sum, s) => sum + (s.text.length + s.path.length) / 4 + 30, 0);
  assert.ok(cost <= 200, `spent ${cost}`);
});

test("a method on a class callers construct comes with the constructor", async () => {
  const root = tree({
    "node_modules/p/package.json": { name: "p", version: "1.0.0", types: "index.d.ts" },
    "node_modules/p/index.d.ts": `export declare class Client {\n${"    // filler\n".repeat(20)}    constructor(url: string);\n${"    // filler\n".repeat(20)}    sendNow(): void;\n}\n`,
  });
  const { snippets } = expect(await ask("p", root, "sendNow"), "evidence");
  assert.equal(quoting(snippets, "sendNow(): void;"), 0);
  assertQuotes(snippets, ["export declare class Client {", "constructor(url: string);"]);
});

test("members that callers cannot reach get no export context", async () => {
  const root = tree({
    "node_modules/p/package.json": { name: "p", version: "1.0.0", types: "index.d.ts" },
    "node_modules/p/index.d.ts": 'export { make } from "./lib.js";\n',
    "node_modules/p/lib.d.ts":
      "declare class Internal {\n    hiddenCall(): void;\n}\nexport declare function make(): number;\n",
  });
  const { snippets } = expect(await ask("p", root, "hiddenCall"), "evidence");
  assert.doesNotMatch(text({ snippets }), /export \{ make \}/);
});

test("cyclic re-exports end", async () => {
  const root = tree({
    "node_modules/p/package.json": { name: "p", version: "1.0.0", types: "index.d.ts" },
    "node_modules/p/index.d.ts": 'export * from "./a.js";\n',
    "node_modules/p/a.d.ts":
      'export * from "./index.js";\nexport * from "./b.js";\nexport { loop } from "./b.js";\n',
    "node_modules/p/b.d.ts":
      'export { loop } from "./a.js";\nexport declare function target(): void;\n',
  });
  const { snippets } = expect(await ask("p", root, "target"), "evidence");
  assert.match(snippets[0].text, /function target/);
  expect(await ask("p", root, "loop"), "evidence");
});

test("a re-export that names no npm package does not fail the lookup", async () => {
  const root = tree({
    "node_modules/p/package.json": { name: "p", version: "1.0.0", types: "index.d.ts" },
    "node_modules/p/index.d.ts":
      'export * from "bun:test";\nexport * from "https://x.test/y.js";\nexport * from "node:fs";\n// fooBar\n',
  });
  expect(await ask("p", root, "fooBar"), "evidence");
  assert.equal(expect(await ask("p", root, "readFile"), "missing").reason, "no_match");
});
