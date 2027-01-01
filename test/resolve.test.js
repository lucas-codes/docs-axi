import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, registry, run, sri, tarball, text, tree, under, zod } from "./fixture.js";

const npmLock = (/** @type {object} */ packages) => ({ lockfileVersion: 3, packages });

test("each caller gets the version it resolves, not the workspace root's", async () => {
  const root = tree({
    "package.json": { name: "root" },
    ...under("node_modules/zod", zod("4.6.7")),
    "apps/old/package.json": { name: "old" },
    "apps/old/src/a.js": "",
    ...under("apps/old/node_modules/zod", zod("3.25.0")),
  });
  const old = expect(
    await ask("zod", path.join(root, "apps/old/src/a.js"), "safeParse"),
    "evidence",
  );
  const top = expect(await ask("zod", root, "safeParse"), "evidence");
  assert.match(text(old), /marker-3\.25\.0/);
  assert.match(text(top), /marker-4\.6\.7/);
  assert.doesNotMatch(text(top), /3\.25\.0/);
});

test("subpaths return their own API and the runtime entry Node loads", async () => {
  const root = tree({
    "package.json": { type: "module" },
    ...under("node_modules/zod", zod("4.6.7")),
  });
  const main = expect(await ask("zod", root, "safeParse"), "evidence");
  const v3 = expect(await ask("zod/v3", root, "safeParse"), "evidence");
  const entryText = (/** @type {typeof main} */ r) =>
    text({ ...r, snippets: /** @type {any} */ (r.snippets.filter((s) => s.scope === "entry")) });
  assert.match(entryText(main), /issues/);
  assert.doesNotMatch(entryText(main), /errors/);
  assert.match(entryText(v3), /errors/);
  assert.doesNotMatch(entryText(v3), /issues/);

  const program = (/** @type {string} */ flavour, /** @type {string} */ id) =>
    flavour === "import"
      ? ["--input-type=module", "-e", `console.log(import.meta.resolve("${id}"))`]
      : ["--input-type=commonjs", "-e", `console.log("file://" + require.resolve("${id}"))`];
  for (const flavour of ["import", "require"]) {
    for (const id of ["zod", "zod/v3"]) {
      const node = await run(process.execPath, program(flavour, id), { cwd: root });
      const ours = expect(
        await ask(id, root, "safeParse", { conditions: [flavour, "node"] }),
        "evidence",
      );
      assert.equal(ours.identity.kind, "package");
      assert.equal(
        `file://${root}/node_modules/zod/${/** @type {any} */ (ours.identity).entry.runtime}`,
        node.stdout.trim(),
      );
    }
  }
});

/** What Node itself loads for `id`, or undefined when it refuses.
 * @param {string} root @param {"import" | "require"} loader @param {string} id */
async function nodeEntry(root, loader, id) {
  const program =
    loader === "import"
      ? ["--input-type=module", "-e", `console.log(import.meta.resolve("${id}"))`]
      : ["--input-type=commonjs", "-e", `console.log("file://" + require.resolve("${id}"))`];
  const { code, stdout } = await run(process.execPath, program, { cwd: root });
  return code === 0 ? stdout.trim().replace(`file://${root}/node_modules/${id}/`, "") : undefined;
}

test("export targets resolve to the file Node loads, or to nothing when Node refuses", async () => {
  const fallback = "./b.js";
  for (const target of [
    { import: [null], default: fallback },
    { import: [], default: fallback },
    { import: [{ browser: "./c.js" }], default: fallback },
    { import: "b.js", default: fallback },
    { import: 5, default: fallback },
    { import: {}, default: fallback },
    [null],
    [null, fallback],
    [fallback, null],
    [{ browser: "./c.js" }, null, fallback],
    ["b.js", fallback],
    ["./../c.js", fallback],
    ["./node_modules/c.js", fallback],
    [["./c.js"], fallback],
    { "module-sync": "./c.js", default: fallback },
  ]) {
    const root = tree({
      "node_modules/p/package.json": { name: "p", version: "1.0.0", exports: { ".": target } },
      "node_modules/p/b.js": "export const target = 1;\n",
      "node_modules/p/c.js": "export const target = 1;\n",
    });
    const result = await ask("p", root, "target");
    const entry = await nodeEntry(root, "import", "p");
    const label = JSON.stringify(target);
    if (entry === undefined) {
      assert.equal(expect(result, "missing").reason, "subpath_not_exported", label);
    } else {
      assert.equal(/** @type {any} */ (expect(result, "evidence").identity).entry.runtime, entry);
    }
  }
});

