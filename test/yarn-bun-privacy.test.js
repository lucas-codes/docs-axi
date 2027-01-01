import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, registry, setEnv, text, tree, zod } from "./fixture.js";

/** @import { Tree } from "./fixture.js" */
/** @import { LookupOptions } from "../src/types.d.ts" */

const PRIVATE = "https://npm.acme.test";
const PUBLIC = "https://registry.npmjs.org";
const acme = { "package.json": { name: "@acme/db", version: "1.0.0" }, "index.js": "connect" };
const member = { "packages/app/package.json": { name: "app" } };
const locked = {
  "package-lock.json": {
    lockfileVersion: 3,
    packages: { "node_modules/@acme/db": { version: "1.0.0" } },
  },
};

const berryScope = `npmScopes:\n  acme:\n    npmRegistryServer: "${PRIVATE}"\n`;
const berryDefault = `npmRegistryServer: "${PRIVATE}"\n`;
const berryPublicScope = `npmScopes: { acme: { npmRegistryServer: "${PUBLIC}" } }\n`;
/** Yarn sends @acme to the public registry with this alone. */
const berryHome = { ".yarnrc.yml": berryDefault + berryPublicScope };
const classicScope = `"@acme:registry" "${PRIVATE}"\n`;
const classicDefault = `registry "${PRIVATE}"\n`;
const bunScope = `[install.scopes]\nacme = "${PRIVATE}"\n`;
const bunDefault = `[install]\nregistry = { url = "${PRIVATE}", token = "$TOKEN" }\n`;

/** @param {string} dir */
const files = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

/** Isolates a test from the developer's own Yarn and Bun settings.
 * @param {import("node:test").TestContext} t @param {Tree} [home] @param {Record<string, string>} [env] */
function isolate(t, home = {}, env = {}) {
  const inherited = Object.keys(process.env).filter((key) => /^(?:yarn_|bun_config_)/i.test(key));
  setEnv(t, {
    ...Object.fromEntries(inherited.map((key) => [key, ""])),
    XDG_CONFIG_HOME: "",
    HOME: tree(home),
    ...env,
  });
}

/** Two packages, public and already cached. */
async function warmCache() {
  const remote = registry(acme, zod("4.6.7"));
  const options = { cacheDir: tree({}), fetch: remote.fetch };
  await ask("@acme/db", tree({}), "connect", { version: "1.0.0" }, options);
  await ask("zod", tree({}), "safeParse", { version: "4.6.7" }, options);
  assert.equal(files(options.cacheDir).length, 2);
  remote.requests.length = 0;
  return { remote, options };
}

