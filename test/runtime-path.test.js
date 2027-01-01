import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, registry, repo, run, tree, under } from "./fixture.js";

/** @typedef {import("./fixture.js").Tree} Tree */

const marker = (/** @type {string} */ name) => `(globalThis.loaded ??= []).push("${name}");\n`;
const leaves = (/** @type {string[]} */ ...names) =>
  Object.fromEntries(names.map((name) => [name, marker(name)]));
const refused = (/** @type {string} */ load) => `try { ${load}; } catch {}\n`;

/** The files that run when a caller loads `probe`, according to Node.
 * @param {string} root @param {"import" | "require"} loader */
async function nodeLoads(root, loader) {
  const load = loader === "import" ? 'await import("probe")' : 'require("probe")';
  const program = `${load}; process.on("exit", () => console.log(JSON.stringify(globalThis.loaded ?? [])))`;
  const type = loader === "import" ? "module" : "commonjs";
  const args = [`--input-type=${type}`, "-e", program];
  const { code, stdout, stderr } = await run(process.execPath, args, { cwd: root });
  assert.equal(code, 0, stderr);
  return /** @type {string[]} */ (JSON.parse(stdout)).sort();
}

/** @param {import("../src/types.d.ts").LookupResult} result @param {"types" | "runtime"} [wanted] */
const evidenceFiles = (result, wanted = "runtime") =>
  result.status === "missing"
    ? []
    : [
        ...new Set(
          expect(result, "evidence")
            .snippets.filter(({ kind }) => kind === wanted)
            .map(({ path }) => path),
        ),
      ].sort();

/** Each file that is not a leaf omits the word the test looks up.
 * @type {[string, Tree, object?][]} */
const cases = [
  [
    "a directory's own main",
    {
      "index.js": 'require("./lib");\n',
      "lib/package.json": { main: "./active.js" },
      ...leaves("lib/active.js", "lib/index.js"),
    },
  ],
  [
    "a directory's main that names no file",
    {
      "index.js": 'require("./lib");\n',
      "lib/package.json": { main: "./gone" },
      ...leaves("lib/index.js"),
    },
  ],
  [
    "a directory's main with a trailing slash",
    {
      "index.js": 'require("./lib");\n',
      "lib/package.json": { main: "./a/" },
      ...leaves("lib/a.js", "lib/a/index.js"),
    },
  ],
  [
    "a directory's exports, which a path ignores",
    {
      "index.js": 'require("./lib");\n',
      "lib/package.json": { exports: "./other.js" },
      ...leaves("lib/other.js", "lib/index.js"),
    },
  ],
  [
    "extensions that require() does not try",
    {
      "index.js": 'require("./lib");\n',
      ...leaves("lib.cjs", "lib.mjs", "lib.ts", "lib/index.js"),
    },
  ],
  [
    "a file beside a directory",
    { "index.js": 'require("./lib");\n', ...leaves("lib.js", "lib/index.js") },
  ],
  ["a trailing slash", { "index.js": 'require("./lib/");\n', ...leaves("lib.js", "lib/index.js") }],
  [
    "the current directory",
    {
      "index.js": 'require("./lib/x");\n',
      "lib/x.js": 'require(".");\n',
      ...leaves("lib.js", "lib/index.js"),
    },
  ],
  [
    "a path that ends in a dot",
    {
      "index.js": 'require("./lib/x");\n',
      "lib/x.js": 'require("../lib/.");\n',
      ...leaves("lib.js", "lib/index.js"),
    },
  ],
  [
    "the package root, by main and not by exports",
    {
      "entry.js": 'require("./lib/x");\n',
      "lib/x.js": 'require("..");\n',
      ...leaves("main.js", "index.js"),
    },
    { main: "./main.js", exports: "./entry.js" },
  ],
  [
    "require() of a directory without an index Node reads",
    { "index.js": refused('require("./lib")'), ...leaves("lib/index.cjs", "lib/index.mjs") },
  ],
  [
    "import() of a path without its extension",
    { "index.js": 'import("./lib").catch(() => {});\n', ...leaves("lib.js", "lib/index.js") },
  ],
  [
    "import() of a directory",
    {
      "index.js": 'import("./lib/index.js");\nimport("./other").catch(() => {});\n',
      ...leaves("lib/index.js", "other/index.js"),
    },
  ],
  [
    "a # target without its extension",
    { "index.js": refused('require("#lib")'), ...leaves("lib.js", "lib/index.js") },
    { imports: { "#lib": "./lib" } },
  ],
  [
    "a # name in a nested package.json",
    {
      "index.js": 'require("./lib");\n',
      "lib/package.json": { imports: { "#impl": "./impl.js" } },
      "lib/index.js": 'require("#impl");\n',
      ...leaves("impl.js", "lib/impl.js"),
    },
    { imports: { "#impl": "./impl.js" } },
  ],
  [
    "a # name that the nearest package.json lacks",
    {
      "index.js": 'require("./lib");\n',
      "lib/package.json": { type: "commonjs" },
      "lib/index.js": refused('require("#impl")'),
      ...leaves("impl.js"),
    },
    { imports: { "#impl": "./impl.js" } },
  ],
  [
    "import() of the package's own extensionless subpath",
    { "index.js": 'import("probe/lib").catch(() => {});\n', ...leaves("lib.js") },
  ],
  [
    "a reference comment",
    {
      "index.js": `/// <reference path="./other.js" />\n${marker("index.js")}`,
      ...leaves("other.js"),
    },
  ],
  [
    "a native addon that hides a directory",
    { "index.js": refused('require("./lib")'), "lib.node": "", ...leaves("lib/index.js") },
  ],
  ["a package main with a trailing slash", leaves("lib/index.js"), { main: "./lib/" }],
];

