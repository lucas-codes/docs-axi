import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, registry, sri, tarball, text, tree } from "./fixture.js";

/** @typedef {import("./fixture.js").Tree} Tree */

const release = { name: "@acme/db", version: "1.0.0" };
/** A public package that happens to share the private one's name. */
const impostor = { "package.json": release, "index.js": "exports.connect = 'public';\n" };
const dependent = { dependencies: { db: "npm:@acme/db@1.0.0" } };

/** @type {Tree} */
const npmLock = {
  "package-lock.json": { lockfileVersion: 3, packages: { "node_modules/db": release } },
};
/** @type {Tree} */
const pnpmLock = {
  "pnpm-lock.yaml": `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      db: {specifier: 'npm:@acme/db@1.0.0', version: '@acme/db@1.0.0'}
packages:
  '@acme/db@1.0.0': {resolution: {integrity: ${sri(tarball(impostor))}}}
`,
};
/** A plain copy, neither linked nor marked private. @type {Tree} */
const install = {
  "node_modules/db/package.json": release,
  "node_modules/db/index.js": "exports.connect = 'local';\n",
};
/** @type {Tree} */
const npmWorkspace = {
  "package.json": { ...dependent, workspaces: ["packages/*"] },
  "packages/db/package.json": { ...release, private: true },
};
/** @type {Tree} */
const pnpmWorkspace = {
  "package.json": dependent,
  "pnpm-workspace.yaml": "packages: ['packages/*']\n",
  "packages/db/package.json": { ...release, private: true },
};

const EXPLICIT = { version: "1.0.0" };

/** @param {string} dir */
const files = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

/** A cache that already holds the public release, and the registry it came from. */
async function warmCache() {
  const remote = registry(impostor);
  const cacheDir = tree({});
  const options = { cacheDir, fetch: remote.fetch };
  expect(await ask("@acme/db", tree({}), "connect", EXPLICIT, options), "evidence");
  assert.equal(files(cacheDir).length, 1);
  remote.requests.length = 0;
  return { remote, cacheDir };
}

for (const [origin, from, requests] of /** @type {[string, Tree, object[]][]} */ ([
  ["locked by npm in a workspace", { ...npmWorkspace, ...npmLock }, [EXPLICIT, {}]],
  ["locked by pnpm in a workspace", { ...pnpmWorkspace, ...pnpmLock }, [EXPLICIT, {}]],
  ["installed in a workspace", { ...npmWorkspace, ...install }, [EXPLICIT]],
  [
    "locked beside a local declaration of its real name",
    {
      "package.json": { dependencies: { ...dependent.dependencies, "@acme/db": "file:../db" } },
      ...npmLock,
    },
    [EXPLICIT, {}],
  ],
  [
    "locked beside a local override of its real name",
    { "package.json": { ...dependent, overrides: { "@acme/db": "file:../db" } }, ...npmLock },
    [EXPLICIT, {}],
  ],
])) {
  for (const extra of requests) {
    for (const state of ["cold", "warm"]) {
      test(`an alias of a private package, ${origin}, is not looked up: ${JSON.stringify(extra)}, ${state} cache`, async () => {
        const warm = await warmCache();
        const cacheDir = state === "warm" ? warm.cacheDir : tree({});
        const cached = files(cacheDir);
        const options = { cacheDir, fetch: warm.remote.fetch };
        const result = await ask("db", tree(from), "connect", extra, options);
        assert.deepEqual(warm.remote.requests, []);
        assert.deepEqual(files(cacheDir), cached);
        assert.equal(expect(result, "missing").reason, "not_public");
      });
    }
  }
}

test("an installed alias of a private package is still read from disk", async () => {
  const remote = registry(impostor);
  const cacheDir = tree({});
  const from = tree({ ...npmWorkspace, ...install, ...npmLock });
  const options = { cacheDir, fetch: remote.fetch };
  const result = expect(await ask("db", from, "connect", {}, options), "evidence");
  assert.match(text(result), /local/);
  assert.deepEqual(remote.requests, []);
  assert.deepEqual(files(cacheDir), []);
});

test("an alias of a public package is still looked up, beside unrelated workspace members", async () => {
  const unrelated = { "packages/web/package.json": { name: "@acme/web", private: true } };
  const root = { "package.json": { ...dependent, workspaces: ["packages/*"] }, ...unrelated };
  for (const [source, requests] of /** @type {[Tree, object[]][]} */ ([
    [npmLock, [EXPLICIT, {}]],
    [install, [EXPLICIT]],
  ])) {
    for (const extra of requests) {
      const remote = registry(impostor);
      const options = { cacheDir: tree({}), fetch: remote.fetch };
      const from = tree({ ...root, ...source });
      for (const cache of ["miss", "hit"]) {
        const result = expect(await ask("db", from, "connect", extra, options), "evidence");
        assert.ok(result.identity.kind === "package");
        assert.equal(result.identity.name, "@acme/db");
        assert.equal(result.freshness.cache, cache);
        assert.match(text(result), /public/);
      }
      assert.equal(remote.requests.length, 2);
    }
  }
});

