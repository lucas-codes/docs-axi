import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  ask,
  expect,
  registry,
  run,
  setEnv,
  sri,
  tarball,
  text,
  tree,
  under,
  zod,
} from "./fixture.js";

/** @param {string} dir */
const files = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));

test("an edited install is never answered from cache", async () => {
  const root = tree(under("node_modules/zod", zod("4.6.7")));
  const cacheDir = tree({});
  await ask("zod", root, "safeParse", {}, { cacheDir });
  fs.appendFileSync(
    path.join(root, "node_modules/zod/classic.d.cts"),
    "export declare function patchedIn(): void;\n",
  );
  const hit = expect(await ask("zod", root, "patchedIn", {}, { cacheDir }), "evidence");
  assert.equal(hit.freshness.cache, "bypass");
  assert.deepEqual(files(cacheDir), []);
});

test("registry evidence is shared across repos and split by version and subpath", async () => {
  const cacheDir = tree({});
  const remote = registry(zod("4.6.7"), zod("3.25.0"));
  const options = { cacheDir, fetch: remote.fetch };
  const first = expect(
    await ask("zod", tree({}), "safeParse", { version: "4.6.7" }, options),
    "evidence",
  );
  assert.equal(first.freshness.cache, "miss");
  const fetched = remote.requests.length;
  const second = expect(
    await ask("zod", tree({}), "issues", { version: "4.6.7" }, options),
    "evidence",
  );
  assert.equal(second.freshness.cache, "hit");
  assert.equal(second.freshness.observedAt, first.freshness.observedAt);
  assert.equal(remote.requests.length, fetched);

  const old = expect(
    await ask("zod", tree({}), "safeParse", { version: "3.25.0" }, options),
    "evidence",
  );
  assert.match(text(old), /marker-3\.25\.0/);
  const v3 = expect(
    await ask("zod/v3", tree({}), "safeParse", { version: "4.6.7" }, options),
    "evidence",
  );
  assert.match(text(v3), /errors/);
  assert.equal(files(cacheDir).length, 3);
});

test("a damaged cache entry is fetched again", async () => {
  const cacheDir = tree({});
  const { fetch } = registry(zod("4.6.7"));
  const go = () => ask("zod", tree({}), "safeParse", { version: "4.6.7" }, { cacheDir, fetch });
  await go();
  const [file] = files(cacheDir);
  assert.ok(file);
  const good = fs.readFileSync(file, "utf8");
  for (const damage of [good.slice(0, 40), good.replace("marker-4", "marker-9")]) {
    fs.writeFileSync(file, damage);
    const hit = expect(await go(), "evidence");
    assert.equal(hit.freshness.cache, "miss");
    assert.match(text(hit), /marker-4/);
  }
});

test("an explicit version never falls back to the installed one", async () => {
  const root = tree(under("node_modules/zod", zod("4.6.7")));
  const miss = expect(await ask("zod", root, "safeParse", { version: "4.9.9" }), "missing");
  assert.equal(miss.reason, "version_not_published");
});

test("tampered registry bytes are rejected and not cached", async () => {
  const cacheDir = tree({});
  const remote = registry(zod("4.6.7"));
  const url = [...remote.routes.keys()].find((key) => key.endsWith(".tgz"));
  assert.ok(url);
  remote.routes.set(url, Buffer.from("tampered"));
  const result = await ask(
    "zod",
    tree({}),
    "safeParse",
    { version: "4.6.7" },
    { cacheDir, fetch: remote.fetch },
  );
  assert.equal(expect(result, "error").code, "integrity_mismatch");
  assert.deepEqual(files(cacheDir), []);
});

test("private packages never reach the network or the cache", async () => {
  const cacheDir = tree({});
  const remote = registry();
  const workspace = tree({
    "package.json": {},
    "node_modules/@acme/ui": { link: "../../packages/ui" },
    "packages/ui/package.json": { name: "@acme/ui", version: "1.0.0", main: "index.js" },
    "packages/ui/index.js": "export const Button = 1;\n",
  });
  const options = { cacheDir, fetch: remote.fetch };
  expect(await ask("@acme/ui", workspace, "Button", {}, options), "evidence");
  const explicit = await ask("@acme/ui", workspace, "Button", { version: "1.0.0" }, options);
  assert.equal(expect(explicit, "missing").reason, "not_public");

  for (const npmrc of [
    "@acme:registry=https://npm.acme.test\n",
    "registry = https://npm.acme.test/\n",
  ]) {
    const scoped = tree({ ".npmrc": npmrc, "apps/web/package.json": {} });
    const from = path.join(scoped, "apps/web");
    const result = await ask("@acme/db", from, "connect", { version: "1.0.0" }, options);
    assert.equal(expect(result, "missing").reason, "not_public");
  }

  const git = tree({
    "package.json": {},
    "package-lock.json": {
      lockfileVersion: 3,
      packages: {
        "node_modules/fork": {
          version: "1.0.0",
          resolved: "git+ssh://git@github.test/acme/fork.git#abc",
        },
      },
    },
  });
  assert.equal(expect(await ask("fork", git, "x1", {}, options), "missing").reason, "not_public");
  assert.deepEqual(remote.requests, []);
  assert.deepEqual(files(cacheDir), []);
});

