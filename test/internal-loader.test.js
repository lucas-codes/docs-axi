import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, registry, repo, run, tree, under } from "./fixture.js";

/** @typedef {import("./fixture.js").Tree} Tree */

const marker = (/** @type {string} */ name) =>
  `globalThis.loaded = [globalThis.loaded, "${name}"];\n`;
const leaves = (/** @type {string[]} */ ...names) =>
  Object.fromEntries(names.map((name) => [name, marker(name)]));
const split = { import: "./import.mjs", require: "./require.cjs" };
const branches = leaves("import.mjs", "require.cjs", "custom.mjs", "custom.cjs");

/** @param {Tree} files @param {object} manifest */
const probe = (files, manifest) => ({
  "package.json": { name: "probe", version: "1.2.3", ...manifest },
  ...files,
});

/** The marked files Node runs when a caller loads `probe`.
 * @param {string} root @param {"import" | "require"} loader @param {string[]} custom */
async function nodeLoads(root, loader, custom) {
  const flags = custom.map((condition) => `--conditions=${condition}`);
  const program = `${loader === "import" ? 'await import("probe")' : 'require("probe")'};
    process.on("exit", () => console.log(JSON.stringify(globalThis.loaded.flat(Infinity).filter(Boolean))))`;
  const type = loader === "import" ? "module" : "commonjs";
  const args = [...flags, `--input-type=${type}`, "-e", program];
  const { code, stdout, stderr } = await run(process.execPath, args, { cwd: root });
  assert.equal(code, 0, stderr);
  return /** @type {string[]} */ (JSON.parse(stdout)).sort();
}

/** @param {import("../src/types.d.ts").LookupResult} result @param {"types" | "runtime"} kind */
const found = (result, kind) =>
  [
    ...new Set(
      expect(result, "evidence")
        .snippets.filter((snippet) => snippet.scope === "entry" && snippet.kind === kind)
        .map((snippet) => snippet.path),
    ),
  ].sort();

const imports = { "#impl": split };
const selfExports = (/** @type {string} */ entry) => ({ ".": entry, "./impl": split });

/** @type {[string, Tree, object, ("import" | "require")[], string[]][]} */
const cases = [
  [
    "require() in CommonJS",
    { "index.cjs": 'require("#impl");\n' },
    { exports: "./index.cjs", imports },
    ["import", "require"],
    [],
  ],
  [
    "import() in CommonJS",
    { "index.cjs": 'import("#impl");\n' },
    { exports: "./index.cjs", imports },
    ["import", "require"],
    [],
  ],
  [
    "a property read from import() in CommonJS",
    { "index.cjs": 'import("#impl").name;\n' },
    { exports: "./index.cjs", imports },
    ["import", "require"],
    [],
  ],
  [
    "a static import in a module",
    { "index.mjs": 'import "#impl";\n' },
    { exports: "./index.mjs", imports },
    ["import", "require"],
    [],
  ],
  [
    "createRequire in a module",
    {
      "index.mjs":
        'import { createRequire } from "node:module";\nconst require = createRequire(import.meta.url);\nrequire("#impl");\n',
    },
    { exports: "./index.mjs", imports },
    ["import"],
    [],
  ],
  [
    "both loaders in one file",
    {
      "index.cjs": 'require("#a");\nimport("#b");\n',
      ...leaves("a.mjs", "a.cjs", "b.mjs", "b.cjs"),
    },
    {
      exports: "./index.cjs",
      imports: {
        "#a": { import: "./a.mjs", require: "./a.cjs" },
        "#b": { import: "./b.mjs", require: "./b.cjs" },
      },
    },
    ["import", "require"],
    [],
  ],
  [
    "both loaders for one name",
    { "index.cjs": 'require("#impl");\nimport("#impl");\n' },
    { exports: "./index.cjs", imports },
    ["import", "require"],
    [],
  ],
  [
    "a module reached through CommonJS",
    { "index.cjs": 'require("./middle.mjs");\n', "middle.mjs": 'import "#impl";\n' },
    { exports: "./index.cjs", imports },
    ["import", "require"],
    [],
  ],
  [
    "a self export from require()",
    { "index.cjs": 'require("probe/impl");\n' },
    { exports: selfExports("./index.cjs") },
    ["import", "require"],
    [],
  ],
  [
    "a self export from import()",
    { "index.cjs": 'import("probe/impl");\n' },
    { exports: selfExports("./index.cjs") },
    ["import", "require"],
    [],
  ],
  [
    "a custom condition",
    { "index.cjs": 'require("#impl");\n' },
    {
      exports: "./index.cjs",
      imports: {
        "#impl": { custom: { import: "./custom.mjs", require: "./custom.cjs" }, default: split },
      },
    },
    ["import", "require"],
    ["custom"],
  ],
];

for (const [name, entry, manifest, loaders, custom] of cases) {
  test(`${name} reaches the files Node loads, installed or published`, async () => {
    const files = probe({ ...branches, ...entry }, manifest);
    const root = tree({ "package.json": {}, ...under("node_modules/probe", files) });
    const { fetch } = registry(files);
    for (const loader of loaders) {
      const loaded = await nodeLoads(root, loader, custom);
      const extra = { conditions: [...custom, loader, "node", "module-sync"], tokens: 20000 };
      for (const result of [
        await ask("probe", root, "loaded", extra),
        await ask("probe", tree({}), "loaded", { ...extra, version: "1.2.3" }, { fetch }),
      ]) {
        assert.deepEqual(found(result, "runtime"), loaded, `${loader} caller`);
      }
    }
  });
}