test("module-sync is a default condition, as in Apollo Client, and explicit lists are exact", async () => {
  const root = tree({
    "node_modules/apollo/package.json": {
      name: "apollo",
      version: "4.3.5",
      exports: {
        ".": {
          module: "./core/index.js",
          "module-sync": "./core/index.js",
          require: "./__cjs/core/index.cjs",
          default: "./other.js",
        },
      },
    },
    "node_modules/apollo/core/index.js": "export const gql = 1;\n",
    "node_modules/apollo/other.js": "export const gql = 1;\n",
    "node_modules/apollo/__cjs/core/index.cjs": "exports.gql = 1;\n",
  });
  const identity = async (/** @type {string[] | undefined} */ conditions) =>
    /** @type {any} */ (
      expect(await ask("apollo", root, "gql", conditions && { conditions }), "evidence").identity
    );
  const byDefault = await identity(undefined);
  assert.deepEqual(byDefault.conditions, ["import", "node", "module-sync"]);
  assert.equal(byDefault.entry.runtime, await nodeEntry(root, "import", "apollo"));
  assert.equal(
    (await identity(["require", "node", "module-sync"])).entry.runtime,
    await nodeEntry(root, "require", "apollo"),
  );
  const explicit = await identity(["require", "node"]);
  assert.deepEqual(explicit.conditions, ["require", "node"]);
  assert.equal(explicit.entry.runtime, "__cjs/core/index.cjs");
  assert.equal((await identity(["import", "node"])).entry.runtime, "other.js");
});

/** The entry files one package reaches from `index`. @param {string} index @param {string} [name] */
async function reached(index, name = "index.ts") {
  const ids = ["a", "b", "c", "d", "e", "f"];
  const root = tree({
    "node_modules/p/package.json": { name: "p", version: "1.0.0", main: name },
    [`node_modules/p/${name}`]: `${index}\nexport const marker = 1;\n`,
    ...Object.fromEntries(
      ids.map((id) => [`node_modules/p/${id}.ts`, `export const marker = "${id}";\n`]),
    ),
  });
  const hit = expect(await ask("p", root, "marker", { tokens: 20000 }), "evidence");
  const files = hit.snippets.map((snippet) => snippet.path).filter((file) => file !== name);
  return files.map((file) => file.replace(".ts", "")).sort();
}

test("imports inside comments, strings, templates and regular expressions are not followed", async () => {
  for (const source of [
    "// export * from './a.js'",
    "/* export * from './a.js' */",
    "/**\n * @example\n * import { marker } from './a.js';\n */",
    '/*\n/// <reference path="a.ts" />\n*/',
    "const s = \"export * from './a.js'\";",
    "const s = 'it\\'s from \"./a.js\"';",
    "const s = `\nexport * from './a.js'\n`;",
    `const s = \`\${1}\nexport * from './a.js'\n\`;`,
    'const s = `\n/// <reference path="a.ts" />\n`;',
    "const r = /export * from '.\\/a.js'/;",
    "const url = 'http://x'; // import './a.js'",
  ]) {
    assert.deepEqual(await reached(source), [], source);
  }
});

test("real imports are followed whatever surrounds them", async () => {
  for (const [source, files] of /** @type {[string, string[]][]} */ ([
    ["export * from './a.js';\nexport * as ns from \"./b.js\";", ["a", "b"]],
    ["export { type X, y as z } from './a.js';\nexport type { Y } from './b.js';", ["a", "b"]],
    ["export type * from './a.js';\nimport type Z from './b.js';", ["a", "b"]],
    ["import c = require('./a.js');\nexport import d = require('./b.js');", ["a", "b"]],
    ["type T = import('./a.js').T;\nimport './b.js';", ["a", "b"]],
    ["export * /* all */ from /* here */ './a.js'; // './b.js'", ["a"]],
    ["const x = import(/* webpackChunkName: 'b' */ './a.js');", ["a"]],
    [`const s = \`\${await import('./a.js')} from './b.js'\`;`, ["a"]],
    [`const s = \`\${\`\${{ a: 1 }.a}\`}\`; export * from './a.js';`, ["a"]],
    ["const r = /[/'\"`]/g, t = /\\/*'/; export * from './a.js';", ["a"]],
    ["if (x) /'/.test(y); export * from './a.js';", ["a"]],
    ["const q = (a) / 2, s = '/'; export * from './a.js';", ["a"]],
    ["const q = a++ / 2, s = '/'; export * from './a.js';", ["a"]],
    ["const q = { x: o.else/e }, s = '}/'; export * from './a.js';", ["a"]],
    ["const q = o.with(1)/e, s = '}/'; export * from './a.js';", ["a"]],
    ["const u = 'http://x/*'; export*from'./a.js';export{y}from'./b.js'", ["a", "b"]],
    ["#!/usr/bin/env node's\nexport * from './a.js';", ["a"]],
    ["// it's\n/* don't */ export * from './a.js';", ["a"]],
    ["/// <reference path='./a.ts' />\nexport * from './b.js';", ["a", "b"]],
  ])) {
    assert.deepEqual(await reached(source), files, source);
  }
});