/** @acme/db and zod, both public and already cached. */
async function warmCache() {
  const acme = { "package.json": { name: "@acme/db", version: "1.0.0" }, "index.js": "connect" };
  const remote = registry(acme, zod("4.6.7"));
  const options = { cacheDir: tree({}), fetch: remote.fetch };
  await ask("@acme/db", tree({}), "connect", { version: "1.0.0" }, options);
  await ask("zod", tree({}), "safeParse", { version: "4.6.7" }, options);
  assert.equal(files(options.cacheDir).length, 2);
  remote.requests.length = 0;
  return { remote, options };
}

/** Callers inside a standalone private package that is also named @acme/db. */
function insidePrivatePackage() {
  const manifest = { name: "@acme/db", version: "1.0.0", private: true };
  const nested = tree({
    "package.json": { ...manifest, exports: "./entry.js" },
    "entry.js": "export const connect = 1;\n",
    "dist/package.json": { type: "module" },
    "dist/esm/client.mts": "",
  });
  const yaml = tree({
    "package.yaml": 'name: "@acme/db"\nversion: 1.0.0\nprivate: true\n',
    "src/a.js": "",
  });
  const locked = tree({
    "package.json": { ...manifest, dependencies: { db: "npm:@acme/db@1.0.0" } },
    "package-lock.json": {
      lockfileVersion: 3,
      packages: { "node_modules/db": { name: "@acme/db", version: "1.0.0" } },
    },
  });
  return /** @type {const} */ ([
    ["its root", "@acme/db", nested],
    ["a subpath", "@acme/db/sub", nested],
    ["a file below a nameless manifest", "@acme/db", path.join(nested, "dist/esm/client.mts")],
    ["no exports", "@acme/db", tree({ "package.json": manifest })],
    ["package.yaml", "@acme/db", yaml],
    ["a directory below package.yaml", "@acme/db", path.join(yaml, "src")],
    ["an alias of its name", "db", locked],
  ]);
}

test("a standalone private package's own name never reaches the network or the cache", async () => {
  for (const [caller, specifier, from] of insidePrivatePackage()) {
    const { remote, options } = await warmCache();
    const cached = files(options.cacheDir);
    const cold = { ...options, cacheDir: tree({}) };
    for (const [state, lookupOptions] of Object.entries({ cold, warm: options })) {
      const result = await ask(specifier, from, "connect", { version: "1.0.0" }, lookupOptions);
      assert.deepEqual(remote.requests, [], `${caller}, ${state}`);
      assert.equal(expect(result, "missing").reason, "not_public", `${caller}, ${state}`);
    }
    assert.deepEqual(files(cold.cacheDir), [], caller);
    assert.deepEqual(files(options.cacheDir), cached, caller);
  }
});

test("a package stays public unless a private manifest above the caller has its name", async () => {
  const manifest = { name: "@acme/db", version: "1.0.0" };
  const below = { "packages/db/package.json": { ...manifest, private: true }, "apps/a.js": "" };
  for (const from of [
    tree({ "package.json": manifest }),
    tree({ "package.json": { ...manifest, private: false } }),
    tree({ "package.json": { name: "@acme/app", private: true } }),
    tree({ "package.json": { private: true } }),
    tree(below),
    path.join(tree(below), "apps"),
  ]) {
    const { remote, options } = await warmCache();
    const ownCache = { ...options, cacheDir: tree({}) };
    const cold = await ask("@acme/db", from, "connect", { version: "1.0.0" }, ownCache);
    assert.equal(expect(cold, "evidence").freshness.cache, "miss");
    remote.requests.length = 0;
    const warm = await ask("@acme/db", from, "connect", { version: "1.0.0" }, options);
    assert.equal(expect(warm, "evidence").freshness.cache, "hit");
    assert.deepEqual(remote.requests, []);
  }
});

const PRIVATE = "https://npm.acme.test/";
const PUBLIC = "https://registry.npmjs.org/";

test("a private registry is honored however .npmrc spells its key", async (t) => {
  setEnv(t, { DOCS_AXI_SCOPE: "@acme", DOCS_AXI_KEY: "@acme:registry" });
  const { remote, options } = await warmCache();
  for (const key of [
    '"@acme:registry"',
    "'@acme:registry'",
    `'"@acme:registry"'`,
    '"registry"',
    "'registry'",
    String.raw`"\u0040acme:registry"`,
    "@acme:registry;note",
    "@acme:registry#note",
    "@acme:registry[]",
    "registry[]",
    "a=b\r@acme:registry",
    "[section]\n@acme:registry",
    `\${DOCS_AXI_SCOPE}:registry`,
    `"\${DOCS_AXI_SCOPE}:registry"`,
    `\${DOCS_AXI_KEY}`,
    `\${DOCS_AXI_SCOPE?}:registry`,
    `\${DOCS_AXI_UNSET}:registry`,
    `@\${DOCS_AXI_UNSET}:registry`,
    `\${DOCS_AXI_UNSET:-@acme}:registry`,
    `\${DOCS_AXI_UNSET?}registry`,
  ]) {
    const root = tree({ ".npmrc": `${key}=${PRIVATE}\n` });
    const result = await ask("@acme/db", root, "connect", { version: "1.0.0" }, options);
    assert.equal(result.status === "missing" && result.reason, "not_public", key);
  }
  assert.deepEqual(remote.requests, []);
});

