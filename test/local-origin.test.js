import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, registry, tree, under, zod } from "./fixture.js";

const VERSION = { version: "1.0.0" };
/** A public package that happens to share the private one's name. */
const impostor = {
  "package.json": { name: "@acme/db", version: "1.0.0", main: "index.js" },
  "index.js": "export const safeParse = 1;\n",
};

/** @param {string} dir */
const files = (dir) => fs.readdirSync(dir, { recursive: true });

/** Asks for the exact version and requires a refusal that touched neither network nor cache.
 * @param {string} from @param {string} reason @param {string} [name] @param {string} [version] */
async function assertBlocked(from, reason, name = "@acme/db", version = "1.0.0") {
  const cacheDir = tree({});
  const remote = registry(impostor, zod("4.6.7"), zod("4.7.0"));
  const options = { cacheDir, fetch: remote.fetch };
  const result = await ask(name, from, "safeParse", { version }, options);
  assert.deepEqual(remote.requests, []);
  assert.deepEqual(files(cacheDir), []);
  assert.equal(expect(result, "missing").reason, reason);
}

/** @param {string} from @param {string} [name] @param {string} [version] */
async function assertPublic(from, name = "@acme/db", version = "1.0.0") {
  const { fetch } = registry(impostor, zod("4.6.7"), zod("4.7.0"));
  expect(await ask(name, from, "safeParse", { version }, { fetch }), "evidence");
}

for (const spec of [
  "workspace:*",
  "workspace:^1.0.0",
  "workspace:../db",
  "file:../db",
  "link:../db",
  "portal:../db",
  "../db",
  "..",
  "/srv/db",
  "~/db",
  "db-1.0.0.tgz",
  "git+ssh://git@github.test/acme/db.git",
  "acme/db",
  "https://npm.acme.test/db.tgz",
]) {
  test(`a dependency declared as ${spec} is not requested before its first install`, async () => {
    await assertBlocked(
      tree({ "package.json": { dependencies: { "@acme/db": spec } } }),
      "not_public",
    );
  });
}

for (const group of ["devDependencies", "optionalDependencies", "peerDependencies"]) {
  test(`a local declaration in ${group} is not requested`, async () => {
    await assertBlocked(
      tree({ "package.json": { [group]: { "@acme/db": "workspace:*" } } }),
      "not_public",
    );
  });
}

test("a local declaration is found past a nearer manifest or peer range that leaves the source open", async () => {
  const local = { "@acme/db": "workspace:*" };
  for (const near of [{ type: "module" }, { peerDependencies: { "@acme/db": "*" } }]) {
    const root = tree({
      "package.json": { dependencies: local },
      "apps/web/package.json": near,
      "apps/web/src/a.js": "",
    });
    await assertBlocked(path.join(root, "apps/web/src/a.js"), "not_public");
  }
  await assertBlocked(
    tree({ "package.json": { peerDependencies: { "@acme/db": "*" }, devDependencies: local } }),
    "not_public",
  );
});

test("a local declaration outranks a stale public lock entry", async () => {
  const root = tree({
    "package.json": { dependencies: { "@acme/db": "file:../db" } },
    "package-lock.json": {
      lockfileVersion: 3,
      packages: { "node_modules/@acme/db": { version: "1.0.0" } },
    },
  });
  await assertBlocked(root, "not_public");
});

test("a cached public release does not answer for a local declaration", async () => {
  const cacheDir = tree({});
  const options = { cacheDir, fetch: registry(impostor).fetch };
  expect(await ask("@acme/db", tree({}), "safeParse", VERSION, options), "evidence");
  const root = tree({ "package.json": { dependencies: { "@acme/db": "workspace:*" } } });
  const miss = await ask("@acme/db", root, "safeParse", VERSION, options);
  assert.equal(expect(miss, "missing").reason, "not_public");
});

test("registry declarations and undeclared names stay public", async () => {
  for (const spec of ["^1.0.0", "1.0.0 || >=2 <3", "*", "", "latest", "npm:@acme/db@1", "catalog:"])
    await assertPublic(tree({ "package.json": { dependencies: { "@acme/db": spec } } }));
  await assertPublic(tree({ "package.json": { dependencies: { other: "workspace:*" } } }));
  const root = tree({
    "package.json": { dependencies: { "@acme/db": "workspace:*" } },
    "apps/web/package.json": { dependencies: { "@acme/db": "^1.0.0" } },
  });
  await assertPublic(path.join(root, "apps/web"));
});

