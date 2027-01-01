import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, registry, run, text, tree, under } from "./fixture.js";

/** @typedef {import("./fixture.js").Tree} Tree */

const loaders = /** @type {const} */ (["import", "require"]);
const conditionsOf = (/** @type {string} */ loader) => [loader, "node", "module-sync"];

/** @param {string} name @param {string} version @param {string} symbol @param {unknown} [exports] @returns {Tree} */
const release = (name, version, symbol, exports = { ".": "./main.js", "./sub": "./main.js" }) => ({
  "package.json": { name, version, exports },
  "main.js": `exports.${symbol} = 1;\n`,
});

/** @param {string} name @param {unknown} [exports] @returns {Tree} a package with an installed namesake */
const project = (name, exports) => ({
  ...release(name, "1.0.0", "onlySelf", exports),
  ...under(`node_modules/${name}`, release(name, "2.0.0", "onlyOuter")),
});

/** The file Node resolves to, relative to `root`, or `none` when it throws. Nothing is loaded.
 * @param {string} root @param {string} from @param {string} specifier @param {"import" | "require"} loader */
async function nodeResolves(root, from, specifier, loader) {
  const id = JSON.stringify(specifier);
  const [type, program] =
    loader === "import"
      ? [
          "module",
          `console.log(process.getBuiltinModule("url").fileURLToPath(import.meta.resolve(${id})))`,
        ]
      : ["commonjs", `console.log(require.resolve(${id}))`];
  const { code, stdout } = await run(process.execPath, [`--input-type=${type}`, "-e", program], {
    cwd: from,
  });
  return code ? "none" : path.relative(root, stdout.trim());
}

const OUTER = "node_modules/p/main.js";

/** The specifier, the caller's directory, and what Node resolves to with either loader.
 * @type {[string, Tree, string, string, string][]} */
const cases = [
  ["the package root", project("p"), "p", ".", "main.js"],
  ["a subpath", project("p"), "p/sub", ".", "main.js"],
  ["a scoped name", project("@s/p"), "@s/p", ".", "main.js"],
  [
    "a directory below the package",
    { ...project("p"), "src/deep/a.js": "" },
    "p",
    "src/deep",
    "main.js",
  ],
  ["a string export", project("p", "./main.js"), "p", ".", "main.js"],
  ["a subpath the caller does not export", project("p", "./main.js"), "p/sub", ".", "none"],
  ["an empty exports map", project("p", {}), "p", ".", "none"],
  ["an empty exports array", project("p", []), "p", ".", "none"],
  [
    "a directory whose package.yaml Node ignores",
    { ...project("p"), "src/package.yaml": "name: other\n" },
    "p",
    "src",
    "main.js",
  ],
  ["no exports map", { ...project("p"), "package.json": { name: "p" } }, "p", ".", OUTER],
  ["null exports", project("p", null), "p", ".", OUTER],
  ["exports that Node ignores", project("p", false), "p", ".", OUTER],
  ["another name", { ...project("p"), ...release("q", "1.0.0", "onlySelf") }, "p", ".", OUTER],
  [
    "a nearer package.json without a name",
    { ...project("p"), "src/package.json": { type: "commonjs" } },
    "p",
    "src",
    OUTER,
  ],
  [
    "a nearer package with another name",
    { ...project("p"), ...under("packages/q", release("q", "1.0.0", "onlyInner")) },
    "p",
    "packages/q",
    OUTER,
  ],
  [
    "a dependency without a package.json",
    { ...project("p"), "node_modules/x/index.js": "" },
    "p",
    "node_modules/x",
    OUTER,
  ],
  [
    "a node_modules directory with its own package.json",
    { ...project("p"), ...under("node_modules", release("p", "3.0.0", "onlyInner")) },
    "p",
    "node_modules",
    OUTER,
  ],
  [
    "a link back to the caller",
    { ...release("p", "1.0.0", "onlySelf"), "node_modules/p": { link: ".." } },
    "p",
    ".",
    "main.js",
  ],
];

for (const [label, files, specifier, from, resolved] of cases) {
  test(`a caller's own name resolves as in Node: ${label}`, async () => {
    const root = tree(files);
    const caller = path.join(root, from);
    const isLinked = "node_modules/p" in files;
    for (const loader of loaders) {
      assert.equal(await nodeResolves(root, caller, specifier, loader), resolved, loader);
      const query = "onlySelf onlyOuter onlyInner";
      const result = await ask(specifier, caller, query, { conditions: conditionsOf(loader) });
      if (resolved === OUTER || isLinked) {
        const hit = expect(result, "evidence");
        assert.match(text(hit), isLinked ? /onlySelf/ : /onlyOuter/);
        assert.equal(hit.identity.version, isLinked ? "1.0.0" : "2.0.0");
      } else {
        const miss = expect(result, "missing");
        assert.equal(miss.reason, "package_not_found");
        assert.deepEqual(miss.tried, [path.join(root, "package.json")]);
        assert.match(miss.message, /own name/);
      }
    }
  });
}

test("a caller's own name is not answered from a locked or explicit public release", async () => {
  const published = release("p", "2.0.0", "onlyOuter");
  const locked = {
    "package-lock.json": {
      lockfileVersion: 3,
      packages: { "node_modules/p": { version: "2.0.0" } },
    },
  };
  const root = tree({ ...release("p", "1.0.0", "onlySelf"), ...locked });
  for (const specifier of ["p", "p/sub"]) {
    for (const version of [undefined, "2.0.0"]) {
      const remote = registry(published);
      const result = await ask(specifier, root, "onlyOuter", version ? { version } : {}, {
        fetch: remote.fetch,
      });
      const { reason } = expect(result, "missing");
      assert.equal(reason, version ? "not_public" : "package_not_found");
      assert.deepEqual(remote.requests, []);
    }
  }

  // The same lock entry still answers a caller that Node sends to node_modules.
  const other = tree({ "package.json": { name: "p" }, ...locked });
  const remote = registry(published);
  const hit = expect(await ask("p", other, "onlyOuter", {}, { fetch: remote.fetch }), "evidence");
  assert.equal(hit.identity.version, "2.0.0");
});

test("an installed alias that re-exports its own name does not quote an outer namesake", async () => {
  const typed = (/** @type {string} */ symbol) => ({
    "sub.js": "",
    "sub.d.ts": `export declare const ${symbol}: 1;\n`,
  });
  const root = tree({
    "package.json": {},
    ...under("node_modules/db", {
      "package.json": {
        name: "p",
        version: "1.0.0",
        exports: { ".": "./index.js", "./sub": "./untyped.js" },
      },
      "index.js": "",
      "index.d.ts": 'export * from "p/sub";\n',
      "untyped.js": "",
    }),
    ...under("node_modules/p", {
      "package.json": { name: "p", version: "2.0.0", exports: { "./sub": "./sub.js" } },
      ...typed("onlyOuter"),
    }),
  });
  for (const loader of loaders) {
    const from = path.join(root, "node_modules/db");
    assert.equal(await nodeResolves(root, from, "p/sub", loader), "node_modules/db/untyped.js");
    const result = await ask("db", root, "onlyOuter", { conditions: conditionsOf(loader) });
    assert.equal(expect(result, "missing").reason, "no_match");
  }
});