test("a public scope hides a private default only where npm and pnpm agree that it applies", async (t) => {
  setEnv(t, { DOCS_AXI_SCOPE: "@acme" });
  const { remote, options } = await warmCache();
  const go = (/** @type {string} */ scoped) => {
    const root = tree({ ".npmrc": `registry=${PRIVATE}\n${scoped}\n` });
    return ask("@acme/db", root, "connect", { version: "1.0.0" }, options);
  };
  const scope = `@acme:registry=${PUBLIC}`;
  for (const scoped of [
    `[section]\n${scope}`,
    `; ${scope}`,
    `# ${scope}`,
    `${scope}\n@acme:registry=`,
    `${scope}\n"@acme:registry"=""`,
    `\${DOCS_AXI_SCOPE}:registry=${PUBLIC}`,
    `\${DOCS_AXI_UNSET}:registry=${PUBLIC}`,
  ]) {
    const result = await go(scoped);
    assert.equal(result.status === "missing" && result.reason, "not_public", scoped);
  }
  for (const scoped of [scope, `"@acme:registry"=${PUBLIC}`, `'@acme:registry'=${PUBLIC}`])
    assert.equal(expect(await go(scoped), "evidence").freshness.cache, "hit", scoped);
  assert.deepEqual(remote.requests, []);
});

test("a private registry that npm reaches through its scope setting is honored", async (t) => {
  const { remote, options } = await warmCache();
  const other = `@other:registry=${PRIVATE}`;
  const userconfig = path.join(tree({ rc: "scope=@other\n" }), "rc");
  /** @type {[string, Record<string, string>][]} */
  const cases = [
    [`scope=@other\n${other}`, {}],
    [`scope=other\n${other}`, {}],
    [`'scope' = "@other"\n${other}`, {}],
    [`scope="\\u0040other"\n${other}`, {}],
    [`scope=@other ; note\n${other}`, {}],
    [`scope=\${DOCS_AXI_SCOPE}\n${other}`, { DOCS_AXI_SCOPE: "@other" }],
    [`scope=\${DOCS_AXI_SCOPE?}\n${other}`, { DOCS_AXI_SCOPE: "other" }],
    [`scope=\${DOCS_AXI_UNSET}\n${other}`, {}],
    [`scope=@other\n${other}\nregistry=${PUBLIC}`, {}],
    [other, { npm_config_scope: "@other" }],
    [other, { NPM_CONFIG_SCOPE: "other" }],
    [other, { npm_config_userconfig: userconfig }],
    ["", { npm_config_scope: "@other", "npm_config_@other:registry": PRIVATE }],
  ];
  for (const [npmrc, env] of cases) {
    await t.test(JSON.stringify([npmrc, env]), async (t) => {
      setEnv(t, env);
      const root = tree({ ".npmrc": npmrc });
      for (const [name, version] of /** @type {const} */ ([
        ["@acme/db", "1.0.0"],
        ["zod", "4.6.7"],
      ])) {
        const result = await ask(name, root, "connect", { version }, options);
        assert.equal(result.status === "missing" && result.reason, "not_public", name);
      }
      assert.deepEqual(remote.requests, []);
    });
  }
});

test("npm's scope setting leaves a package usable when its registry is public", async () => {
  const { remote, options } = await warmCache();
  for (const [npmrc, name, query, version] of /** @type {const} */ ([
    ["scope=@other", "zod", "safeParse", "4.6.7"],
    ["scope=\n@other:registry=https://npm.acme.test/", "zod", "safeParse", "4.6.7"],
    [`scope=@acme\n@acme:registry=${PUBLIC}`, "zod", "safeParse", "4.6.7"],
    [
      `scope=@other\n@other:registry=${PRIVATE}\n@acme:registry=${PUBLIC}`,
      "@acme/db",
      "connect",
      "1.0.0",
    ],
  ])) {
    const root = tree({ ".npmrc": npmrc });
    const hit = expect(await ask(name, root, query, { version }, options), "evidence");
    assert.equal(hit.freshness.cache, "hit", npmrc);
  }
  assert.deepEqual(remote.requests, []);
});