for (const [name, entry, manifest] of cases) {
  test(`${name}: runtime evidence is what Node loads, installed or published`, async () => {
    const files = { "package.json": { name: "probe", version: "1.2.3", ...manifest }, ...entry };
    const root = tree({ "package.json": {}, ...under("node_modules/probe", files) });
    const { fetch } = registry(files);
    for (const loader of /** @type {const} */ (["import", "require"])) {
      const loaded = await nodeLoads(root, loader);
      const extra = { conditions: [loader, "node", "module-sync"], tokens: 20000 };
      for (const [origin, result] of /** @type {const} */ ([
        ["installed", await ask("probe", root, "loaded", extra)],
        [
          "published",
          await ask("probe", tree({}), "loaded", { ...extra, version: "1.2.3" }, { fetch }),
        ],
      ])) {
        assert.deepEqual(evidenceFiles(result), loaded, `${origin}, ${loader} caller`);
      }
    }
  });
}

const declared = "export declare const loaded: 1;\n";
const declarations = (/** @type {string[]} */ ...names) =>
  Object.fromEntries(names.map((name) => [name, declared]));
const star = (/** @type {string} */ id) => `export * from "${id}";\n`;
const main = {
  "lib/package.json": { main: "./active.js" },
  "lib/active.js": "",
  "lib/index.js": "",
};