const namesake = { name: "db", version: "1.0.0" };
/** An unrelated public package that is published under the alias. */
const unrelated = { "package.json": namesake, "index.js": "exports.connect = 'unrelated';\n" };

/** A cache that already holds the alias's public namesake, and the registry it came from. */
async function warmNamesake() {
  const remote = registry(unrelated);
  const cacheDir = tree({});
  const options = { cacheDir, fetch: remote.fetch };
  expect(await ask("db", tree({}), "connect", EXPLICIT, options), "evidence");
  assert.equal(files(cacheDir).length, 1);
  remote.requests.length = 0;
  return { remote, cacheDir };
}

const alias = { db: "npm:@acme/db@1.0.0" };
const emptyNpmLock = { "package-lock.json": { lockfileVersion: 3, packages: {} } };
const namesakeNpmLock = {
  "package-lock.json": { lockfileVersion: 3, packages: { "node_modules/db": namesake } },
};
/** A pnpm lockfile that resolved `specifier` to the package published as `db`. @param {string} specifier */
const namesakePnpmLock = (specifier) => ({
  "pnpm-lock.yaml": JSON.stringify({
    lockfileVersion: "9.0",
    importers: { ".": { dependencies: { db: { specifier, version: "1.0.0" } } } },
    packages: { "db@1.0.0": { resolution: { integrity: sri(tarball(unrelated)) } } },
  }),
});

/** @param {string} db @returns {Tree} */
const declaring = (db) => ({ "package.json": { dependencies: { db } } });