test("a public scope never hides a private default from another source", async (t) => {
  const { remote, options } = await warmCache();
  const workspace = { "package.json": { workspaces: ["packages/*"] } };
  const member = { "packages/app/package.json": { name: "app" } };
  const scope = `@acme:registry=${PUBLIC}`;
  const registryRc = `registry=${PRIVATE}`;
  const scopeFile = path.join(tree({ rc: scope }), "rc");
  const defaultFile = path.join(tree({ rc: registryRc }), "rc");
  const pnpmScope = `registries: {"@acme": "${PUBLIC}"}\n`;
  /** @type {Record<string, [import("./fixture.js").Tree, Record<string, string>]>} */
  const cases = {
    "scope in a workspace member": [{ ".npmrc": registryRc, "packages/app/.npmrc": scope }, {}],
    "scope in an ancestor": [{ ".npmrc": scope, "packages/app/.npmrc": registryRc }, {}],
    "scope in a member, default in user config": [
      { "packages/app/.npmrc": scope },
      { npm_config_userconfig: defaultFile },
    ],
    "scope in user config": [{ ".npmrc": registryRc }, { npm_config_userconfig: scopeFile }],
    "scope in a member, default in the environment": [
      { "packages/app/.npmrc": scope },
      { npm_config_registry: PRIVATE },
    ],
    "scope in npm's environment, default in pnpm's": [
      {},
      { pnpm_config_registry: PRIVATE, "npm_config_@acme:registry": PUBLIC },
    ],
    "scope in pnpm's environment, default in npm's": [
      {},
      { npm_config_registry: PRIVATE, "pnpm_config_@acme:registry": PUBLIC },
    ],
    "scope and default in pnpm's environment": [
      {},
      { pnpm_config_registry: PRIVATE, "pnpm_config_@acme:registry": PUBLIC },
    ],
    "scope in pnpm-workspace.yaml": [
      { ".npmrc": registryRc, "pnpm-workspace.yaml": pnpmScope },
      {},
    ],
    "scope beside the default, emptied by a member": [
      { ".npmrc": `${registryRc}\n${scope}`, "packages/app/.npmrc": "@acme:registry=" },
      {},
    ],
    "scope in a member, private npm scope fallback in the root": [
      { ".npmrc": `scope=@other\n@other:registry=${PRIVATE}`, "packages/app/.npmrc": scope },
      {},
    ],
  };
  for (const [label, [files, env]] of Object.entries(cases)) {
    await t.test(label, async (t) => {
      setEnv(t, env);
      const root = tree({ ...workspace, ...member, ...files });
      const from = path.join(root, "packages/app");
      const result = await ask("@acme/db", from, "connect", { version: "1.0.0" }, options);
      assert.equal(result.status === "missing" && result.reason, "not_public");
      assert.deepEqual(remote.requests, []);
    });
  }
});

test("a public scope hides a private default that is set beside it", async (t) => {
  const { remote, options } = await warmCache();
  const both = `registry=${PRIVATE}\n@acme:registry=${PUBLIC}`;
  const userconfig = path.join(tree({ rc: both }), "rc");
  /** @type {[import("./fixture.js").Tree, Record<string, string>][]} */
  const cases = [
    [{ ".npmrc": both, "packages/app/package.json": {} }, {}],
    [{ ".npmrc": both, "packages/app/.npmrc": `registry=${PUBLIC}` }, {}],
    [{}, { npm_config_userconfig: userconfig }],
    [{}, { npm_config_registry: PRIVATE, "npm_config_@acme:registry": PUBLIC }],
    [
      {
        "pnpm-workspace.yaml": `registries: {default: "${PRIVATE}", "@acme": "${PUBLIC}"}\n`,
      },
      {},
    ],
  ];
  for (const [files, env] of cases) {
    await t.test(JSON.stringify([files, Object.keys(env)]), async (t) => {
      setEnv(t, env);
      const from = path.join(tree({ "packages/app/index.js": "", ...files }), "packages/app");
      const hit = expect(
        await ask("@acme/db", from, "connect", { version: "1.0.0" }, options),
        "evidence",
      );
      assert.equal(hit.freshness.cache, "hit");
      assert.deepEqual(remote.requests, []);
    });
  }
});

test("auth settings and other scopes in .npmrc leave a public package usable", async (t) => {
  setEnv(t, { DOCS_AXI_SCOPE: "@other" });
  const { remote, options } = await warmCache();
  const root = tree({
    ".npmrc": `; comment
//registry.npmjs.org/:_authToken=\${NPM_TOKEN}
//\${DOCS_AXI_UNSET}/:_authToken=\${NPM_TOKEN}
"//npm.acme.test/:_password"="c2VjcmV0=="
ca[]="-----BEGIN CERTIFICATE-----"
\${DOCS_AXI_SCOPE}:registry=${PRIVATE}
"@private:registry"=${PRIVATE}
"registry"=${PUBLIC}
`,
  });
  for (const [name, query, version] of /** @type {const} */ ([
    ["@acme/db", "connect", "1.0.0"],
    ["zod", "safeParse", "4.6.7"],
  ])) {
    const hit = expect(await ask(name, root, query, { version }, options), "evidence");
    assert.equal(hit.freshness.cache, "hit");
  }
  assert.deepEqual(remote.requests, []);
});