/** @type {[string, Tree, object?][]} */
const declarationCases = [
  [
    "a directory's main beside an unused source file",
    { "index.d.ts": star("./lib"), ...main, ...declarations("lib/active.d.ts", "lib/index.ts") },
  ],
  [
    "a directory's main that has no declarations",
    { "index.d.ts": star("./lib"), ...main, ...declarations("lib/index.ts") },
  ],
  [
    "a directory's types field",
    {
      "index.d.ts": star("./lib"),
      "lib/package.json": { main: "./active.js", types: "./types.d.ts" },
      ...declarations("lib/types.d.ts", "lib/active.d.ts", "lib/index.d.ts"),
    },
  ],
  [
    "a directory's main that names no file",
    {
      "index.d.ts": star("./lib"),
      "lib/package.json": { main: "./gone.js" },
      ...declarations("lib/index.d.ts"),
    },
  ],
  [
    "a declaration file beside a directory",
    { "index.d.ts": star("./lib"), ...main, ...declarations("lib.d.ts", "lib/active.d.ts") },
  ],
  [
    "the current directory",
    {
      "index.d.ts": star("./lib/x"),
      "lib/x.d.ts": star("."),
      ...declarations("lib.d.ts", "lib/index.d.ts"),
    },
  ],
  [
    "a # name in a nested package.json",
    {
      "index.d.ts": star("./lib"),
      "lib/package.json": { imports: { "#impl": "./impl.js" } },
      "lib/index.d.ts": star("#impl"),
      ...declarations("impl.d.ts", "lib/impl.d.ts"),
    },
    { imports: { "#impl": "./impl.js" } },
  ],
  [
    "an untyped file beside a directory",
    {
      "index.d.ts": star("./lib"),
      "lib.js": "",
      "lib/package.json": { types: "active.d.ts" },
      ...declarations("lib/active.d.ts"),
    },
  ],
  [
    "a directory's types field that names a missing file beside an untyped one",
    {
      "index.d.ts": star("./lib"),
      "lib/package.json": { types: "active.d.ts" },
      "lib/active.js": "",
      ...declarations("lib/index.tsx"),
    },
  ],
  [
    "an untyped file beside a declaration file named after its extension",
    { "index.d.ts": star("./lib.js"), "lib.js": "", ...declarations("lib.js.d.ts") },
  ],
  [
    "a .js path with source and declaration files",
    { "index.d.ts": star("./lib.js"), ...declarations("lib.ts", "lib.tsx", "lib.d.ts") },
  ],
  [
    "a .jsx path with source and declaration files",
    { "index.d.ts": star("./lib.jsx"), ...declarations("lib.ts", "lib.tsx", "lib.d.ts") },
  ],
  [
    "a .mjs path, which never names a .tsx file",
    { "index.d.ts": star("./lib.mjs"), ...declarations("lib.tsx") },
  ],
  [
    "a directory's index with source and declaration files",
    { "index.d.ts": star("./lib"), ...declarations("lib/index.ts", "lib/index.d.ts") },
  ],
];

/** The files of `probe` that TypeScript loads for a caller. @param {string} root @param {string} [caller] */
async function typescriptLoads(root, caller = "caller.cts") {
  const { stdout } = await run(
    path.join(repo, "node_modules/.bin/tsc"),
    [
      "--noEmit",
      "--listFilesOnly",
      "--module",
      "nodenext",
      "--jsx",
      "preserve",
      "--types",
      "",
      caller,
    ],
    { cwd: root },
  );
  const prefix = `${root}/node_modules/probe/`;
  return stdout
    .split("\n")
    .filter((file) => file.startsWith(prefix))
    .map((file) => file.slice(prefix.length));
}

for (const [name, entry, manifest] of declarationCases) {
  test(`${name}: declaration evidence is what TypeScript loads, installed or published`, async () => {
    const files = {
      "package.json": { name: "probe", version: "1.2.3", types: "./index.d.ts", ...manifest },
      ...entry,
    };
    const root = tree({
      "package.json": {},
      "caller.cts": 'export type * from "probe";\n',
      ...under("node_modules/probe", files),
    });
    const loaded = await typescriptLoads(root);
    assert.ok(loaded.includes("index.d.ts"));
    const expected = loaded.filter((file) => entry[file] === declared).sort();
    const { fetch } = registry(files);
    const extra = { conditions: ["require", "node", "module-sync"], tokens: 20000 };
    for (const [origin, result] of /** @type {const} */ ([
      ["installed", await ask("probe", root, "loaded", extra)],
      [
        "published",
        await ask("probe", tree({}), "loaded", { ...extra, version: "1.2.3" }, { fetch }),
      ],
    ])) {
      const ours = evidenceFiles(result, "types").filter((file) => entry[file] === declared);
      assert.deepEqual(ours, expected, origin);
    }
  });
}