/** npm's own parser, from the npm that runs this check or else the one beside Node. */
const npa = createRequire(
  process.env.npm_execpath ??
    path.join(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
)("npm-package-arg");

/** The package npm installs for `db: <spec>`, or undefined when npm finds no name in it.
 * @param {string} spec @returns {string | undefined} */
function npmTarget(spec) {
  try {
    return npa.resolve("db", spec).subSpec.name;
  } catch (error) {
    if (error instanceof Error && error.message === "aliases must have a name") return undefined;
    throw error;
  }
}

/** Specs that npm reads as a package with another name, although some look like a range. */
const renaming = [
  ...["123@1", "v2@1", "3.foo@1", "1.x@2", "~1@1", "*@1"],
  ...["1", "123", "v2", "1.x", "1.0.0", "1.0.0-beta.1", "~1", "~1.2", "*", "x", "3.foo", "latest"],
].map((target) => `npm:${target}`);
/** Specs that hold a character no package name can. */
const nameless = ["^1.0.0", ">=1 <2", ">= 1", "<2", "=1", "1 || 2.x", "1.0 - 2", "1.0.0+b"].map(
  (target) => `npm:${target}`,
);

test("npm reads another package name in each renaming spec, and no name in each nameless one", () => {
  for (const spec of renaming)
    assert.equal(npmTarget(spec), spec.slice("npm:".length).split("@")[0]);
  for (const spec of nameless) assert.equal(npmTarget(spec), undefined, spec);
});

for (const [origin, from] of /** @type {[string, Tree][]} */ ([
  ["without a lockfile", { "package.json": dependent }],
  ["of a workspace member", npmWorkspace],
  ["of a pnpm workspace member", pnpmWorkspace],
  ["beside yarn.lock", { ...npmWorkspace, "yarn.lock": "" }],
  ["beside bun.lock", { "package.json": dependent, "bun.lock": "" }],
  ["missing from package-lock.json", { "package.json": dependent, ...emptyNpmLock }],
  ["with no range", { "package.json": { dependencies: { db: "npm:@acme/db" } } }],
  ["of an unscoped package", { "package.json": { devDependencies: { db: "npm:acme-db@^1" } } }],
  ["of a name that starts with a digit", { "package.json": { dependencies: { db: "npm:2db" } } }],
  ...renaming.map(
    (spec) => /** @type {[string, Tree]} */ ([`declared as ${spec}`, declaring(spec)]),
  ),
  ...["npm:123@1", "npm:1.x"].map(
    (spec) =>
      /** @type {[string, Tree]} */ ([
        `declared as ${spec} in a workspace beside yarn.lock`,
        {
          ...npmWorkspace,
          "package.json": { dependencies: { db: spec }, workspaces: ["packages/*"] },
          "yarn.lock": "",
        },
      ]),
  ),
  // npm locks and installs these under the name it reads, so a copy named `db` is left from before.
  ...["npm:1.x", "npm:*"].flatMap(
    (spec) =>
      /** @type {[string, Tree][]} */ ([
        [`${spec} whose npm lock entry predates it`, { ...declaring(spec), ...namesakeNpmLock }],
        [
          `${spec} whose installed copy predates it`,
          { ...declaring(spec), "node_modules/db/package.json": namesake },
        ],
        [
          `${spec} whose pnpm lock entry predates it`,
          { ...declaring(spec), ...namesakePnpmLock("^1.0.0") },
        ],
      ]),
  ),
  ["from an override with npm:1.x", { "package.json": { overrides: { db: "npm:1.x" } } }],
  [
    "from a catalog",
    {
      "package.json": { dependencies: { db: "catalog:" } },
      "pnpm-workspace.yaml": JSON.stringify({ catalog: alias }),
    },
  ],
  ["from npm overrides", { "package.json": { overrides: alias } }],
  ["from pnpm.overrides", { "package.json": { pnpm: { overrides: alias } } }],
  ["from resolutions", { "package.json": { resolutions: alias } }],
  [
    "from an override that references it",
    { "package.json": { dependencies: { fork: alias.db }, overrides: { db: "$fork" } } },
  ],
  ["whose lock entry predates it", { "package.json": dependent, ...namesakeNpmLock }],
  [
    "whose installed copy predates it",
    { "package.json": dependent, "node_modules/db/package.json": namesake },
  ],
])) {
  for (const state of ["cold", "warm"]) {
    test(`an unresolved alias ${origin} is not answered by its public namesake, ${state} cache`, async () => {
      const warm = await warmNamesake();
      const cacheDir = state === "warm" ? warm.cacheDir : tree({});
      const cached = files(cacheDir);
      const options = { cacheDir, fetch: warm.remote.fetch };
      const result = await ask("db", tree(from), "connect", EXPLICIT, options);
      assert.deepEqual(warm.remote.requests, []);
      assert.deepEqual(files(cacheDir), cached);
      assert.equal(expect(result, "missing").reason, "not_public");
    });
  }
}

test("a name that is not an alias where it is asked for is still looked up", async () => {
  const nearer = tree({
    "package.json": dependent,
    "apps/web/package.json": { dependencies: { db: "^1.0.0" } },
  });
  for (const from of [
    tree({}),
    path.join(nearer, "apps/web"),
    ...["npm:db@1.0.0", "npm:db", "1.x", "*", ...nameless].map((db) => tree(declaring(db))),
    tree({ "package.json": { dependencies: { other: alias.db } } }),
    tree({ "package.json": { dependencies: { fork: "npm:db@1" }, overrides: { db: "$fork" } } }),
    // The override covers only the copy below `ui`, and the lockfile says which one this caller gets.
    tree({ "package.json": { overrides: { ui: alias } }, ...namesakeNpmLock }),
  ]) {
    const { remote, cacheDir } = await warmNamesake();
    for (const dir of [tree({}), cacheDir]) {
      const options = { cacheDir: dir, fetch: remote.fetch };
      const result = expect(await ask("db", from, "connect", EXPLICIT, options), "evidence");
      assert.match(text(result), /unrelated/);
    }
  }
});

test("a range-like npm spec is looked up when the pnpm lockfile resolved that very spec to the name", async () => {
  for (const spec of ["npm:1.x", "npm:1.0.0", "npm:~1", "npm:*", "npm:1"]) {
    const from = tree({ ...declaring(spec), ...namesakePnpmLock(spec) });
    for (const extra of [EXPLICIT, {}]) {
      const { remote, cacheDir } = await warmNamesake();
      for (const dir of [tree({}), cacheDir]) {
        const options = { cacheDir: dir, fetch: remote.fetch };
        const result = expect(await ask("db", from, "connect", extra, options), "evidence");
        assert.ok(result.identity.kind === "package");
        assert.equal(result.identity.name, "db");
        assert.match(text(result), /unrelated/);
      }
    }
  }
});

test("a package with a numeric name is looked up when its npm spec repeats that name", async () => {
  const numeric = { name: "123", version: "1.0.0" };
  const remote = registry({
    "package.json": numeric,
    "index.js": "exports.connect = 'numeric';\n",
  });
  for (const spec of ["npm:123", "npm:123@1"]) {
    const from = tree({ "package.json": { dependencies: { 123: spec } } });
    const result = await ask("123", from, "connect", EXPLICIT, { fetch: remote.fetch });
    assert.match(text(expect(result, "evidence")), /numeric/);
  }
});