const member = { name: "@acme/db", version: "1.0.0", private: true };
/** @param {string[]} patterns */
const npmWorkspace = (...patterns) => ({ "package.json": { workspaces: patterns } });
/** @param {string[]} patterns */
const pnpmWorkspace = (...patterns) => ({
  "package.json": {},
  "pnpm-workspace.yaml": JSON.stringify({ packages: patterns }),
});

for (const [manager, workspace] of /** @type {const} */ ([
  ["npm", npmWorkspace],
  ["pnpm", pnpmWorkspace],
])) {
  test(`an uninstalled ${manager} workspace member is not requested`, async () => {
    for (const pattern of ["packages/*", "./packages/*/", "packages/db", "packages/**", "**"]) {
      const root = tree({
        ...workspace(pattern),
        "packages/db/package.json": member,
        "apps/web/package.json": { dependencies: { "@acme/db": "*" } },
      });
      await assertBlocked(root, "not_public");
      await assertBlocked(path.join(root, "apps/web"), "not_public");
    }
  });

  test(`a symlinked ${manager} workspace member is not requested`, async () => {
    await assertBlocked(
      tree({
        ...workspace("packages/*"),
        "shared/db/package.json": member,
        "packages/db": { link: "../shared/db" },
      }),
      "not_public",
    );
  });

  test(`names outside the ${manager} workspace patterns stay public`, async () => {
    for (const patterns of [
      ["apps/*"],
      ["packages/*", "!packages/db"],
      ["packages/*", "!**/db/**"],
    ])
      await assertPublic(tree({ ...workspace(...patterns), "packages/db/package.json": member }));
    const root = tree({
      ...workspace("**"),
      "packages/ui/package.json": { name: "@acme/ui" },
      "packages/ui/node_modules/@acme/db/package.json": member,
    });
    await assertPublic(root);
  });
}

test("workspaces.packages, a pattern above the root, and a workspace root count as members", async () => {
  const db = { "packages/db/package.json": member };
  await assertBlocked(
    tree({ "package.json": { workspaces: { packages: ["packages/*"] } }, ...db }),
    "not_public",
  );
  const above = tree({ ...under("main", pnpmWorkspace("../packages/*")), ...db });
  await assertBlocked(path.join(above, "main"), "not_public");
  const root = tree({ ...pnpmWorkspace("apps/*"), "package.json": member, "apps/web/a.js": "" });
  await assertBlocked(path.join(root, "apps/web"), "not_public");
});

test("only npm names a member without a name after its folder", async () => {
  const nameless = { "packages/@acme/db/package.json": {} };
  await assertBlocked(tree({ ...npmWorkspace("packages/@acme/*"), ...nameless }), "not_public");
  await assertPublic(tree({ ...pnpmWorkspace("packages/@acme/*"), ...nameless }));
});

const memberYaml = 'name: "@acme/db"\nversion: 1.0.0\nprivate: true\n';
const memberJson5 = "{name:'@acme/db', version:'1.0.0', private:true}";
const lockedDb = JSON.stringify({
  lockfileVersion: "9.0",
  importers: { ".": { dependencies: { "@acme/db": { specifier: "1.0.0", version: "1.0.0" } } } },
  packages: { "@acme/db@1.0.0": { resolution: { integrity: "sha512-AA==" } } },
});

/** Requires an error that names the manifest and touched neither network nor cache.
 * @param {string} from @param {string} manifest @param {{ version?: string }} [extra] */
async function assertUnreadable(from, manifest, extra = VERSION) {
  const cacheDir = tree({});
  const remote = registry(impostor);
  const options = { cacheDir, fetch: remote.fetch };
  const result = await ask("@acme/db", from, "safeParse", extra, options);
  assert.deepEqual(remote.requests, []);
  assert.deepEqual(files(cacheDir), []);
  const { code, message } = expect(result, "error");
  assert.equal(code, "invalid_package");
  assert.ok(message.includes(manifest), message);
}

test("a pnpm member or workspace root named in package.yaml is not requested", async () => {
  const root = tree({
    ...pnpmWorkspace("packages/*"),
    "packages/db/package.yaml": memberYaml,
    "apps/web/a.js": "",
  });
  await assertBlocked(root, "not_public");
  await assertBlocked(path.join(root, "apps/web"), "not_public");
  await assertBlocked(
    tree({ "pnpm-workspace.yaml": "packages: []", "package.yaml": memberYaml }),
    "not_public",
  );
});