const sibling = { "lib.js": "", "lib/active.js": "", "lib/index.js": "" };

/** @type {[string, Tree][]} */
const subpathCases = [
  [
    "a source file beside a declaration file and a directory",
    {
      ...sibling,
      "lib/package.json": { types: "active.d.ts" },
      ...declarations("lib.ts", "lib.d.ts", "lib/active.d.ts"),
    },
  ],
  [
    "a declaration file beside a directory with a types field",
    {
      ...sibling,
      "lib/package.json": { types: "active.d.ts" },
      ...declarations("lib.d.ts", "lib/active.d.ts"),
    },
  ],
  [
    "a declaration file beside a directory with a main",
    { ...sibling, ...main, ...declarations("lib.d.ts", "lib/active.d.ts") },
  ],
  [
    "a declaration file beside a directory with an index",
    { ...sibling, "lib/package.json": {}, ...declarations("lib.d.ts", "lib/index.d.ts") },
  ],
  [
    "a directory's types field",
    {
      "lib/package.json": { main: "./active.js", types: "./types.d.ts" },
      "lib/active.js": "",
      ...declarations("lib/types.d.ts", "lib/active.d.ts", "lib/index.d.ts"),
    },
  ],
  [
    "a directory's main that has no declarations, beside an index that does",
    { ...main, ...declarations("lib/index.d.ts") },
  ],
  [
    "a directory's types field beside an untyped file",
    {
      ...sibling,
      "lib/package.json": { types: "active.d.ts" },
      ...declarations("lib/active.d.ts"),
    },
  ],
  [
    "a source file beside a directory whose main is a declaration file",
    {
      "lib/package.json": { main: "./active.d.ts" },
      ...declarations("lib.tsx", "lib/active.d.ts"),
    },
  ],
];

for (const [name, entry] of subpathCases) {
  test(`${name}: a subpath's declarations are what TypeScript loads, installed, published or cached`, async () => {
    const files = { "package.json": { name: "probe", version: "1.2.3" }, ...entry };
    const root = tree({
      "package.json": {},
      "caller.cts": 'export type * from "probe/lib";\n',
      ...under("node_modules/probe", files),
    });
    const expected = (await typescriptLoads(root)).filter((file) => entry[file] === declared);
    assert.equal(expected.length, 1);
    const { fetch } = registry(files);
    const extra = { conditions: ["require", "node", "module-sync"], tokens: 20000 };
    const published = { ...extra, version: "1.2.3" };
    const options = { fetch, cacheDir: tree({}) };
    for (const [origin, cache, result] of /** @type {const} */ ([
      ["installed", "bypass", await ask("probe/lib", root, "loaded", extra)],
      ["published", "miss", await ask("probe/lib", tree({}), "loaded", published, options)],
      ["cached", "hit", await ask("probe/lib", tree({}), "loaded", published, options)],
    ])) {
      assert.deepEqual(evidenceFiles(result, "types"), expected, origin);
      assert.equal(expect(result, "evidence").freshness.cache, cache);
    }
  });
}

const mixed = { "lib.js": "", ...declarations("lib.js.ts", "lib.js.d.ts", "lib/index.d.ts") };
const typed = { types: "./index.d.ts" };

/** What each kind of reference may try. Every case that finds nothing sits beside one that does.
 * @type {[string, string, Tree, object?][]} */