test("a registry set through the environment is private in any letter case", async (t) => {
  const userconfig = path.join(tree({ rc: "@acme:registry=https://npm.acme.test\n" }), "rc");
  const globalconfig = path.join(tree({ rc: "registry=https://npm.acme.test\n" }), "rc");
  for (const env of [
    { npm_config_registry: "https://npm.acme.test/" },
    { NPM_CONFIG_REGISTRY: "https://npm.acme.test/" },
    { Npm_Config_Registry: "https://npm.acme.test/" },
    { npm_config_registry: "https://registry.npmjs.org/", NPM_CONFIG_REGISTRY: "https://n.test/" },
    { pnpm_config_registry: "https://npm.acme.test/" },
    { "npm_config_@acme:registry": "https://npm.acme.test/" },
    { npm_config_userconfig: userconfig },
    { NPM_CONFIG_USERCONFIG: userconfig },
    { NPM_CONFIG_GLOBALCONFIG: globalconfig },
  ]) {
    await t.test(JSON.stringify(Object.keys(env)), async (t) => {
      setEnv(t, env);
      const remote = registry();
      const options = { fetch: remote.fetch };
      const result = await ask("@acme/db", tree({}), "connect", { version: "1.0.0" }, options);
      assert.deepEqual(remote.requests, []);
      assert.equal(expect(result, "missing").reason, "not_public");
    });
  }
});

test("a private registry is honored however npm or pnpm is pointed at its config file", async (t) => {
  const rc = `@acme:registry=${PRIVATE}`;
  const empty = path.join(tree({ rc: "" }), "rc");
  const absolute = path.join(tree({ rc }), "rc");
  /** @type {Record<string, [home: import("./fixture.js").Tree, root: import("./fixture.js").Tree, env?: Record<string, string>]>} */
  const cases = {
    // Only npm's own variable, in a letter case that every pnpm reads too, replaces ~/.npmrc.
    "npm's default beside pnpm's variable": [
      { ".npmrc": rc },
      {},
      { pnpm_config_userconfig: empty },
    ],
    "pnpm's default beside a mixed-case variable": [
      { ".npmrc": rc },
      {},
      { Npm_Config_Userconfig: empty },
    ],
    "pnpm's default beside a project redirect": [
      { ".npmrc": rc },
      { ".npmrc": `userconfig=${empty}` },
    ],
    "user config under ~": [{ customrc: rc }, {}, { npm_config_userconfig: "~/customrc" }],
    "user config under a variable": [
      { customrc: rc },
      {},
      { npm_config_userconfig: `\${HOME}/customrc` },
    ],
    "user config after an optional variable": [
      { customrc: rc },
      {},
      { npm_config_userconfig: `\${DOCS_AXI_UNSET?}~/customrc` },
    ],
    "user config that only pnpm 10 can resolve": [
      {},
      {},
      { npm_config_userconfig: `\${DOCS_AXI_UNSET:-${absolute}}` },
    ],
    "pnpm's user config under ~": [{ customrc: rc }, {}, { pnpm_config_userconfig: "~/customrc" }],
    "pnpm's auth file": [{}, {}, { pnpm_config_npmrc_auth_file: absolute }],
    "global config under ~": [{ customrc: rc }, {}, { npm_config_globalconfig: "~/customrc" }],
    "global config under a variable": [
      { customrc: rc },
      {},
      { npm_config_globalconfig: `\${HOME}/customrc` },
    ],
    "relative to the consumer": [
      {},
      { "packages/app/customrc": rc },
      { npm_config_userconfig: "customrc" },
    ],
    "relative to the workspace root": [
      {},
      { "config/customrc": rc },
      { npm_config_globalconfig: "./config/customrc" },
    ],
    "project redirect": [{ customrc: rc }, { ".npmrc": "userconfig = ~/customrc ; note" }],
    "quoted project redirect": [{ customrc: rc }, { ".npmrc": `userconfig="\${HOME}/customrc"` }],
    "relative project redirect": [{}, { ".npmrc": "userconfig=customrc", customrc: rc }],
    "project redirect of the global config": [
      { customrc: rc },
      { ".npmrc": "globalconfig=~/customrc" },
    ],
    "user redirect of the global config": [
      { ".npmrc": "globalconfig=~/customrc", customrc: rc },
      {},
    ],
    "redirect through two files": [
      { first: "globalconfig=~/customrc", customrc: rc },
      { ".npmrc": "userconfig=~/first" },
    ],
  };
  const warm = await warmCache();
  const cached = files(warm.options.cacheDir);
  for (const [label, [home, root, env]] of Object.entries(cases)) {
    await t.test(label, async (t) => {
      setEnv(t, { HOME: tree(home), ...env });
      const from = path.join(tree({ "packages/app/package.json": {}, ...root }), "packages/app");
      const cold = registry({
        "package.json": { name: "@acme/db", version: "1.0.0" },
        "index.js": "connect",
      });
      const coldOptions = { cacheDir: tree({}), fetch: cold.fetch };
      const go = async (/** @type {import("../src/types.d.ts").LookupOptions} */ options) => {
        const result = await ask("@acme/db", from, "connect", { version: "1.0.0" }, options);
        return result.status === "missing" ? result.reason : result.status;
      };
      assert.deepEqual(
        { cold: await go(coldOptions), warm: await go(warm.options) },
        { cold: "not_public", warm: "not_public" },
      );
      assert.deepEqual([...cold.requests, ...warm.remote.requests], []);
      assert.deepEqual(files(coldOptions.cacheDir), []);
      assert.deepEqual(files(warm.options.cacheDir), cached);
    });
  }
});