/** @type {Record<string, { root?: Tree, home?: Tree, env?: Record<string, string> }>} */
const privately = {
  "Berry scope": { root: { ".yarnrc.yml": berryScope } },
  "Berry default": { root: { ".yarnrc.yml": berryDefault } },
  "Berry scope beside a public default": {
    root: { ".yarnrc.yml": `npmRegistryServer: ${PUBLIC}\n${berryScope}` },
  },
  "Berry scope without its own registry": {
    root: { ".yarnrc.yml": `${berryDefault}npmScopes: { acme: { npmAlwaysAuth: true } }\n` },
  },
  "Berry registry from a variable": {
    root: { ".yarnrc.yml": `npmRegistryServer: "\${DOCS_AXI_UNSET:-${PUBLIC}}"\n` },
  },
  "Berry registry with a merge directive": {
    root: { ".yarnrc.yml": `npmRegistryServer: { onConflict: reset, value: "${PRIVATE}" }\n` },
  },
  "Berry scopes under a merge directive": {
    root: {
      ".yarnrc.yml": `npmScopes: { onConflict: reset, value: { acme: { npmRegistryServer: "${PRIVATE}" } } }\n`,
    },
  },
  "Berry scopes beside a merge directive": {
    root: {
      ".yarnrc.yml": `npmScopes: { onConflict: extend, acme: { npmRegistryServer: "${PRIVATE}" } }\n`,
    },
  },
  "Berry scope under a merge directive": {
    root: {
      ".yarnrc.yml": `npmScopes: { acme: { onConflict: hardReset, value: { npmRegistryServer: "${PRIVATE}" } } }\n`,
    },
  },
  "Berry scope registry with a merge directive": {
    root: {
      ".yarnrc.yml": `npmScopes: { acme: { npmRegistryServer: { onConflict: reset, value: "${PRIVATE}" } } }\n`,
    },
  },
  "Berry default in a file under a merge directive": {
    root: { ".yarnrc.yml": `onConflict: reset\nvalue: { npmRegistryServer: "${PRIVATE}" }\n` },
  },
  "Berry scope in a file under a merge directive": {
    root: {
      ".yarnrc.yml": `onConflict: reset\nvalue: { npmScopes: { acme: { npmRegistryServer: "${PRIVATE}" } } }\n`,
    },
  },
  "Berry public scope dropped by a merge directive on all scopes": {
    home: berryHome,
    root: { ".yarnrc.yml": "npmScopes: { onConflict: reset, value: {} }\n" },
  },
  "Berry public scope dropped by a merge directive on the scope": {
    home: berryHome,
    root: {
      ".yarnrc.yml": "npmScopes: { acme: { onConflict: reset, value: { npmAlwaysAuth: true } } }\n",
    },
  },
  "Berry public scope dropped by blank scopes": {
    home: berryHome,
    root: { ".yarnrc.yml": "npmScopes:\n" },
  },
  "Berry public scope dropped by a blank scope": {
    home: berryHome,
    root: { ".yarnrc.yml": "npmScopes:\n  acme:\n" },
  },
  "Berry in the caller's directory": { root: { "packages/app/.yarnrc.yml": berryScope } },
  "Berry user config": { home: { ".yarnrc.yml": berryScope } },
  "Berry file name from the environment": {
    root: { ".acmerc.yml": berryScope },
    env: { YARN_RC_FILENAME: ".acmerc.yml" },
  },
  "Berry registry from the environment": { env: { YARN_NPM_REGISTRY_SERVER: PRIVATE } },
  "Classic scope": { root: { ".yarnrc": classicScope } },
  "Classic default": { root: { ".yarnrc": classicDefault } },
  "Classic escaped key": { root: { ".yarnrc": `"\\u0072egistry" "${PRIVATE}"\n` } },
  "Classic in the caller's directory": { root: { "packages/app/.yarnrc": classicScope } },
  "Classic user config": { home: { ".yarnrc": classicScope } },
  "Classic argument in ~/.config/yarn": {
    home: { ".config/yarn/config": `--registry "${PRIVATE}"\n` },
  },
  "Classic file named by another": {
    root: { ".yarnrc": `--use-yarnrc "./acmerc"\n`, acmerc: classicScope },
  },
  "Classic file from the environment": {
    root: { "packages/app/acmerc": `--registry "${PRIVATE}"\n` },
    env: { YARN_CONFIG: "acmerc" },
  },
  "Classic registry from the environment": { env: { yarn_registry: PRIVATE } },
  "Classic scope from the environment": { env: { "YARN_@acme:registry": PRIVATE } },
  "Bun scope": { root: { "bunfig.toml": bunScope } },
  "Bun default": { root: { "bunfig.toml": bunDefault } },
  "Bun escaped key": { root: { "bunfig.toml": `[install]\n"\\u0072egistry" = "${PRIVATE}"\n` } },
  "Bun in the caller's directory": { root: { "packages/app/bunfig.toml": bunScope } },
  "Bun user config": { home: { ".bunfig.toml": bunScope } },
  "Bun registry from the environment": { env: { BUN_CONFIG_REGISTRY: PRIVATE } },
};

test("a registry set for Yarn or Bun keeps a private name off the network and out of the cache", async (t) => {
  isolate(t);
  const warm = await warmCache();
  const cached = files(warm.options.cacheDir);
  for (const [label, { root = {}, home, env }] of Object.entries(privately)) {
    await t.test(label, async (t) => {
      isolate(t, home, env);
      warm.remote.requests.length = 0;
      const cold = registry(acme);
      const coldOptions = { cacheDir: tree({}), fetch: cold.fetch };
      const explicit = path.join(tree({ ...member, ...root }), "packages/app");
      const fromLock = path.join(tree({ ...member, ...locked, ...root }), "packages/app");
      const go = async (
        /** @type {string} */ from,
        /** @type {{ version?: string }} */ extra,
        /** @type {LookupOptions} */ options,
      ) => {
        const result = await ask("@acme/db", from, "connect", extra, options);
        return result.status === "missing" ? result.reason : result.status;
      };
      const version = { version: "1.0.0" };
      assert.deepEqual(
        {
          explicitWarm: await go(explicit, version, warm.options),
          lockedWarm: await go(fromLock, {}, warm.options),
          explicitCold: await go(explicit, version, coldOptions),
          lockedCold: await go(fromLock, {}, coldOptions),
          requests: [...warm.remote.requests, ...cold.requests],
        },
        {
          explicitWarm: "not_public",
          lockedWarm: "not_public",
          explicitCold: "not_public",
          lockedCold: "not_public",
          requests: [],
        },
      );
      assert.deepEqual(files(coldOptions.cacheDir), []);
      assert.deepEqual(files(warm.options.cacheDir), cached);
    });
  }
});

test("user config in XDG_CONFIG_HOME keeps a private name off the network", async (t) => {
  isolate(t);
  const { remote, options } = await warmCache();
  for (const files of [{ ".bunfig.toml": bunScope }, { yarn: `--registry "${PRIVATE}"\n` }]) {
    setEnv(t, { XDG_CONFIG_HOME: tree(files) });
    const result = await ask("@acme/db", tree({}), "connect", { version: "1.0.0" }, options);
    assert.deepEqual(remote.requests, []);
    assert.equal(expect(result, "missing").reason, "not_public");
  }
});