const fallbackCases = [
  [
    "an exports target beside a name TypeScript never adds to",
    "probe",
    mixed,
    { exports: "./lib.js" },
  ],
  [
    "an exports target with source and declaration files",
    "probe",
    { ...mixed, ...declarations("lib.ts", "lib.d.ts") },
    { exports: "./lib.js" },
  ],
  [
    "an exports target without an extension",
    "probe",
    declarations("lib.d.ts"),
    { exports: "./lib" },
  ],
  [
    "an exports target that names a missing declaration file",
    "probe",
    declarations("lib.ts"),
    { exports: "./lib.d.ts" },
  ],
  [
    "an exports target that names a declaration file beside its source",
    "probe",
    declarations("lib.ts", "lib.d.ts"),
    { exports: "./lib.d.ts" },
  ],
  [
    "a # target beside a name TypeScript never adds to",
    "probe",
    { "index.d.ts": star("#lib"), ...mixed },
    { ...typed, imports: { "#lib": "./lib.js" } },
  ],
  [
    "a # target with a declaration file",
    "probe",
    { "index.d.ts": star("#lib"), ...mixed, ...declarations("lib.d.ts") },
    { ...typed, imports: { "#lib": "./lib.js" } },
  ],
  ["a subpath with an extension", "probe/lib.js", mixed],
  [
    "a subpath with an extension and a declaration file",
    "probe/lib.js",
    { ...mixed, ...declarations("lib.d.ts") },
  ],
  [
    "a directory's types field that names a missing file beside its source",
    "probe/lib",
    {
      "lib/package.json": { types: "./active.d.ts" },
      ...declarations("lib/active.ts", "lib/index.d.ts"),
    },
  ],
  [
    "a directory's types field that names a declaration file beside its source",
    "probe/lib",
    {
      "lib/package.json": { types: "./active.d.ts" },
      ...declarations("lib/active.ts", "lib/active.d.ts"),
    },
  ],
  [
    "a types field that names a missing file beside a typed main",
    "probe",
    { "main.js": "", ...declarations("main.d.ts", "index.d.ts") },
    { types: "./gone.d.ts", main: "./main.js" },
  ],
  [
    "a module package's types field without an extension",
    "probe",
    declarations("lib.d.ts", "index.d.ts"),
    { type: "module", types: "./lib" },
  ],
  [
    "a module's path without an extension",
    "probe",
    { "index.d.mts": star("./lib"), ...declarations("lib.d.ts", "lib/index.d.ts") },
    { types: "./index.d.mts" },
  ],
  [
    "a module's path with an extension",
    "probe",
    { "index.d.mts": star("./lib.js"), ...declarations("lib.d.ts", "lib.js.d.ts") },
    { types: "./index.d.mts" },
  ],
  [
    "a path without an extension in a module package",
    "probe",
    { "index.d.ts": star("./lib"), ...declarations("lib.d.ts") },
    { ...typed, type: "module" },
  ],
  [
    "a module's require of a path without an extension",
    "probe",
    {
      "index.d.mts": 'import lib = require("./lib");\nexport { lib };\n',
      ...declarations("lib.d.ts"),
    },
    { types: "./index.d.mts" },
  ],
  [
    "a module's own package name without an extension",
    "probe",
    { "index.d.mts": star("probe/lib"), ...declarations("lib.d.ts") },
    { types: "./index.d.mts" },
  ],
  [
    "a reference comment that names a missing file",
    "probe",
    {
      "index.d.ts": '/// <reference path="./lib.ts" />\n/// <reference path="./a.js" />\n',
      ...declarations("lib.d.ts", "a.d.ts"),
    },
    typed,
  ],
  [
    "a reference comment without an extension",
    "probe",
    { "index.d.ts": '/// <reference path="./lib" />\n', ...declarations("lib.ts", "lib.d.ts") },
    typed,
  ],
  [
    "a TypeScript main beside a types field",
    "probe",
    declarations("lib.ts", "api.d.ts"),
    { main: "./lib.ts", types: "./api.d.ts" },
  ],
  [
    "an exports map with a TypeScript default beside its types",
    "probe",
    declarations("lib.ts", "api.d.ts"),
    { exports: { types: "./api.d.ts", default: "./lib.ts" } },
  ],
  ["a TypeScript main alone", "probe", declarations("lib.ts"), { main: "./lib.ts" }],
  ["a TypeScript exports target alone", "probe", declarations("lib.tsx"), { exports: "./lib.tsx" }],
  [
    "a types field that names a missing file beside a TypeScript main",
    "probe",
    declarations("lib.ts"),
    { main: "./lib.ts", types: "./gone.d.ts" },
  ],
  [
    "a typings field beside a types field",
    "probe",
    declarations("old.d.ts", "new.d.ts"),
    { typings: "./old.d.ts", types: "./new.d.ts" },
  ],
  [
    "a typings field that names a missing file beside a types field",
    "probe",
    declarations("new.d.ts", "index.d.ts"),
    { typings: "./gone.d.ts", types: "./new.d.ts" },
  ],
  [
    "a directory's typings field beside its types field",
    "probe/lib",
    {
      "lib/package.json": { typings: "./old.d.ts", types: "./new.d.ts" },
      ...declarations("lib/old.d.ts", "lib/new.d.ts"),
    },
  ],
  [
    "a typings field beside a types field in a directory that a path names",
    "probe",
    {
      "index.d.ts": star("./lib"),
      "lib/package.json": { typings: "./old.d.ts", types: "./new.d.ts" },
      ...declarations("lib/old.d.ts", "lib/new.d.ts"),
    },
    typed,
  ],
];