test("a config file that npm does not read leaves a public package usable", async (t) => {
  const { remote, options } = await warmCache();
  const rc = `@acme:registry=${PRIVATE}`;
  const home = { ".npmrc": rc, publicrc: `registry=${PUBLIC}` };
  /** @type {[import("./fixture.js").Tree, Record<string, string>][]} */
  const cases = [
    [home, { npm_config_userconfig: "~/publicrc" }],
    [home, { NPM_CONFIG_USERCONFIG: "~/publicrc" }],
    [{ customrc: rc }, { npm_config_userconfig: "~/missing" }],
    [{ customrc: rc }, { npm_config_userconfig: "~/" }],
    [{ customrc: rc }, { npm_config_globalconfig: " " }],
  ];
  for (const [home, env] of cases) {
    await t.test(JSON.stringify(env), async (t) => {
      setEnv(t, { HOME: tree(home), ...env });
      const result = await ask("@acme/db", tree({}), "connect", { version: "1.0.0" }, options);
      assert.equal(expect(result, "evidence").freshness.cache, "hit");
      assert.deepEqual(remote.requests, []);
    });
  }
});

test("a scoped registry variable counts for every name that npm or pnpm may read in it", async (t) => {
  // npm lowercases the variable and turns `_` into `-`. pnpm 10 reads it as it is written.
  const names = ["@my-org/demo", "@my_org/demo", "@My_Org/demo", "@acme/db"];
  const remote = registry(
    ...names.map((name) => ({ "package.json": { name, version: "1.0.0" }, "index.js": "connect" })),
  );
  const options = { cacheDir: tree({}), fetch: remote.fetch };
  const go = (/** @type {string} */ name) =>
    ask(name, tree({}), "connect", { version: "1.0.0" }, options);
  for (const name of names) expect(await go(name), "evidence");
  const cached = files(options.cacheDir);
  remote.requests.length = 0;

  const privateDefault = { npm_config_registry: PRIVATE };
  /** @type {[string, Record<string, string>, "private" | "public"][]} */
  const cases = [
    ["@my-org/demo", { "npm_config_@my_org:registry": PRIVATE }, "private"],
    ["@my-org/demo", { "NPM_CONFIG_@MY_ORG:REGISTRY": PRIVATE }, "private"],
    ["@my_org/demo", { "npm_config_@my_org:registry": PRIVATE }, "private"],
    ["@my_org/demo", { "npm_config_@My_Org:registry": PRIVATE }, "private"],
    ["@My_Org/demo", { "npm_config_@My_Org:registry": PRIVATE }, "private"],
    [
      "@acme/db",
      { npm_config_scope: "@my-org", "npm_config_@my_org:registry": PRIVATE },
      "private",
    ],
    ["@my-org/demo", { ...privateDefault, "npm_config_@my_org:registry": PUBLIC }, "private"],
    ["@my_org/demo", { ...privateDefault, "npm_config_@my_org:registry": PUBLIC }, "private"],
    ["@acme/db", { ...privateDefault, "npm_config_@Acme:registry": PUBLIC }, "private"],
    ["@my-org/demo", { ...privateDefault, "npm_config_@my-org:registry": PUBLIC }, "public"],
    ["@my_org/demo", { "npm_config_@my-org:registry": PRIVATE }, "public"],
    ["@acme/db", { "npm_config_@my_org:registry": PRIVATE }, "public"],
  ];
  for (const [name, env, expected] of cases) {
    await t.test(JSON.stringify([name, env]), async (t) => {
      setEnv(t, env);
      const result = await go(name);
      if (expected === "private") assert.equal(expect(result, "missing").reason, "not_public");
      else assert.equal(expect(result, "evidence").freshness.cache, "hit");
      assert.deepEqual(remote.requests, []);
      assert.deepEqual(files(options.cacheDir), cached);
    });
  }
});

test("an empty registry variable is ignored, as npm does", async (t) => {
  setEnv(t, { NPM_CONFIG_REGISTRY: "", NPM_CONFIG_USERCONFIG: "" });
  const { fetch } = registry(zod("4.6.7"));
  expect(await ask("zod", tree({}), "safeParse", { version: "4.6.7" }, { fetch }), "evidence");
});