test("a Yarn file under a merge directive keeps an unscoped private name off the network", async (t) => {
  isolate(t);
  const { remote, options } = await warmCache();
  const root = tree({
    ".yarnrc.yml": `onConflict: reset\nvalue: { npmRegistryServer: "${PRIVATE}" }\n`,
  });
  for (const cacheDir of [options.cacheDir, tree({})]) {
    const version = { version: "4.6.7" };
    const result = await ask("zod", root, "safeParse", version, { ...options, cacheDir });
    assert.deepEqual(remote.requests, []);
    assert.equal(expect(result, "missing").reason, "not_public");
  }
});

test("a Yarn scope that looks like a number keeps its private name off the network", async (t) => {
  isolate(t);
  const remote = registry({ ...acme, "package.json": { name: "@007/db", version: "1.0.0" } });
  const root = tree({
    ".yarnrc.yml": `npmScopes:\n  007:\n    npmRegistryServer: "${PRIVATE}"\n`,
  });
  const options = { fetch: remote.fetch };
  const result = await ask("@007/db", root, "connect", { version: "1.0.0" }, options);
  assert.deepEqual(remote.requests, []);
  assert.equal(expect(result, "missing").reason, "not_public");
});

test("a .yarnrc.yml that cannot be read stops the lookup without quoting its secrets", async (t) => {
  isolate(t);
  const { remote, options } = await warmCache();
  for (const content of [
    "npmAuthToken: s3cret-token\n  broken: [x\n",
    "npmAuthToken: *s3cret-token\n",
    "npmScopes: s3cret-token\n",
  ]) {
    const root = tree({ ".yarnrc.yml": content });
    const result = await ask("@acme/db", root, "connect", { version: "1.0.0" }, options);
    assert.deepEqual(remote.requests, []);
    assert.equal(expect(result, "error").code, "invalid_package");
    assert.doesNotMatch(JSON.stringify(result), /s3cret/);
    assert.match(JSON.stringify(result), /\.yarnrc\.yml/);
  }
});

test("Yarn and Bun settings that leave the registry public keep published lookups working", async (t) => {
  isolate(t);
  const { remote, options } = await warmCache();
  const db = { name: "@acme/db", query: "connect", version: "1.0.0" };
  const other = { name: "zod", query: "safeParse", version: "4.6.7" };
  const reset = `{ onConflict: reset, value: { npmRegistryServer: "${PRIVATE}" } }`;
  /** @type {[typeof db, Tree, Record<string, string>?][]} */
  const cases = [
    [other, { ".yarnrc.yml": berryScope }],
    [db, { ".yarnrc.yml": "nodeLinker: node-modules\n" }],
    [db, { ".yarnrc.yml": "" }],
    [db, { ".yarnrc.yml": "npmScopes:\n" }],
    [db, { ".yarnrc.yml": `npmPublishRegistry: "${PRIVATE}"\n` }],
    [db, { ".yarnrc.yml": berryDefault + berryPublicScope }],
    [other, { ".yarnrc.yml": `npmScopes: { onConflict: reset, value: { acme: ${reset} } }\n` }],
    [db, { ".yarnrc.yml": `npmScopes: { elsewhere: ${reset} }\n` }],
    [db, { ".yarnrc.yml": "npmScopes:\n  acme:\n" }],
    [db, { ".yarnrc.yml": "packageExtensions: { onConflict: reset, value: {} }\n" }],
    [db, { ".yarnrc": 'yarn-path ".yarn/releases/yarn.cjs"\n' }],
    [db, { "bunfig.toml": '[test]\npreload = ["./setup.ts"]\n' }],
    [db, {}, { YARN_NPM_REGISTRY_SERVER: PUBLIC }],
    [db, {}, { YARN_CACHE_FOLDER: "/tmp/yarn" }],
  ];
  for (const [{ name, query, version }, root, env] of cases) {
    await t.test(JSON.stringify([name, root, env]), async (t) => {
      isolate(t, {}, env);
      const result = await ask(name, tree(root), query, { version }, options);
      assert.equal(expect(result, "evidence").freshness.cache, "hit");
      assert.deepEqual(remote.requests, []);
    });
  }
});

test("an installed private package is still read locally beside Yarn and Bun settings", async (t) => {
  isolate(t);
  const remote = registry(acme);
  const root = tree({
    ".yarnrc.yml": berryScope,
    ".yarnrc": classicScope,
    "bunfig.toml": bunScope,
    "node_modules/@acme/db/package.json": { name: "@acme/db", version: "1.0.0" },
    "node_modules/@acme/db/index.js": "export const connect = 'local';\n",
  });
  const result = await ask("@acme/db", root, "connect", {}, { fetch: remote.fetch });
  assert.match(text(expect(result, "evidence")), /local/);
  assert.deepEqual(remote.requests, []);
});