for (const [name, specifier, entry, manifest] of fallbackCases) {
  test(`${name}: declarations are only what TypeScript loads, installed, published or cached`, async () => {
    const files = { "package.json": { name: "probe", version: "1.2.3", ...manifest }, ...entry };
    const { fetch } = registry(files);
    for (const [loader, caller] of [
      ["require", "caller.cts"],
      ["import", "caller.mts"],
    ]) {
      const root = tree({
        "package.json": {},
        [String(caller)]: `export type * from "${specifier}";\n`,
        ...under("node_modules/probe", files),
      });
      const loaded = await typescriptLoads(root, caller);
      const expected = loaded.filter((file) => entry[file] === declared).sort();
      const extra = { conditions: [String(loader), "node", "module-sync"], tokens: 20000 };
      const published = { ...extra, version: "1.2.3" };
      const options = { fetch, cacheDir: tree({}) };
      for (const [origin, result] of /** @type {const} */ ([
        ["installed", await ask(specifier, root, "loaded", extra)],
        ["published", await ask(specifier, tree({}), "loaded", published, options)],
        ["cached", await ask(specifier, tree({}), "loaded", published, options)],
      ])) {
        const ours = evidenceFiles(result, "types").filter((file) => entry[file] === declared);
        assert.deepEqual(ours, expected, `${origin}, ${loader} caller`);
      }
    }
  });
}

const source =
  "export type Phantom = 1;\nexport const correct: number = 1;\nexport const twice = correct * 2;\n";
const api = { "api.d.ts": "export declare const correct: number;\n" };
const explicit = { main: "./lib.ts", types: "./api.d.ts" };

/** Whether a caller can import the type `Phantom`, and the runtime lines quoted for `correct`.
 * @type {[string, Tree, object, { phantom: boolean, runtime: string[] }][]} */