test("sources, overrides and patches in a caller's or root's package.yaml are honored", async () => {
  for (const [config, reason] of /** @type {const} */ ([
    [{ dependencies: { "@acme/db": "link:../db" } }, "not_public"],
    [{ pnpm: { overrides: { "@acme/db": "link:../db" } } }, "not_public"],
    [{ pnpm: { patchedDependencies: { "@acme/db@1.0.0": "db.patch" } } }, "patched_not_installed"],
  ])) {
    const root = tree({ "package.yaml": JSON.stringify(config), "src/a.js": "" });
    await assertBlocked(root, reason);
    await assertBlocked(path.join(root, "src"), reason);
  }
});

test("a package.json5 member, caller or root is an error, since its contents are unknown", async () => {
  const root = tree({ ...pnpmWorkspace("packages/*"), "packages/db/package.json5": memberJson5 });
  await assertUnreadable(root, "packages/db/package.json5");
  const caller = tree({ "package.json5": "{}", "pnpm-lock.yaml": lockedDb, "src/a.js": "" });
  for (const extra of [VERSION, {}]) {
    await assertUnreadable(caller, "package.json5", extra);
    await assertUnreadable(path.join(caller, "src"), "package.json5", extra);
  }
});

test("a cached public release does not answer past a package.json5", async () => {
  const options = { cacheDir: tree({}), fetch: registry(impostor).fetch };
  expect(await ask("@acme/db", tree({}), "safeParse", VERSION, options), "evidence");
  const root = tree({ "package.json5": "{}" });
  expect(await ask("@acme/db", root, "safeParse", VERSION, options), "error");
});

test("a package.yaml that cannot be read or parsed is an error", async () => {
  for (const manifest of [{ "package.yaml": "a: [" }, { "package.yaml/a": "" }]) {
    await assertUnreadable(tree(manifest), "package.yaml");
    const member = tree({
      ...pnpmWorkspace("packages/*"),
      ...under("packages/db", manifest),
    });
    await assertUnreadable(member, "packages/db/package.yaml");
  }
});

test("a second manifest in one directory is an error, since either may count", async () => {
  for (const second of [{ "package.yaml": memberYaml }, { "package.json5": memberJson5 }]) {
    const both = { "package.json": { name: "@acme/api" }, ...second };
    const [name = ""] = Object.keys(second);
    await assertUnreadable(tree(both), name);
    const root = tree({ ...pnpmWorkspace("packages/*"), ...under("packages/api", both) });
    await assertUnreadable(root, `packages/api/${name}`);
  }
});

test("alternate manifests that do not decide the source leave a package public", async () => {
  await assertPublic(
    tree({
      ...pnpmWorkspace("packages/*"),
      "packages/ui/package.yaml": 'name: "@acme/ui"\ndependencies: { "@acme/db": ^1.0.0 }\n',
      "tools/db/package.json5": memberJson5,
    }),
  );
  await assertPublic(
    tree({ ...npmWorkspace("packages/*"), "packages/db/package.yaml": memberYaml }),
  );
});

test("installed evidence stays available beside alternate manifests", async () => {
  const zodFiles = under("node_modules/zod", zod("4.6.7"));
  for (const manifest of [{ "package.json5": memberJson5 }, { "package.yaml": memberYaml }]) {
    const root = tree({
      ...manifest,
      "pnpm-workspace.yaml": "packages: [packages/*]",
      "packages/db/package.json5": memberJson5,
      ...zodFiles,
    });
    expect(await ask("zod", root, "safeParse"), "evidence");
  }
});

test("a caller below a package.yaml takes its own lock entry, not the root's", async () => {
  const local = { "@acme/db": { specifier: "link:../../db", version: "link:../../db" } };
  const lock = JSON.parse(lockedDb);
  lock.importers["apps/web"] = { dependencies: local };
  const root = tree({
    "package.json": {},
    "pnpm-lock.yaml": JSON.stringify(lock),
    "apps/web/package.yaml": "name: web\n",
    "apps/web/src/a.js": "",
  });
  await assertBlocked(path.join(root, "apps/web/src"), "not_public");
});

/** Every place an override can be set. @type {[string, (overrides: object) => Record<string, string | object>][]} */
const overridePlaces = [
  ["npm overrides", (overrides) => ({ "package.json": { overrides } })],
  ["pnpm.overrides", (overrides) => ({ "package.json": { pnpm: { overrides } } })],
  ["resolutions", (resolutions) => ({ "package.json": { resolutions } })],
  [
    "pnpm-workspace.yaml overrides",
    (overrides) => ({
      "package.json": {},
      "pnpm-workspace.yaml": JSON.stringify({ overrides }),
    }),
  ],
];