test("a patched dependency is not replaced by its pristine release", async () => {
  const lock = `lockfileVersion: '9.0'
patchedDependencies:
  zod@4.6.7: abc
importers:
  .:
    dependencies:
      zod: {specifier: 4.6.7, version: 4.6.7(patch_hash=abc)}
packages:
  zod@4.6.7:
    resolution: {integrity: sha512-x}
`;
  const remote = registry(zod("4.6.7"));
  const root = tree({ "package.json": {}, "pnpm-lock.yaml": lock });
  const miss = expect(await ask("zod", root, "safeParse", {}, { fetch: remote.fetch }), "missing");
  assert.equal(miss.reason, "patched_not_installed");
  assert.deepEqual(remote.requests, []);

  const installed = tree({
    "package.json": {},
    "pnpm-lock.yaml": lock,
    ...under("node_modules/zod", zod("4.6.7")),
  });
  const hit = expect(await ask("zod", installed, "safeParse"), "evidence");
  assert.equal(/** @type {any} */ (hit.identity).patched, true);

  const patchPackage = tree({
    "package.json": {},
    "package-lock.json": { lockfileVersion: 3, packages: {} },
    "patches/zod+4.6.7.patch": "",
    ...under("node_modules/zod", zod("4.6.7")),
  });
  for (const from of [root, installed, patchPackage]) {
    for (const version of ["4.6.7", "4.7.0"]) {
      const explicit = await ask("zod", from, "safeParse", { version }, { fetch: remote.fetch });
      const { message, next } = expect(explicit, "missing");
      assert.match(message, /patched/);
      assert.doesNotMatch(next.join("\n"), /--version/);
    }
  }
  assert.deepEqual(remote.requests, []);
});

test("a patch-package patch counts for every caller below it, with or without a lockfile", async () => {
  const cacheDir = tree({});
  const remote = registry(zod("4.6.7"), zod("4.7.0"));
  const options = { cacheDir, fetch: remote.fetch };
  const patch = { "package.json": {}, "patches/zod+4.6.7.patch": "", "apps/web/src/a.js": "" };
  const lock = { lockfileVersion: 3, packages: {} };
  const installed = under("node_modules/zod", zod("4.6.7"));
  for (const files of [
    { ...patch, ...installed },
    { ...patch, ...installed, "apps/web/package-lock.json": lock },
    { ...installed, "package-lock.json": lock, "apps/web/patches/zod+4.6.7.patch": "" },
  ]) {
    const from = path.join(tree({ "apps/web/src/a.js": "", ...files }), "apps/web/src/a.js");
    const hit = expect(await ask("zod", from, "safeParse", {}, options), "evidence");
    assert.equal(/** @type {any} */ (hit.identity).patched, true);
    for (const version of ["4.6.7", "4.7.0"]) {
      const miss = expect(await ask("zod", from, "safeParse", { version }, options), "missing");
      assert.equal(miss.reason, "not_public");
      assert.match(miss.message, /patched/);
    }
  }
  const from = path.join(tree(patch), "apps/web");
  const miss = await ask("zod", from, "safeParse", { version: "4.6.7" }, options);
  assert.equal(expect(miss, "missing").reason, "patched_not_installed");
  assert.deepEqual(remote.requests, []);
  assert.deepEqual(files(cacheDir), []);
});

test("an explicit version of a linked or locally locked package is not requested", async () => {
  const remote = registry(zod("4.6.7"));
  const npm = (/** @type {object} */ entry) =>
    tree({
      "package.json": {},
      "package-lock.json": { lockfileVersion: 3, packages: { "node_modules/zod": entry } },
    });
  const pnpm = tree({
    "package.json": {},
    "pnpm-lock.yaml":
      "lockfileVersion: '9.0'\nimporters:\n  .:\n    dependencies:\n      zod: {specifier: 'workspace:*', version: 'link:../zod'}\n",
  });
  for (const from of [
    npm({ link: true, resolved: "packages/zod" }),
    npm({ version: "4.6.7", resolved: "file:../zod.tgz" }),
    pnpm,
  ]) {
    const options = { fetch: remote.fetch };
    const miss = await ask("zod", from, "safeParse", { version: "4.6.7" }, options);
    assert.equal(expect(miss, "missing").reason, "not_public");
  }
  assert.deepEqual(remote.requests, []);
});

/** Serves `archive` as `right@1.0.0`, with a hash that matches it. @param {Buffer} archive */
function servedAsRight(archive) {
  const remote = registry();
  const url = "https://registry.npmjs.org/right/-/right-1.0.0.tgz";
  const dist = { tarball: url, integrity: sri(archive) };
  const metadata = { name: "right", version: "1.0.0", dist };
  remote.routes.set(url, archive);
  remote.routes.set(
    "https://registry.npmjs.org/right/1.0.0",
    Buffer.from(JSON.stringify(metadata)),
  );
  return remote;
}

test("a tarball that holds another package or version is rejected and not cached", async () => {
  for (const manifest of [
    { name: "wrong", version: "2.0.0" },
    { name: "wrong", version: "1.0.0" },
    { name: "right", version: "2.0.0" },
    {},
  ]) {
    const cacheDir = tree({});
    const { fetch } = servedAsRight(
      tarball({ "package.json": manifest, "index.js": "export const wrongValue = 1;\n" }),
    );
    const options = { cacheDir, fetch };
    const result = await ask("right", tree({}), "wrongValue", { version: "1.0.0" }, options);
    assert.equal(expect(result, "error").code, "integrity_mismatch");
    assert.deepEqual(files(cacheDir), []);
  }
});