test("a commented re-export is not suggested", async () => {
  const root = tree({
    "node_modules/wrap/package.json": { name: "wrap", version: "1.0.0", main: "index.ts" },
    "node_modules/wrap/index.ts":
      "// export * from 'old-core';\nexport type { Q } from 'new-core';\nimport x from 'inner';\n",
  });
  const next = expect(await ask("wrap", root, "invalidateQueries"), "missing").next.join("\n");
  assert.match(next, /new-core/);
  assert.doesNotMatch(next, /old-core|inner/);
});

/** The file Node loads for a subpath, or undefined when it refuses. Unlike `import.meta.resolve`, a real
 * import also fails for missing files and directories.
 * @param {string} root @param {"import" | "require"} loader @param {string} id */
async function loadedFile(root, loader, id) {
  const [type, load] =
    loader === "import"
      ? ["module", `await import("${id}"); console.log(import.meta.resolve("${id}"))`]
      : ["commonjs", `console.log("file://" + require.resolve("${id}"))`];
  const args = [`--input-type=${type}`, "-e", load];
  const { code, stdout } = await run(process.execPath, args, { cwd: root });
  return code === 0 ? stdout.trim().replace(`file://${root}/node_modules/probe/`, "") : undefined;
}

test("without an exports map, a subpath is the file Node loads, or nothing when Node refuses", async () => {
  const code = "globalThis.target = 1;\n";
  const types = "export declare const target: number;\n";
  /** @type {import("./fixture.js").Tree} */
  const files = {
    "package.json": { name: "probe", version: "1.2.3" },
    "sub.js": code,
    "sub.d.ts": types,
    "data.json": { target: 1 },
    "common.cjs": code,
    "common.d.ts": types,
    "module.mjs": code,
    "module.d.ts": types,
    "source.ts": code,
    "dir/index.js": code,
    "dir/index.d.ts": types,
    "esm-dir/index.mjs": code,
    "esm-dir/index.d.ts": types,
    "nested/package.json": { main: "./lib", types: "./lib.d.ts" },
    "nested/lib.js": code,
    "nested/lib.d.ts": types,
    "both.js": code,
    "both/package.json": { main: "./other.js" },
    "both/other.js": code,
  };
  const root = tree({ "package.json": {}, ...under("node_modules/probe", files) });
  const { fetch } = registry(files);
  const subpaths = [
    "sub",
    "data",
    "common",
    "module",
    "source",
    "dir",
    "esm-dir",
    "nested",
    "both",
  ];
  const explicit = ["sub.js", "common.cjs", "dir/index.js", "nested/lib.js", "sub.cjs"];
  for (const loader of /** @type {const} */ (["import", "require"])) {
    for (const id of [...subpaths, ...explicit].map((subpath) => `probe/${subpath}`)) {
      const label = `${loader} ${id}`;
      const entry = await loadedFile(root, loader, id);
      const conditions = [loader, "node", "module-sync"];
      for (const result of [
        await ask(id, root, "target", { conditions }),
        await ask(id, tree({}), "target", { conditions, version: "1.2.3" }, { fetch }),
      ]) {
        if (entry === undefined) {
          assert.equal(result.status, "missing", label);
          assert.equal(expect(result, "missing").reason, "subpath_not_exported", label);
        } else {
          assert.equal(result.status, "evidence", label);
          const { identity } = expect(result, "evidence");
          assert.equal(/** @type {any} */ (identity).entry.runtime, entry, label);
        }
      }
    }
  }
  const unnamed = await ask("probe/sub", root, "target", { conditions: ["node"] });
  assert.equal(expect(unnamed, "missing").reason, "subpath_not_exported");
  const sub = expect(await ask("probe/sub.js", root, "target"), "evidence");
  assert.deepEqual(/** @type {any} */ (sub.identity).entry, {
    runtime: "sub.js",
    types: "sub.d.ts",
  });
});