for (const [place, config] of overridePlaces) {
  test(`a local source in ${place} is not requested`, async () => {
    for (const key of ["@acme/db", "@acme/db@^1.0.0", "@acme/db@>=1 <2"]) {
      for (const spec of ["file:./packages/db", "link:./packages/db", "workspace:*", "acme/db"]) {
        const root = tree({ ...config({ [key]: spec }), "apps/web/a.js": "" });
        await assertBlocked(root, "not_public");
        await assertBlocked(path.join(root, "apps/web"), "not_public");
      }
    }
  });

  test(`a registry or unrelated source in ${place} stays public`, async () => {
    for (const overrides of [
      { "@acme/db": "1.0.0" },
      { "@acme/db": "npm:@acme/db@1" },
      { "@acme/db-extra": "file:./x", db: "file:./x", "@other/db": "file:./x" },
    ])
      await assertPublic(tree(config(overrides)));
  });
}

test("an override scoped to a parent counts for the package it replaces, not the parent", async () => {
  const [npm, pnpm, resolutions] = overridePlaces.map(([, config]) => config);
  for (const files of [
    npm?.({ ui: { "@acme/db": "file:./packages/db" } }),
    npm?.({ "@acme/db": { ".": "file:./packages/db", zod: "4.6.7" } }),
    pnpm?.({ "ui@>=1>@acme/db@2": "link:./packages/db" }),
    resolutions?.({ "**/@acme/db": "file:./packages/db" }),
    resolutions?.({ "ui/@acme/db": "file:./packages/db" }),
  ])
    await assertBlocked(tree(files ?? {}), "not_public");
  for (const files of [
    npm?.({ "@acme/db": { zod: "file:./zod" } }),
    pnpm?.({ "@acme/db@1>zod": "link:./zod" }),
    resolutions?.({ "@acme/db/zod": "file:./zod" }),
  ])
    await assertPublic(tree(files ?? {}));
});

test("an override that references a dependency takes that dependency's source", async () => {
  for (const [spec, blocked] of /** @type {const} */ ([
    ["file:./packages/db", true],
    ["^1.0.0", false],
    [undefined, true],
  ])) {
    const root = tree({
      "package.json": { dependencies: { fork: spec }, overrides: { "@acme/db": "$fork" } },
    });
    await (blocked ? assertBlocked(root, "not_public") : assertPublic(root));
  }
});

test("a catalog entry decides where its dependents come from", async () => {
  const git = "git+https://example.invalid/db.git";
  for (const [spec, config, blocked] of /** @type {const} */ ([
    ["catalog:", { catalog: { "@acme/db": git } }, true],
    ["catalog:default", { catalog: { "@acme/db": git } }, true],
    ["catalog:", { catalogs: { default: { "@acme/db": git } } }, true],
    ["catalog:old", { catalogs: { old: { "@acme/db": git } } }, true],
    ["catalog:", { catalog: { other: "1.0.0" } }, true],
    ["catalog:old", { catalog: { "@acme/db": "^1.0.0" } }, true],
    ["catalog:", { catalog: { "@acme/db": "^1.0.0" } }, false],
    [
      "catalog:old",
      { catalog: { "@acme/db": git }, catalogs: { old: { "@acme/db": "1" } } },
      false,
    ],
  ])) {
    const yaml = { "pnpm-workspace.yaml": JSON.stringify(config) };
    const dependent = { dependencies: { "@acme/db": spec } };
    const root = tree({ ...yaml, "package.json": {}, "apps/web/package.json": dependent });
    const override = tree({
      ...yaml,
      "package.json": { pnpm: { overrides: dependent.dependencies } },
    });
    for (const from of [path.join(root, "apps/web"), override])
      await (blocked ? assertBlocked(from, "not_public") : assertPublic(from));
  }
});

test("a name that is also an Object.prototype member is not mistaken for a declaration", async () => {
  const { fetch } = registry({
    "package.json": { name: "constructor", version: "1.0.0", main: "index.js" },
    "index.js": "export const connect = 1;\n",
  });
  const root = tree({ "package.json": { dependencies: {} } });
  expect(await ask("constructor", root, "connect", VERSION, { fetch }), "evidence");
});

/** @param {string} key */
const workspacePatch = (key) => ({
  "package.json": {},
  "pnpm-workspace.yaml": `patchedDependencies:\n  ${key}: patches/any-name.patch\n`,
});
/** @param {string} key */
const manifestPatch = (key) => ({
  "package.json": { pnpm: { patchedDependencies: { [key]: "patches/any-name.patch" } } },
});
const installed = under("node_modules/zod", zod("4.6.7"));

/** @param {string} from */
async function isPatched(from) {
  const hit = expect(await ask("zod", from, "safeParse"), "evidence");
  return /** @type {{ patched?: boolean }} */ (hit.identity).patched;
}

