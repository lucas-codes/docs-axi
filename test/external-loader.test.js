import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, repo, run, tree, under } from "./fixture.js";

/** @typedef {import("./fixture.js").Tree} Tree */

const builds = {
  Esm: "esm.d.mts",
  Cjs: "cjs.d.cts",
  CustomEsm: "custom.d.mts",
  CustomCjs: "custom.d.cts",
};
const plain = { import: "./esm.d.mts", require: "./cjs.d.cts" };
const core = {
  "package.json": {
    name: "core",
    version: "9.0.0",
    exports: {
      ".": {
        custom: { import: "./custom.d.mts", require: "./custom.d.cts" },
        ...plain,
      },
      "./sub": plain,
    },
  },
  ...Object.fromEntries(
    Object.entries(builds).map(([name, file]) => [
      file,
      `export declare class ${name} {\n  from${name}(): void;\n}\n`,
    ]),
  ),
};

const star = 'export * from "core";\n';
const mode = (/** @type {string} */ loader) => `with { "resolution-mode": "${loader}" }`;

/** The first file is the entry. @type {[string, Tree, { type?: string, custom?: boolean }?][]} */
const cases = [
  ["a .d.cts star", { "index.d.cts": star }],
  ["a .d.mts star", { "index.d.mts": star }],
  ["a .d.ts star in a CommonJS package", { "index.d.ts": star }],
  ["a .d.ts star in a module package", { "index.d.ts": star }, { type: "module" }],
  ["a star of a subpath", { "index.d.cts": 'export * from "core/sub";\n' }],
  [
    "a star in a .d.cts file behind a .d.mts entry",
    { "index.d.mts": 'export * from "./inner.cjs";\n', "inner.d.cts": star },
  ],
  [
    "a star in a .d.mts file behind a .d.cts entry",
    { "index.d.cts": 'export * from "./inner.mjs";\n', "inner.d.mts": star },
  ],
  [
    "a star under a nested package.json",
    {
      "index.d.ts": 'export * from "./lib/index.js";\n',
      "lib/index.d.ts": star,
      "lib/package.json": { type: "commonjs" },
    },
    { type: "module" },
  ],
  [
    "both loaders for one name",
    {
      "index.d.mts": 'export * from "./a.cjs";\nexport * from "./b.mjs";\n',
      "a.d.cts": star,
      "b.d.mts": star,
    },
  ],
  ["a named re-export", { "index.d.cts": 'export { Cjs } from "core";\n' }],
  ["an imported name", { "index.d.cts": 'import { Cjs } from "core";\nexport { Cjs };\n' }],
  ["an import mode on a star", { "index.d.cts": `export type * from "core" ${mode("import")};\n` }],
  [
    "a require mode on a star",
    { "index.d.mts": `export type * from "core" ${mode("require")};\n` },
  ],
  [
    "an import mode on a named re-export",
    { "index.d.cts": `export type { Esm } from "core" ${mode("import")};\n` },
  ],
  [
    "a require mode on an imported name",
    {
      "index.d.mts": `import type { Cjs } from "core" ${mode("require")};\nexport type { Cjs };\n`,
    },
  ],
  [
    "both modes in one file",
    {
      "index.d.cts": `export type { Esm } from "core" ${mode("import")};\nexport type { Cjs } from "core" ${mode("require")};\n`,
    },
  ],
  [
    "a mode on a file of the same package",
    {
      "index.d.cts": `export type * from "#inner" ${mode("import")};\n`,
      "inner.d.mts": star,
      "inner.d.cts": star,
    },
  ],
  ["a custom condition from .d.cts", { "index.d.cts": star }, { custom: true }],
  ["a custom condition from .d.mts", { "index.d.mts": star }, { custom: true }],
];

for (const [name, files, { type, custom } = {}] of cases) {
  test(`${name} quotes the build of another package that TypeScript loads`, async () => {
    const [entry] = Object.keys(files);
    const manifest = {
      name: "adapter",
      version: "1.0.0",
      type,
      exports: `./${entry}`,
      imports: { "#inner": { import: "./inner.d.mts", require: "./inner.d.cts" } },
    };
    for (const [loader, extension] of [
      ["import", "mts"],
      ["require", "cts"],
    ]) {
      const callers = Object.keys(builds).map((build) => `${build}.${extension}`);
      const root = tree({
        "package.json": {},
        ...Object.fromEntries(
          callers.map((file) => [
            file,
            `export type Found = import("adapter").${path.parse(file).name};\n`,
          ]),
        ),
        ...under("node_modules/adapter", { "package.json": manifest, ...files }),
        ...under("node_modules/core", core),
      });
      const flags = ["--noEmit", "--pretty", "false", "--module", "nodenext", "--types", ""];
      const { stdout } = await run(
        path.join(repo, "node_modules/.bin/tsc"),
        [...flags, ...(custom ? ["--customConditions", "custom"] : []), ...callers],
        { cwd: root },
      );
      const conditions = [...(custom ? ["custom"] : []), String(loader), "node", "module-sync"];
      const visible = Object.keys(builds).filter(
        (build) => !stdout.split("\n").some((line) => line.startsWith(`${build}.${extension}(`)),
      );
      assert.ok(visible.length > 0, stdout);

      for (const [build, file] of Object.entries(builds)) {
        for (const query of [build, `from${build}`]) {
          const label = `${loader} caller asking for ${query}`;
          const result = await ask("adapter", root, query, { conditions });
          if (!visible.includes(build)) {
            assert.equal(result.status, "missing", label);
            continue;
          }
          const { identity, snippets } = expect(result, "evidence");
          const first = snippets.find(({ text }) => text.includes(`from${build}()`));
          assert.deepEqual(first?.subject, { name: "core", version: "9.0.0" }, label);
          assert.deepEqual(
            first?.source,
            { type: "file", file: path.join(root, "node_modules/core", file) },
            label,
          );
          assert.equal(/** @type {any} */ (identity).entry.types, entry, label);
        }
      }
    }
  });
}