test("without an exports map, the package root is the file Node loads", async () => {
  const code = "globalThis.target = 1;\n";
  for (const [main, file] of [
    [undefined, "index.mjs"],
    ["./lib", "lib.cjs"],
    ["./lib", "lib.js"],
    ["./lib", "lib/index.js"],
  ]) {
    const root = tree({
      "package.json": {},
      "node_modules/probe/package.json": { name: "probe", version: "1.2.3", main },
      "node_modules/probe/README.md": "target\n",
      [`node_modules/probe/${file}`]: code,
    });
    for (const loader of /** @type {const} */ (["import", "require"])) {
      const hit = expect(await ask("probe", root, "target", { conditions: [loader] }), "evidence");
      const { runtime } = /** @type {any} */ (hit.identity).entry;
      assert.equal(runtime, await loadedFile(root, loader, "probe"), `${loader} ${file}`);
    }
  }
});

test("an extensionless self-reference inside an entry is followed", async () => {
  const root = tree({
    "node_modules/probe/package.json": { name: "probe", version: "1.2.3", main: "index.js" },
    "node_modules/probe/index.js": 'module.exports = require("probe/sub");\n',
    "node_modules/probe/sub.js": "exports.target = 1;\n",
  });
  const hit = expect(await ask("probe", root, "target"), "evidence");
  assert.equal(hit.snippets[0].path, "sub.js");
});

test("a subpath that only ever had declarations is still answered", async () => {
  const root = tree({
    "node_modules/probe/package.json": { name: "probe", version: "1.2.3" },
    "node_modules/probe/shapes.d.ts": "export interface Shape { target: 1 }\n",
    "node_modules/probe/more/index.d.ts": "export interface More { target: 1 }\n",
  });
  for (const [id, types] of [
    ["probe/shapes", "shapes.d.ts"],
    ["probe/more", "more/index.d.ts"],
  ]) {
    const { identity } = expect(await ask(String(id), root, "target"), "evidence");
    assert.deepEqual(/** @type {any} */ (identity).entry, { types });
  }
});

test("a file where a docs directory is expected is skipped", async () => {
  const root = tree({
    "node_modules/probe/package.json": { name: "probe", version: "1.2.3", main: "index.js" },
    "node_modules/probe/index.js": "exports.target = 1;\n",
    "node_modules/probe/docs": "not a directory\n",
    "node_modules/probe/dist/docs": "not a directory\n",
  });
  const hit = expect(await ask("probe", root, "target"), "evidence");
  assert.equal(hit.snippets[0].path, "index.js");
});

test("conditional exports fall through an unmatched nested branch, as Node does", async () => {
  const root = tree({
    "node_modules/a/package.json": {
      name: "a",
      version: "1.0.0",
      exports: { "./*": { import: { browser: "./no.js" }, default: "./lib/*.js" }, "./x/*": null },
    },
    "node_modules/a/lib/b.js": "export const target = 1;\n",
  });
  const hit = expect(await ask("a/b", root, "target"), "evidence");
  assert.equal(hit.snippets[0].path, "lib/b.js");
  assert.equal(
    expect(await ask("a/x/b", root, "target"), "missing").reason,
    "subpath_not_exported",
  );
});

test("an unexported subpath is a miss that lists the real ones", async () => {
  const root = tree(under("node_modules/zod", zod("4.6.7")));
  const miss = expect(await ask("zod/v9", root, "safeParse"), "missing");
  assert.equal(miss.reason, "subpath_not_exported");
  assert.match(miss.next.join("\n"), /zod\/v3/);
});

test("an entry cannot point outside its package", async () => {
  const root = tree({
    "secret.js": "export const secret = 1;\n",
    "node_modules/evil/package.json": { name: "evil", version: "1.0.0", main: "./link.js" },
    "node_modules/evil/link.js": { link: "../../secret.js" },
    "node_modules/evil/README.md": "evil\n",
  });
  const miss = expect(await ask("evil", root, "secret"), "missing");
  assert.equal(miss.reason, "no_match");
});