test("a version that npm normalized on publish still matches its tarball", async () => {
  for (const version of ["v1.0.0", "1.0.0+build.5"]) {
    const { fetch } = servedAsRight(
      tarball({
        "package.json": { name: "right", version },
        "index.js": "export const rightValue = 1;\n",
      }),
    );
    expect(await ask("right", tree({}), "rightValue", { version: "1.0.0" }, { fetch }), "evidence");
  }
});

test("an entry cached under older release or resolution rules is not reused", async () => {
  const cacheDir = tree({});
  const conditions = ["import", "node"];
  const variant = createHash("sha256")
    .update(JSON.stringify(["right", "1.0.0", ".", conditions]))
    .digest("hex");
  const body = JSON.stringify({
    corpus: {
      entry: { runtime: "index.js" },
      files: [{ path: "index.js", kind: "runtime", scope: "entry", text: "wrongValue" }],
      reexports: [],
      notes: [],
    },
    url: "https://registry.npmjs.org/right/-/right-1.0.0.tgz",
    integrity: "sha512-x",
    fetchedAt: "2026-12-01T00:00:00.000Z",
  });
  const digest = createHash("sha256").update(body).digest("hex");
  for (const format of ["v1", "v2", "v5", "v6", "v7"]) {
    const dir = path.join(cacheDir, format, "npm/right/1.0.0");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${variant}.json`), `${digest}\n${body}`);
  }
  const { fetch } = registry();
  const request = { version: "1.0.0", conditions };
  const result = await ask("right", tree({}), "wrongValue", request, { cacheDir, fetch });
  assert.equal(expect(result, "missing").reason, "version_not_published");
});

test("malformed registry responses are returned as errors", async () => {
  const good = tarball({ "package.json": { name: "right", version: "1.0.0" }, "index.js": "x1" });
  const metadataUrl = "https://registry.npmjs.org/right/1.0.0";
  const lookupWith = (/** @type {ReturnType<typeof registry>} */ { fetch }) =>
    ask("right", tree({}), "x1", { version: "1.0.0" }, { fetch });
  const tarballUrl = "https://registry.npmjs.org/right/-/right-1.0.0.tgz";
  for (const metadata of [
    "<html>sign in</html>",
    "null",
    "[]",
    '"text"',
    JSON.stringify({ version: "1.0.0", dist: { integrity: 5, tarball: tarballUrl } }),
    JSON.stringify({ version: "1.0.0", dist: { integrity: "sha512-x", tarball: 5 } }),
  ]) {
    const remote = servedAsRight(good);
    remote.routes.set(metadataUrl, Buffer.from(metadata));
    assert.equal(expect(await lookupWith(remote), "error").code, "registry_unavailable", metadata);
  }
  for (const manifest of ["null", "{", "[]", "5", '{"name":5,"version":"1.0.0"}']) {
    const remote = servedAsRight(tarball({ "package.json": manifest }));
    assert.equal(expect(await lookupWith(remote), "error").code, "invalid_package", manifest);
  }
  const notAnArchive = servedAsRight(Buffer.from("not gzip"));
  assert.equal(expect(await lookupWith(notAnArchive), "error").code, "invalid_package");
});

test("an unwritable cache still returns the evidence and says so", async () => {
  const cacheDir = path.join(tree({ file: "" }), "file");
  const { fetch } = registry(zod("4.6.7"));
  const hit = expect(
    await ask("zod", tree({}), "safeParse", { version: "4.6.7" }, { cacheDir, fetch }),
    "evidence",
  );
  assert.match(hit.notes.join("\n"), /cache/i);
});

test("long paths in a real tar archive keep their names", async () => {
  const long = `${"nested-directory/".repeat(18)}ünïcode.js`;
  const source = tree({
    "package/package.json": { name: "deep", version: "1.0.0", main: `./${long}` },
    [`package/${long}`]: "export const deepValue = 1;\n",
  });
  const packed = await run("tar", ["--format=pax", "-czf", "deep.tgz", "package"], { cwd: source });
  assert.equal(packed.code, 0, packed.stderr);
  const body = fs.readFileSync(path.join(source, "deep.tgz"));
  const url = "https://registry.npmjs.org/deep/-/deep-1.0.0.tgz";
  const remote = registry();
  const dist = { tarball: url, integrity: sri(body) };
  remote.routes.set(url, body);
  remote.routes.set(
    "https://registry.npmjs.org/deep/1.0.0",
    Buffer.from(JSON.stringify({ version: "1.0.0", dist })),
  );
  const options = { fetch: remote.fetch };
  const hit = expect(
    await ask("deep", tree({}), "deepValue", { version: "1.0.0" }, options),
    "evidence",
  );
  assert.equal(hit.snippets[0].path.normalize("NFC"), long);
});