for (const [where, config] of /** @type {const} */ ([
  ["pnpm-workspace.yaml", workspacePatch],
  ["package.json", manifestPatch],
])) {
  for (const key of ["zod", "zod@4.6.7", "zod@^4.6.0"]) {
    test(`a ${key} patch in ${where} counts without a lockfile`, async () => {
      const root = tree({ ...config(key), ...installed, "apps/web/a.js": "" });
      for (const from of [root, path.join(root, "apps/web")]) {
        assert.equal(await isPatched(from), true);
        for (const version of ["4.6.7", "4.7.0"])
          await assertBlocked(from, "not_public", "zod", version);
      }
      await assertBlocked(tree(config(key)), "patched_not_installed", "zod", "4.6.7");
    });
  }

  test(`a patch in ${where} for another package or version leaves zod public`, async () => {
    for (const key of ["zod@4.5.0", "zod-extra", "other@4.6.7"]) {
      const root = tree({ ...config(key), ...installed });
      assert.equal(await isPatched(root), false);
      await assertPublic(root, "zod", "4.6.7");
    }
  });
}

test("sequenced and dev-only patch-package patches count", async () => {
  for (const file of ["zod+4.6.7+001+initial", "zod+4.6.7+002", "zod+4.6.7.dev"]) {
    const root = tree({ "package.json": {}, [`patches/${file}.patch`]: "", ...installed });
    assert.equal(await isPatched(root), true, file);
    await assertBlocked(root, "not_public", "zod", "4.6.7");
  }
  const scoped = tree({ "package.json": {}, "patches/@acme+db+1.0.0+001+initial.patch": "" });
  await assertBlocked(scoped, "patched_not_installed");
});

test("a nested patch-package patch counts only inside the parent it names", async () => {
  const root = tree({
    "package.json": {},
    "patches/@acme+ui++zod+4.6.7.patch": "",
    ...installed,
    "node_modules/@acme/ui/package.json": { name: "@acme/ui", version: "1.0.0" },
    ...under("node_modules/@acme/ui/node_modules/zod", zod("4.6.7")),
  });
  const parent = path.join(root, "node_modules/@acme/ui");
  assert.equal(await isPatched(parent), true);
  await assertBlocked(parent, "not_public", "zod", "4.6.7");
  assert.equal(await isPatched(root), false);
  await assertPublic(root, "zod", "4.6.7");
});

test("unrelated patch files, and a file named patches, leave a package public", async () => {
  for (const patches of [
    { "patches/zod+4.6.70.patch": "", "patches/zod-extra+4.6.7.patch": "", "patches/notes.md": "" },
    { patches: "" },
  ]) {
    const root = tree({ "package.json": {}, ...patches, ...installed });
    assert.equal(await isPatched(root), false);
    await assertPublic(root, "zod", "4.6.7");
  }
});

test("malformed declarations and patch config are returned as errors", async () => {
  const manifests = [
    "{",
    "[]",
    '{"dependencies":5}',
    '{"devDependencies":["zod"]}',
    '{"dependencies":{"zod":5}}',
    '{"peerDependencies":{"zod":null}}',
    '{"pnpm":5}',
    '{"pnpm":{"patchedDependencies":["zod@4.6.7"]}}',
    '{"workspaces":"packages/*"}',
    '{"workspaces":[5]}',
    '{"overrides":["zod"]}',
    '{"overrides":{"zod":5}}',
    '{"pnpm":{"overrides":5}}',
    '{"resolutions":5}',
  ].map((content) => ({ "package.json": content }));
  const workspaces = [
    "a: [",
    "patchedDependencies: 5",
    "patchedDependencies: [zod@4.6.7]",
    "packages: packages/*",
    "overrides: 5",
  ].map((content) => ({ "package.json": {}, "pnpm-workspace.yaml": content }));
  const members = { ...npmWorkspace("packages/*"), "packages/zod/package.json": "{" };
  const catalog = {
    "package.json": { dependencies: { zod: "catalog:" } },
    "pnpm-workspace.yaml": "catalog: 5",
  };
  for (const config of [...manifests, ...workspaces, members, catalog]) {
    const cacheDir = tree({});
    const remote = registry(zod("4.6.7"));
    const options = { cacheDir, fetch: remote.fetch };
    const result = await ask("zod", tree(config), "safeParse", { version: "4.6.7" }, options);
    assert.equal(expect(result, "error").code, "invalid_package", JSON.stringify(config));
    assert.deepEqual(remote.requests, []);
    assert.deepEqual(files(cacheDir), []);
  }
});