const erasedCases = [
  [
    "a TypeScript main beside a types field",
    { "lib.ts": source, ...api },
    explicit,
    { phantom: false, runtime: ["lib.ts:3-3"] },
  ],
  [
    "an exports map with a TypeScript default beside its types",
    { "lib.ts": source, ...api },
    { exports: { types: "./api.d.ts", default: "./lib.ts" } },
    { phantom: false, runtime: ["lib.ts:3-3"] },
  ],
  [
    "a TypeScript file that only a runtime file names",
    { "lib.ts": 'export * from "./impl.ts";\n', "impl.ts": source, ...api },
    explicit,
    { phantom: false, runtime: ["impl.ts:3-3"] },
  ],
  [
    "a TypeScript file that only an erased import names",
    {
      "lib.ts":
        'import type { Phantom } from "./impl.ts";\nexport const correct: Phantom = 1;\nexport const twice = correct * 2;\n',
      "impl.ts": source,
      ...api,
    },
    explicit,
    { phantom: false, runtime: ["lib.ts:3-3"] },
  ],
  [
    "erased lines between lines that Node keeps",
    {
      "lib.ts": [
        'import { type Phantom, helper } from "./impl.ts";',
        "export const before = () => correct;",
        "export const correct: number = helper();",
        "// The correct value, doubled.",
        "export const twice = correct * 2;",
        "",
        "/**",
        " * Phantom describes correct.",
        " */",
        "export interface Shape {",
        "  correct: Phantom;",
        "}",
        "export const last = correct;",
        "",
      ].join("\n"),
      "impl.ts": "export type Phantom = 1;\nexport const helper = () => 1; // correct\n",
      ...api,
    },
    explicit,
    { phantom: false, runtime: ["impl.ts:2-2", "lib.ts:13-13", "lib.ts:2-2", "lib.ts:4-5"] },
  ],
  [
    "TypeScript that Node cannot erase",
    { "lib.ts": `${source}export enum Kind { A }\n`, ...api },
    explicit,
    { phantom: false, runtime: [] },
  ],
  [
    "a TypeScript main without a types field",
    { "lib.ts": source },
    { main: "./lib.ts" },
    { phantom: true, runtime: [] },
  ],
];

for (const [name, entry, manifest, { phantom, runtime }] of erasedCases) {
  test(`${name}: a type is quoted only where a caller can import it, installed, published or cached`, async () => {
    /** @type {Tree} */
    const files = {
      "package.json": { name: "probe", version: "1.2.3", type: "module", ...manifest },
      ...entry,
    };
    const root = tree({
      "package.json": {},
      "caller.mts": 'import type { Phantom } from "probe";\nexport type A = Phantom;\n',
      ...under("node_modules/probe", files),
    });
    const { code, stdout } = await run(
      path.join(repo, "node_modules/.bin/tsc"),
      [
        "--noEmit",
        "--module",
        "nodenext",
        "--allowImportingTsExtensions",
        "--types",
        "",
        "caller.mts",
      ],
      { cwd: root },
    );
    assert.ok(phantom ? code === 0 : stdout.includes("error TS2305"), stdout);

    const { fetch } = registry(files);
    const published = { version: "1.2.3" };
    const options = { fetch, cacheDir: tree({}) };
    for (const [origin, lookUp] of /** @type {const} */ ([
      ["installed", (/** @type {string} */ query) => ask("probe", root, query)],
      [
        "published",
        (/** @type {string} */ query) => ask("probe", tree({}), query, published, options),
      ],
      [
        "cached",
        (/** @type {string} */ query) => ask("probe", tree({}), query, published, options),
      ],
    ])) {
      assert.equal((await lookUp("Phantom")).status, phantom ? "evidence" : "missing", origin);
      const correct = expect(await lookUp("correct"), "evidence");
      for (const { path: file, startLine, endLine, text } of correct.snippets) {
        const lines = String(files[file]).split("\n");
        assert.equal(text, lines.slice(startLine - 1, endLine).join("\n"), `${origin} ${file}`);
      }
      const quoted = correct.snippets
        .filter(({ kind }) => kind === "runtime")
        .map(({ path: file, startLine, endLine }) => `${file}:${startLine}-${endLine}`);
      assert.deepEqual(quoted.sort(), runtime, origin);
      assert.ok(phantom || !correct.snippets.some(({ text }) => text.includes("Phantom")), origin);
    }
  });
}