test("declarations from @types carry their own package and version", async () => {
  const root = tree({
    "node_modules/react/package.json": { name: "react", version: "19.3.1", main: "index.js" },
    "node_modules/react/index.js": "exports.useState = function () {};\n",
    "node_modules/@types/react/package.json": {
      name: "@types/react",
      version: "19.3.0",
      types: "index.d.ts",
    },
    "node_modules/@types/react/index.d.ts": "export function useState<S>(initial: S): [S];\n",
  });
  const hit = expect(await ask("react", root, "useState"), "evidence");
  const types = hit.snippets.find((snippet) => snippet.kind === "types");
  assert.deepEqual(types?.subject, { name: "@types/react", version: "19.3.0" });
  assert.equal(hit.identity.version, "19.3.1");
});

test("an identifier that is absent is a miss, even when other words match", async () => {
  const root = tree(under("node_modules/zod", zod("4.6.7")));
  const miss = expect(await ask("zod", root, "legacyFlatten issues"), "missing");
  assert.equal(miss.reason, "no_match");
  assert.ok(miss.tried.length > 0);
});

test("a miss names the packages an entry re-exports", async () => {
  const root = tree({
    "node_modules/wrap/package.json": { name: "wrap", version: "1.0.0", main: "index.js" },
    "node_modules/wrap/index.js": "export * from '@scope/core';\n",
  });
  const miss = expect(await ask("wrap", root, "invalidateQueries"), "missing");
  assert.match(miss.next.join("\n"), /docs-axi '?@scope\/core'? --from .*node_modules\/wrap/);
});

test("installed and locked versions are reported apart", async () => {
  const root = tree({
    "package.json": { name: "root" },
    "package-lock.json": npmLock({
      "node_modules/zod": { version: "4.7.0", integrity: "sha512-x" },
    }),
    ...under("node_modules/zod", zod("4.6.7")),
  });
  const hit = expect(await ask("zod", root, "safeParse"), "evidence");
  assert.equal(hit.identity.version, "4.6.7");
  assert.equal(/** @type {any} */ (hit.identity).lockedVersion, "4.7.0");
  assert.match(hit.notes.join("\n"), /4\.7\.0/);
});

test("a locked package that is not installed comes from the registry at the locked version", async () => {
  const pnpm = (/** @type {string} */ version) => `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm: {specifier: 12.16.1, version: 12.16.1}
packages: {}
---
lockfileVersion: '9.0'
importers:
  apps/web:
    dependencies:
      zod:
        specifier: ^4.0.0
        version: ${version}(react@19.3.1)
packages:
  zod@${version}:
    resolution: {integrity: ${sri(tarball(zod(version)))}}
`;
  const root = tree({
    "pnpm-lock.yaml": pnpm("4.6.7"),
    "apps/web/package.json": { name: "web" },
  });
  const remote = registry(zod("4.6.7"), zod("4.7.0"));
  const hit = expect(
    await ask("zod", path.join(root, "apps/web"), "safeParse", {}, { fetch: remote.fetch }),
    "evidence",
  );
  assert.equal(/** @type {any} */ (hit.identity).target, "locked");
  assert.match(text(hit), /marker-4\.6\.7/);
  const source = hit.snippets[0].source;
  assert.equal(
    source.type === "registry" && source.url,
    "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz",
  );

  fs.writeFileSync(
    path.join(root, "pnpm-lock.yaml"),
    pnpm("4.6.7").replace(/sha512-\w{8}/, "sha512-AAAAAAAA"),
  );
  const bad = expect(
    await ask("zod", path.join(root, "apps/web"), "safeParse", {}, { fetch: remote.fetch }),
    "error",
  );
  assert.equal(bad.code, "integrity_mismatch");
});

/** A pnpm 8 project that depends on zod. @param {string} version @param {Record<string, object>} packages */
const pnpm6 = (version, packages) =>
  tree({
    "package.json": {},
    "pnpm-lock.yaml": JSON.stringify({
      lockfileVersion: "6.0",
      dependencies: { zod: { specifier: "*", version } },
      packages: Object.fromEntries(
        Object.entries(packages).map(([key, resolution]) => [key, { resolution }]),
      ),
    }),
  });