test("a caller that names no loader still gets the one each reference uses", async () => {
  const files = probe(
    { ...branches, "index.cjs": 'require("#impl");\n' },
    { exports: "./index.cjs", imports },
  );
  const root = tree(under("node_modules/probe", files));
  const result = await ask("probe", root, "loaded", { conditions: ["node"] });
  assert.deepEqual(found(result, "runtime"), ["require.cjs"]);
});

test("a type import and a runtime import() in one TypeScript file each keep their loader", async () => {
  const files = probe(
    {
      ...leaves("a.d.mts", "a.d.cts", "b.d.mts", "b.d.cts"),
      "index.cts": 'type A = import("#a").A\nexport const b = import("#b");\n',
    },
    {
      exports: "./index.cts",
      imports: {
        "#a": { import: "./a.d.mts", require: "./a.d.cts" },
        "#b": { import: "./b.d.mts", require: "./b.d.cts" },
      },
    },
  );
  const result = await ask("probe", tree(under("node_modules/probe", files)), "loaded");
  const reached = found(result, "types").filter((file) => file !== "index.cts");
  assert.deepEqual(reached, ["a.d.cts", "b.d.mts"]);
});

test("declarations and TypeScript sources reach the files TypeScript loads for either caller", async () => {
  const types = { types: { import: "./import.d.mts", require: "./require.d.cts" } };
  const declared = {
    "import.d.mts": "export interface Loaded { from: 'import' }\n",
    "require.d.cts": "export interface Loaded { from: 'require' }\n",
  };
  const withMode = (/** @type {string} */ mode) => `with { "resolution-mode": "${mode}" }`;
  for (const [entry, source, type] of /** @type {[string, string, string?][]} */ ([
    ["index.d.cts", 'export * from "#impl";\n'],
    ["index.d.mts", 'export * from "#impl";\n'],
    ["index.d.ts", 'export * from "#impl";\n'],
    ["index.d.ts", 'export * from "#impl";\n', "module"],
    ["index.cts", 'export * from "#impl";\n'],
    ["index.cts", 'export const a = import("#impl");\n'],
    ["index.mts", 'export * from "#impl";\n'],
    ["index.ts", 'export * from "#impl";\n'],
    ["index.ts", 'export * from "#impl";\n', "module"],
    ["index.tsx", 'export * from "#impl";\n'],
    ["index.ts", 'export const a = import("#impl");\n'],
    ["index.ts", 'export const a = import("#impl").then((impl) => impl);\n'],
    ["index.cts", 'export const a = import("#impl").toString();\n'],
    ["index.cts", 'export const a = import("#impl").then<unknown>((impl) => impl);\n'],
    ["index.cts", 'export type A = import("#impl").Loaded;\n'],
    ["index.ts", 'export const a = (b: import("#impl").Loaded) => b;\n'],
    ["index.cts", 'export type A = typeof import("#impl");\n'],
    ["index.mts", 'export type A = import("#impl").Loaded;\n'],
    [
      "index.cts",
      `export type A = import("#impl", { ${withMode("import").replace("with", "with:")} }).Loaded;\n`,
    ],
    ["lib/index.d.ts", 'export * from "probe/impl";\n', "module"],
    ["index.d.cts", 'export * from "probe/impl";\n'],
    ["index.d.cts", 'export type A = import("#impl").Loaded;\n'],
    ["index.d.mts", 'import impl = require("#impl");\nexport type A = impl.Loaded;\n'],
    ["index.d.cts", `export type { Loaded } from "#impl" ${withMode("import")};\n`],
    ["index.d.mts", `export type { Loaded } from "#impl" ${withMode("require")};\n`],
    [
      "index.d.cts",
      `export type A = import("#impl", { ${withMode("import").replace("with", "with:")} }).Loaded;\n`,
    ],
  ])) {
    const files = probe(
      {
        ...declared,
        [entry]: source,
        ...(entry.startsWith("lib/") && { "lib/package.json": { type: "commonjs" } }),
      },
      {
        type,
        exports: { ".": `./${entry}`, "./impl": types },
        imports: { "#impl": types },
      },
    );
    for (const [loader, caller] of /** @type {const} */ ([
      ["import", "caller.mts"],
      ["require", "caller.cts"],
    ])) {
      const root = tree({
        "package.json": {},
        [caller]: 'export type * from "probe";\n',
        ...under("node_modules/probe", files),
      });
      const { code, stdout } = await run(
        path.join(repo, "node_modules/.bin/tsc"),
        [
          "--noEmit",
          "--listFiles",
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
      const label = `${loader} caller, ${type} ${entry}: ${source}`;
      assert.equal(code, 0, `${label}${stdout}`);
      const loaded = stdout
        .split("\n")
        .filter((file) => /probe\/(?:import|require)\.d/.test(file))
        .map((file) => path.basename(file));
      assert.equal(loaded.length, 1, label);
      const conditions = [loader, "node", "module-sync"];
      const result = await ask("probe", root, "from", { conditions, tokens: 20000 });
      const ours = found(result, "types").filter((file) => file !== entry);
      assert.deepEqual(ours, loaded, label);
    }
  }
});