test("a pnpm 6 lock entry is found by its peers, and never by those of another copy", async () => {
  const peers = "(react@18.2.0)(vue@3.0.0)";
  const integrity = sri(tarball(zod("4.6.7")));
  const wrong = { integrity: sri(Buffer.from("another copy")) };
  const fork = { ...zod("4.6.7"), "package.json": { name: "@acme/zod", version: "4.6.7" } };
  const forked = { integrity: sri(tarball(fork)) };
  for (const [name, version, packages] of /** @type {const} */ ([
    ["zod", "4.6.7", { "/zod@4.6.7": { integrity }, [`/zod@4.6.7${peers}`]: wrong }],
    [
      "zod",
      `4.6.7${peers}`,
      {
        "/zod@4.6.7": wrong,
        "/zod@4.6.7(react@19.0.0)": wrong,
        [`/zod@4.6.7${peers}`]: { integrity },
      },
    ],
    [
      "@acme/zod",
      `/@acme/zod@4.6.7${peers}`,
      { [`/zod@4.6.7${peers}`]: wrong, [`/@acme/zod@4.6.7${peers}`]: forked },
    ],
  ])) {
    const remote = registry(zod("4.6.7"), fork);
    const options = { cacheDir: tree({}), fetch: remote.fetch };
    const root = pnpm6(version, packages);
    for (const cache of ["miss", "hit"]) {
      const hit = expect(await ask("zod", root, "safeParse", {}, options), "evidence");
      assert.equal(/** @type {any} */ (hit.identity).name, name);
      assert.equal(hit.identity.version, "4.6.7");
      assert.equal(hit.freshness.cache, cache);
    }
    assert.equal(remote.requests.length, 2);
  }
});

test("a pnpm 6 copy that is private or unrecorded does not borrow a public copy's entry", async () => {
  const integrity = sri(tarball(zod("4.6.7")));
  const remote = registry(zod("4.6.7"));
  const options = { cacheDir: tree({}), fetch: remote.fetch };
  const publicly = { "/zod@4.6.7": { integrity }, "/zod@4.6.7(react@19.0.0)": { integrity } };
  await ask("zod", tree({}), "safeParse", { version: "4.6.7" }, options);
  remote.requests.length = 0;
  for (const own of [
    {},
    {
      "/zod@4.6.7(react@18.2.0)": { integrity, tarball: "https://npm.acme.test/zod-4.6.7.tgz" },
    },
  ]) {
    const root = pnpm6("4.6.7(react@18.2.0)", { ...publicly, ...own });
    for (const extra of [{}, { version: "4.6.7" }]) {
      const miss = expect(await ask("zod", root, "safeParse", extra, options), "missing");
      assert.equal(miss.reason, "not_public");
    }
  }
  assert.deepEqual(remote.requests, []);
});

test("an npm workspace uses its nested lock entry before the hoisted one", async () => {
  const root = tree({
    "package-lock.json": npmLock({
      "node_modules/zod": { version: "4.6.7" },
      "apps/old/node_modules/zod": { version: "3.25.0" },
    }),
    "apps/old/package.json": { name: "old" },
  });
  const { fetch } = registry(zod("4.6.7"), zod("3.25.0"));
  const hit = expect(
    await ask("zod", path.join(root, "apps/old"), "safeParse", {}, { fetch }),
    "evidence",
  );
  assert.equal(hit.identity.version, "3.25.0");
});

test("unresolvable, builtin and malformed requests are structured", async () => {
  const root = tree({ "package.json": {} });
  assert.equal(expect(await ask("nope", root, "x1"), "missing").reason, "package_not_found");
  assert.equal(expect(await ask("node:fs", root, "x1"), "missing").reason, "builtin_module");
  for (const version of ["latest", "^4.0.0", "4"]) {
    assert.equal(
      expect(await ask("zod", root, "x1", { version }), "error").code,
      "invalid_request",
    );
  }
  for (const specifier of ["../zod", "zod/../../x", "/etc/passwd", "@scope"]) {
    assert.equal(expect(await ask(specifier, root, "x1"), "error").code, "invalid_request");
  }
});

test("declarations joined by reference paths are searched, as in @types/node", async () => {
  const root = tree({
    "node_modules/@types/node/package.json": {
      name: "@types/node",
      version: "24.0.0",
      types: "index.d.ts",
    },
    "node_modules/@types/node/index.d.ts": '/// <reference path="fs.d.ts" />\n',
    "node_modules/@types/node/fs.d.ts": "export function readFileSync(path: string): string;\n",
  });
  const hit = expect(await ask("@types/node", root, "readFileSync"), "evidence");
  assert.equal(hit.snippets[0].path, "fs.d.ts");
});

test("a small budget covers each query term before repeating one", async () => {
  const common = Array.from(
    { length: 30 },
    (_, i) => `export type Alpha${i} = "alpha alpha";\n\n\n\n\n\n\n\n\n\n\n`,
  );
  const root = tree({
    "node_modules/a/package.json": { name: "a", version: "1.0.0", types: "index.d.ts" },
    "node_modules/a/index.d.ts": [
      ...common,
      ...Array(40).fill("// beta\n\n\n\n\n\n\n\n\n\n\n\n"),
    ].join("\n"),
  });
  const hit = expect(await ask("a", root, "alpha beta", { tokens: 200 }), "evidence");
  assert.match(text(hit), /alpha/);
  assert.match(text(hit), /beta/);
});

test("malformed lockfiles and manifests are returned as errors", async () => {
  const entry = (/** @type {unknown} */ value) =>
    JSON.stringify({ lockfileVersion: 3, packages: { "node_modules/zod": value } });
  for (const lock of [
    "null",
    "5",
    "[]",
    "{",
    '{"packages":5}',
    entry(null),
    entry(5),
    entry({ version: 5 }),
    entry({ version: "4.6.7", resolved: 5 }),
    entry({ version: "4.6.7", integrity: 5 }),
    entry({ version: "4.6.7", name: 5 }),
  ]) {
    const root = tree({ "package.json": {}, "package-lock.json": lock });
    assert.equal(expect(await ask("zod", root, "x1"), "error").code, "invalid_lockfile", lock);
  }
  const pnpm = (/** @type {string} */ resolution) =>
    `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      zod: {version: 4.6.7}\npackages:\n  zod@4.6.7:\n    resolution: ${resolution}\n`;
  for (const lock of [
    "",
    "null",
    "a: [",
    pnpm("5"),
    pnpm("{integrity: 5}"),
    pnpm("{integrity: sha512-x, tarball: 5}"),
  ]) {
    const root = tree({ "package.json": {}, "pnpm-lock.yaml": lock });
    assert.equal(expect(await ask("zod", root, "x1"), "error").code, "invalid_lockfile", lock);
  }
  const dependency = (/** @type {string} */ value) =>
    `lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      zod: ${value}\n`;
  for (const lock of [
    dependency("{version: {toString: 5}}"),
    dependency("{version: [4.6.7]}"),
    dependency("{version: 5}"),
    dependency("{version: null}"),
    dependency("{specifier: 4.6.7}"),
    dependency("null"),
    "lockfileVersion: {toString: 5}\n",
    "lockfileVersion: '9.0'\nimporters: 5\n",
    "lockfileVersion: '9.0'\nimporters: {.: 5}\n",
    "lockfileVersion: '9.0'\nimporters: {.: {dependencies: 5}}\n",
    "lockfileVersion: '9.0'\npatchedDependencies: [zod@4.6.7]\n",
  ]) {
    const root = tree({ "package.json": {}, "pnpm-lock.yaml": lock });
    const remote = registry(zod("4.6.7"));
    const result = await ask("zod", root, "x1", { version: "4.6.7" }, { fetch: remote.fetch });
    assert.equal(expect(result, "error").code, "invalid_lockfile", lock);
    assert.deepEqual(remote.requests, []);
  }
  for (const config of ["registry: {toString: 5}", "registries: {default: {toString: 5}}", "5"]) {
    const root = tree({ "package.json": {}, "pnpm-workspace.yaml": config });
    const result = await ask("zod", root, "x1", { version: "4.6.7" });
    assert.equal(expect(result, "error").code, "invalid_package", config);
  }
  for (const manifest of ["null", "5", "[]", "{", '{"name":5}', '{"version":5}']) {
    const root = tree({ "node_modules/a/package.json": manifest });
    assert.equal(expect(await ask("a", root, "x1"), "error").code, "invalid_package", manifest);
    const nested = tree({
      "node_modules/a/package.json": { name: "a", version: "1.0.0" },
      "node_modules/a/sub/package.json": manifest,
    });
    assert.equal(expect(await ask("a/sub", nested, "x1"), "error").code, "invalid_package");
  }
});
