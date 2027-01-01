import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ask, bin, expect, registry, repo, run, text, tree, under } from "./fixture.js";

/** @typedef {import("./fixture.js").Tree} Tree */

/** The compiler that decides what is right here, so each consumer installs its version. */
const { version: compiler } = JSON.parse(
  fs.readFileSync(path.join(repo, "node_modules/typescript/package.json"), "utf8"),
);
const typescript = (/** @type {string} */ version, name = "typescript") => ({
  "node_modules/typescript/package.json": { name, version },
});

const declares = (/** @type {string} */ symbol) => `export type ${symbol} = string;\n`;
const correct = declares("Correct");
const phantom = declares("Phantom");

/** @param {object} manifest @param {Tree} files @returns {Tree} */
const release = (manifest, files) => ({
  "package.json": { name: "p", version: "1.0.0", ...manifest },
  "index.js": "export const RunsHere = 1;\n",
  ...files,
});

const wrap = under("node_modules/wrap", {
  "package.json": {
    name: "wrap",
    version: "7.0.0",
    exports: { import: "./index.mjs", require: "./index.cjs" },
  },
  "index.d.mts": 'export * from "p";\n',
  "index.d.cts": 'export * from "p";\n',
  "index.mjs": "",
  "index.cjs": "",
});

const conditionsOf = (/** @type {string} */ extension) => [
  extension === "cts" ? "require" : "import",
  "node",
  "module-sync",
];

/** The symbols of `names` that the compiler lets a caller import.
 * @param {string} root @param {string} extension @param {string} specifier @param {string[]} names */
async function importable(root, extension, specifier, names = ["Correct", "Phantom"]) {
  for (const name of names) {
    const code = `import type { ${name} } from "${specifier}";\nexport type Found = ${name};\n`;
    fs.writeFileSync(path.join(root, `${name}.${extension}`), code);
  }
  const flags = ["--noEmit", "--strict", "--pretty", "false", "--module", "nodenext"];
  const { stdout } = await run(
    path.join(repo, "node_modules/.bin/tsc"),
    [...flags, "--types", "", ...names.map((name) => `${name}.${extension}`)],
    { cwd: root },
  );
  return names.filter((name) => !stdout.includes(`${name}.${extension}(`));
}

const versions = (/** @type {object} */ paths, range = ">=5") => ({
  typesVersions: { [range]: paths },
});

/** `reads` is what this compiler loads when that is not `Correct`. `steady` marks a package whose answer is
 * the same for every version. TypeScript 6 and 7 disagree about a `disputed` one, so nothing is quoted.
 * @type {{ name: string, manifest: object, files: Tree, reads?: string[], steady?: boolean, disputed?: boolean }[]} */
const cases = [
  {
    name: "a types@ condition that applies",
    manifest: {
      exports: { "types@>=5": "./v5.d.ts", types: "./old.d.ts", default: "./index.js" },
    },
    files: { "v5.d.ts": correct, "old.d.ts": phantom },
  },
  {
    name: "a types@ condition that does not apply",
    manifest: {
      exports: { "types@<5": "./old.d.ts", types: "./v5.d.ts", default: "./index.js" },
    },
    files: { "v5.d.ts": correct, "old.d.ts": phantom },
  },
  {
    name: "a types@ condition under a loader",
    manifest: {
      exports: {
        import: { "types@>=5": "./v5.d.ts", default: "./index.js" },
        require: { "types@>=5": "./v5.d.ts", default: "./index.js" },
      },
    },
    files: { "v5.d.ts": correct, "index.d.ts": phantom },
  },
  {
    name: "a types@ condition on an internal name",
    manifest: {
      exports: "./index.js",
      imports: { "#shape": { "types@>=5": "./v5.d.ts", default: "./old.js" } },
    },
    files: {
      "index.d.ts": 'export * from "#shape";\n',
      "v5.d.ts": correct,
      "old.js": "",
      "old.d.ts": phantom,
    },
  },
  {
    name: "a types@ condition that names a missing file",
    manifest: {
      exports: { "types@>=5": "./gone.d.ts", types: "./v5.d.ts", default: "./index.js" },
    },
    files: { "v5.d.ts": correct },
    steady: true,
  },
  {
    name: "typesVersions for the types field",
    manifest: { types: "./old.d.ts", ...versions({ "old.d.ts": ["v5.d.ts"] }) },
    files: { "v5.d.ts": correct, "old.d.ts": phantom },
  },
  {
    name: "typesVersions for an index",
    manifest: versions({ "*": ["ts5/*"] }),
    files: { "ts5/index.d.ts": correct, "index.d.ts": phantom },
  },
  {
    name: "typesVersions for main",
    manifest: { main: "./lib/main.js", ...versions({ "lib/*": ["ts5/*"] }) },
    files: {
      "lib/main.js": "export const RunsHere = 1;\n",
      "lib/main.d.ts": phantom,
      "ts5/main.d.ts": correct,
    },
  },
  {
    name: "typesVersions that leaves the types field alone",
    manifest: { types: "./index.d.ts", ...versions({ other: ["old.d.ts"] }) },
    files: { "index.d.ts": correct, "old.d.ts": phantom },
    steady: true,
  },
  {
    name: "typesVersions for older compilers only",
    manifest: { types: "./index.d.ts", ...versions({ "*": ["old/*"] }, "<5") },
    files: { "index.d.ts": correct, "old/index.d.ts": phantom },
  },
  {
    name: "the first range that applies, as in graphql",
    manifest: {
      types: "./index.d.ts",
      typesVersions: { ">=4.1.0": { "*": ["*"] }, "*": { "*": ["unsupported.d.ts"] } },
    },
    files: { "index.d.ts": correct, "unsupported.d.ts": phantom },
  },
  {
    name: "a malformed range before one that applies",
    manifest: {
      types: "./old.d.ts",
      typesVersions: { ">= 5": { "*": ["old.d.ts"] }, ">=5": { "*": ["v5.d.ts"] } },
    },
    files: { "v5.d.ts": correct, "old.d.ts": phantom },
  },
  {
    name: "the longest typesVersions pattern and its first file that exists",
    manifest: {
      types: "./lib/a.d.ts",
      ...versions({ "*": ["old/*"], "lib/*": ["gone/*", "ts5/*", "old/*"] }),
    },
    files: {
      "ts5/a.d.ts": correct,
      "lib/a.d.ts": phantom,
      "old/a.d.ts": phantom,
      "old/lib/a.d.ts": phantom,
    },
  },
  {
    name: "a typesVersions path that names a missing file",
    manifest: { types: "./old.d.ts", ...versions({ "*": ["gone/*"] }) },
    files: { "old.d.ts": phantom },
    reads: ["Phantom"],
    disputed: true,
  },
  {
    name: "a typesVersions path that names JavaScript",
    manifest: { types: "./old.d.ts", ...versions({ "*": ["v5.js"] }) },
    files: { "old.d.ts": phantom, "v5.js": "", "v5.d.ts": phantom },
    reads: [],
  },
  {
    name: "typesVersions beside an exports map",
    manifest: {
      exports: { types: "./index.d.ts", default: "./index.js" },
      ...versions({ "*": ["old/*"] }),
    },
    files: { "index.d.ts": correct, "old/index.d.ts": phantom },
    steady: true,
  },
  {
    name: "a directory's own typesVersions",
    manifest: { types: "./index.d.ts" },
    files: {
      "index.d.ts": 'export * from "./lib";\n',
      "lib/package.json": { types: "./old.d.ts", ...versions({ "*": ["v5.d.ts"] }) },
      "lib/v5.d.ts": correct,
      "lib/old.d.ts": phantom,
    },
  },
];

for (const { name, manifest, files, reads, steady, disputed } of cases) {
  test(`${name}: only the declarations this compiler loads are quoted`, async () => {
    const pack = release(manifest, files);
    const installed = { ...under("node_modules/p", pack), ...wrap };
    const root = tree({ ...installed, ...typescript(compiler) });
    const unknown = tree(installed);
    const { fetch, requests } = registry(pack);
    const cacheDir = tree({});
    const published = { version: "1.0.0" };
    for (const extension of ["mts", "cts"]) {
      const conditions = conditionsOf(extension);
      for (const specifier of ["p", "wrap"]) {
        const visible = await importable(root, extension, specifier);
        assert.deepEqual(visible, reads ?? ["Correct"], `${extension} ${specifier}`);
        for (const symbol of ["Correct", "Phantom"]) {
          const wanted = visible.includes(symbol) && !disputed ? "evidence" : "missing";
          const label = `${specifier} ${symbol} ${extension}`;
          const known = await ask(specifier, root, symbol, { conditions });
          assert.equal(known.status, wanted, label);
          const unaided = steady ? wanted : "missing";
          const blind = await ask(specifier, unknown, symbol, { conditions });
          assert.equal(blind.status, unaided, `${label} without a compiler`);
          if (specifier !== "p") continue;
          for (const visit of ["published", "cached"]) {
            const extra = { conditions, ...published };
            const remote = await ask("p", root, symbol, extra, { fetch, cacheDir });
            assert.equal(remote.status, wanted, `${label} ${visit}`);
          }
          const remote = await ask("p", unknown, symbol, { conditions, ...published }, { fetch });
          assert.equal(remote.status, unaided, `${label} published, without a compiler`);
        }
      }
    }
    assert.ok(requests.length > 0);
  });
}

test("typesVersions applies to a subpath, and its directory, as the compiler does", async () => {
  const pack = release(
    {
      typesVersions: { ">=5": { "*": ["ts5/*"] }, "*": { "*": ["old/*"] } },
    },
    {
      "file.js": "",
      "file.d.ts": phantom,
      "ts5/file.d.ts": correct,
      "old/file.d.ts": phantom,
      "dir/index.js": "",
      "dir/index.d.ts": phantom,
      "ts5/dir/index.d.ts": correct,
      "own/package.json": { types: "./own.d.ts" },
      "own/own.d.ts": correct,
      "ts5/own.d.ts": phantom,
    },
  );
  const root = tree({ ...under("node_modules/p", pack), ...typescript(compiler) });
  // TypeScript 6 maps the index of a directory once more and stops, where 7 falls back to it.
  const disputed = "p/dir";
  for (const specifier of ["p/file", disputed, "p/own"]) {
    assert.deepEqual(await importable(root, "cts", specifier), ["Correct"], specifier);
    const conditions = conditionsOf("cts");
    const { status } = await ask(specifier, root, "Correct", { conditions });
    assert.equal(status, specifier === disputed ? "missing" : "evidence", specifier);
    expect(await ask(specifier, root, "Phantom", { conditions }), "missing");
  }
});

test("a range selects the same versions as the compiler", async () => {
  const [major = 0, minor = 0, patch = 0] = compiler.split(".").map(Number);
  const near = [
    `${major}`,
    `${major - 1}`,
    `${major + 1}`,
    `${major}.${minor}`,
    `${major}.${minor + 1}`,
    `${major}.${minor}.${patch}`,
    `${major}.${minor}.${patch + 1}`,
    `${major}.x`,
    "*",
  ];
  const ranges = [
    ...near.flatMap((at) => ["", "=", "<", "<=", ">", ">=", "~", "^"].map((op) => op + at)),
    ...near.map((at) => `${major - 1}.2 - ${at}`),
    ...near.map((at) => `${at} - ${major}.${minor}`),
    `>=${major} <${major}.${minor}`,
    `>=${major} <${major + 1}`,
    `<4 || >=${major}`,
    "<4||<5",
    "",
    "latest",
    `>= ${major}`,
    `0${major}`,
    `v${major}`,
    `>=${major} bogus`,
    `>=${major} || bogus`,
  ];
  const packs = ranges.map((range, index) =>
    under(`node_modules/p${index}`, {
      "package.json": {
        name: `p${index}`,
        version: "1.0.0",
        exports: { [`types@${range}`]: "./yes.d.ts", types: "./no.d.ts", default: "./index.js" },
      },
      "yes.d.ts": "export type Yes = 1;\n",
      "no.d.ts": "export type No = 1;\n",
      "index.js": "",
    }),
  );
  const root = tree({
    ...Object.assign({}, ...packs),
    ...typescript(compiler),
    "client.mts": ranges.map((_, at) => `import type { Yes as Y${at} } from "p${at}";`).join("\n"),
  });
  const { stdout } = await run(
    path.join(repo, "node_modules/.bin/tsc"),
    ["--noEmit", "--pretty", "false", "--module", "nodenext", "--types", "", "client.mts"],
    { cwd: root },
  );
  const refused = new Set(
    [...stdout.matchAll(/^client\.mts\((\d+),/gm)].map(([, line]) => Number(line) - 1),
  );
  assert.ok(refused.size > 10 && refused.size < ranges.length - 10, stdout);
  for (const [at, range] of ranges.entries()) {
    const found = expect(await ask(`p${at}`, root, "Yes No"), "evidence");
    assert.equal(found.snippets[0].path, refused.has(at) ? "no.d.ts" : "yes.d.ts", range);
  }
});

const graphql = release(
  {
    types: "index.d.ts",
    typesVersions: { ">=4.1.0": { "*": ["*"] }, "*": { "*": ["NotSupportedTSVersion.d.ts"] } },
  },
  { "index.d.ts": correct, "NotSupportedTSVersion.d.ts": declares("NotSupported") },
);

test("the compiler version comes from the caller's install, then its lockfile, never a guess", async () => {
  const locked = (/** @type {string} */ name, /** @type {string} */ version) => ({
    "package-lock.json": {
      lockfileVersion: 3,
      packages: { "node_modules/typescript": { name, version, integrity: "sha512-x" } },
    },
  });
  /** @type {[string, Tree, string[]][]} */
  const consumers = [
    ["installed", typescript("6.0.3"), ["Correct"]],
    ["installed, too old", typescript("4.0.8"), ["NotSupported"]],
    ["a prerelease", typescript("6.1.0-dev.20261230"), ["Correct"]],
    [
      "installed, over the lockfile",
      { ...typescript("6.0.3"), ...locked("typescript", "4.0.8") },
      ["Correct"],
    ],
    ["locked only", locked("typescript", "6.0.3"), ["Correct"]],
    ["another package under the name", typescript("6.0.3", "other-compiler"), []],
    ["another package locked under the name", locked("other-compiler", "6.0.3"), []],
    ["a version that is not one", typescript("next"), []],
    ["none", {}, []],
    ["the dependency's own copy", under("node_modules/p", { ...typescript("6.0.3") }), []],
  ];
  for (const [label, files, visible] of consumers) {
    const root = tree({ ...under("node_modules/p", graphql), ...files });
    for (const symbol of ["Correct", "NotSupported"]) {
      const result = await ask("p", root, symbol);
      assert.equal(result.status, visible.includes(symbol) ? "evidence" : "missing", label);
    }
    const ran = expect(await ask("p", root, "RunsHere"), "evidence");
    const { entry } = /** @type {import("../src/types.d.ts").PackageIdentity} */ (ran.identity);
    assert.equal(entry.runtime, "index.js");
    if (visible.length) continue;
    assert.equal(entry.types, undefined);
    assert.match(ran.notes.join("\n"), /TypeScript version/);
    assert.doesNotMatch(ran.notes.join("\n"), /ships no declarations/);
  }
});

test("a cached release is not reused for another compiler version", async () => {
  const { fetch } = registry(graphql);
  const cacheDir = tree({});
  const version = { version: "1.0.0" };
  const modern = tree(typescript("6.0.3"));
  const old = tree(typescript("4.0.8"));
  const none = tree({});
  for (const [root, symbol] of [
    [modern, "Correct"],
    [old, "NotSupported"],
    [modern, "Correct"],
  ]) {
    expect(await ask("p", String(root), String(symbol), version, { fetch, cacheDir }), "evidence");
  }
  const blind = expect(await ask("p", none, "Correct", version, { fetch, cacheDir }), "missing");
  assert.match(blind.next.join("\n"), /TypeScript version/);
  assert.doesNotMatch(blind.next.join("\n"), /ships no declarations/);
});

test("a types-only package with an unknown compiler is not called unexported", async () => {
  const pack = {
    "package.json": {
      name: "p",
      version: "1.0.0",
      exports: { "types@>=5": "./v5.d.ts", types: "./old.d.ts" },
    },
    "v5.d.ts": correct,
    "old.d.ts": phantom,
  };
  const miss = expect(await ask("p", tree(under("node_modules/p", pack)), "Correct"), "missing");
  assert.equal(miss.reason, "no_match");
  assert.match(miss.next.join("\n"), /TypeScript version/);
});

test("a versioned entry leaves its sibling subpaths alone", async () => {
  const pack = release(
    {
      exports: {
        ".": { "types@>=5": "./v5.d.ts", types: "./old.d.ts", default: "./index.js" },
        "./plain": { types: "./plain.d.ts", default: "./index.js" },
      },
    },
    { "v5.d.ts": phantom, "old.d.ts": phantom, "plain.d.ts": correct },
  );
  const root = tree(under("node_modules/p", pack));
  expect(await ask("p/plain", root, "Correct"), "evidence");
  expect(await ask("p", root, "Phantom"), "missing");
});

test("module-sync selects what Node runs and not what TypeScript reads", async () => {
  /** @type {[string, object, Tree][]} */
  const layouts = [
    [
      "a fallback with its own types",
      { "module-sync": "./sync.js", default: "./index.js" },
      { "sync.js": "", "sync.d.ts": phantom, "index.d.ts": correct },
    ],
    [
      "one build for each loader, as in Apollo Client",
      {
        module: "./sync.js",
        "module-sync": "./sync.js",
        require: "./cjs/index.cjs",
        default: "./sync.js",
      },
      {
        "sync.js": "",
        "sync.d.ts": `${correct}export type FromModule = 1;\n`,
        "cjs/index.cjs": "",
        "cjs/index.d.cts": `${correct}export type FromRequire = 1;\n`,
      },
    ],
  ];
  const symbols = ["Correct", "Phantom", "FromModule", "FromRequire"];
  for (const [label, target, files] of layouts) {
    const pack = { ...release({ type: "module", exports: target }, files), "README.md": "Guide\n" };
    const root = tree({ ...under("node_modules/p", pack), ...typescript(compiler) });
    for (const extension of ["mts", "cts"]) {
      const conditions = conditionsOf(extension);
      const visible = await importable(root, extension, "p", symbols);
      assert.ok(visible.includes("Correct"), label);
      for (const symbol of symbols) {
        const { status } = await ask("p", root, symbol, { conditions });
        assert.equal(
          status,
          visible.includes(symbol) ? "evidence" : "missing",
          `${label} ${symbol}`,
        );
      }
      const { identity } = expect(await ask("p", root, "Guide", { conditions }), "evidence");
      const { entry, conditions: used } =
        /** @type {import("../src/types.d.ts").PackageIdentity} */ (identity);
      assert.equal(entry.runtime, "sync.js");
      assert.deepEqual(used, conditions);
    }
  }
});

test("the CLI quotes the versioned declarations", async () => {
  const root = tree({ ...under("node_modules/p", graphql), ...typescript("6.0.3") });
  const look = async (/** @type {string} */ query) =>
    JSON.parse(
      (await run(process.execPath, [bin, "p", "--from", root, "--query", query, "--json"])).stdout,
    );
  assert.match(text(await look("Correct")), /type Correct/);
  assert.equal((await look("NotSupported")).status, "missing");
});

/** @type {[string, unknown[], boolean][]} */
const exportArrays = [
  ["null", [null, "./index.js"], true],
  ["active types", [{ types: null }, "./index.js"], true],
  ["active versioned types", [{ "types@>=5": null }, "./index.js"], true],
  ["nested blocker", [[{ types: null }], "./index.js"], true],
  ["inactive versioned types", [{ "types@<5": null }, "./index.js"], false],
  ["inactive condition", [{ inactive: null }, "./index.js"], false],
  ["missing target", [{ types: "./missing.d.ts" }, "./index.js"], false],
  ["invalid target", [{ types: "../outside.d.ts" }, "./index.js"], false],
  ["invalid type", [{ types: 42 }, "./index.js"], false],
  ["empty array", [{ types: [] }, "./index.js"], false],
];

for (const [label, target, blocked] of exportArrays) {
  test(`exports array with ${label} matches TypeScript while Node loads the fallback`, async () => {
    const pack = release({ exports: { ".": target } }, { "index.d.ts": phantom });
    const root = tree({ ...under("node_modules/p", pack), ...typescript(compiler) });
    assert.deepEqual(await importable(root, "mts", "p", ["Phantom"]), blocked ? [] : ["Phantom"]);
    const from = path.join(root, "Phantom.mts");
    const { code, stdout } = await run(
      process.execPath,
      ["--input-type=module", "-e", 'console.log(import.meta.resolve("p"))'],
      { cwd: root },
    );
    assert.equal(code, 0);
    assert.match(stdout, /\/node_modules\/p\/index\.js$/m);
    const { identity } = expect(await ask("p", from, "RunsHere"), "evidence");
    assert.equal(identity.kind, "package");
    assert.deepEqual(identity.entry, {
      runtime: "index.js",
      ...(!blocked && { types: "index.d.ts" }),
    });
    assert.equal((await ask("p", from, "Phantom")).status, blocked ? "missing" : "evidence");
  });
}

test("the CLI omits a versioned array fallback for a matching or unknown TypeScript version", async () => {
  const pack = release(
    { exports: { ".": [[{ "types@>=5": null }], "./index.js"] } },
    { "index.d.ts": phantom },
  );
  for (const [version, status] of [
    ["7.1.2", "missing"],
    ["6.0.3", "missing"],
    ["4.9.5", "evidence"],
    [undefined, "missing"],
  ]) {
    const root = tree({ ...under("node_modules/p", pack), ...(version && typescript(version)) });
    const { stdout } = await run(process.execPath, [
      bin,
      "p",
      "--from",
      root,
      "--query",
      "Phantom",
      "--json",
    ]);
    const result = JSON.parse(stdout);
    assert.equal(result.status, status, version ?? "unknown TypeScript version");
    if (!version) assert.match(result.next.join("\n"), /TypeScript version/);
  }
});

test("published and cached exports arrays omit declarations behind a null target", async () => {
  const pack = release(
    { exports: { ".": [{ "types@>=5": null }, "./index.js"] } },
    { "index.d.ts": phantom },
  );
  const { fetch, requests } = registry(pack);
  const options = { fetch, cacheDir: tree({}) };
  const root = tree(typescript(compiler));
  const request = { version: "1.0.0" };

  for (const cache of ["miss", "hit"]) {
    const { freshness, identity } = expect(
      await ask("p", root, "RunsHere", request, options),
      "evidence",
    );
    assert.equal(freshness.cache, cache);
    assert.equal(identity.kind, "package");
    assert.deepEqual(identity.entry, { runtime: "index.js" });
    assert.equal((await ask("p", root, "Phantom", request, options)).status, "missing");
  }
  assert.equal(requests.length, 2);
});

/** @type {[string, unknown, string | undefined][]} */
const importTargets = [
  ["a null array member", [null, "./impl.js"], "TS2307"],
  ["a nested active null", [[{ "types@>=5": null }], "./impl.js"], "TS2307"],
  ["an inactive null", [{ "types@<5": null }, "./impl.js"], undefined],
  ["a missing explicit declaration", { types: "./untyped.d.ts", default: "./impl.js" }, undefined],
  ["an invalid target", [[{ import: 42, node: "./impl.js" }, null]], undefined],
  ["a missing JavaScript file", ["./missing.js", "./impl.js"], undefined],
  ["an existing untyped JavaScript file", ["./untyped.js", "./impl.js"], "TS7016"],
];

for (const [label, target, error] of importTargets) {
  test(`internal imports with ${label} reach the declarations TypeScript loads`, async () => {
    const pack = release(
      {
        exports: { types: "./dist/lib/index.d.ts", default: "./index.js" },
        imports: { "#impl": "./root.d.ts" },
      },
      {
        "root.d.ts": phantom,
        "dist/package.json": { type: "module", imports: { "#impl": target } },
        "dist/lib/index.d.ts": 'export type { Phantom } from "#impl";\n',
        "dist/impl.d.ts": phantom,
        "dist/untyped.js": "",
        "dist/lib/missing.js": "",
      },
    );
    const root = tree({
      "client.mts": 'export type { Phantom } from "p";\n',
      ...under("node_modules/p", pack),
      ...typescript(compiler),
    });
    const args = ["--noEmit", "--strict", "--listFiles", "--module", "nodenext", "--types", ""];
    const { code, stdout } = await run(
      path.join(repo, "node_modules/.bin/tsc"),
      [...args, "client.mts"],
      { cwd: root },
    );
    assert.equal(code === 0, !error, stdout);
    assert.equal(stdout.match(/error (TS\d+)/)?.[1], error, stdout);
    const paths = ["dist/lib/index.d.ts", ...(!error ? ["dist/impl.d.ts"] : [])].sort();
    const compiled = stdout.match(/(?<=\/node_modules\/p\/)[^\n]+\.d\.ts$/gm);
    assert.deepEqual(compiled?.sort(), paths, stdout);

    const from = path.join(root, "client.mts");
    const installed = expect(await ask("p", from, "Phantom"), "evidence");
    assert.deepEqual([...new Set(installed.snippets.map((snippet) => snippet.path))].sort(), paths);
  });
}

test("published and cached imports omit declarations behind null and follow missing targets", async () => {
  const pack = release(
    {
      type: "module",
      exports: { types: "./index.d.ts", default: "./index.js" },
      imports: {
        "#blocked": [{ types: null }, "./blocked.js"],
        "#fallback": ["./missing.js", "./fallback.js"],
      },
    },
    {
      "index.d.ts":
        'export type { Phantom } from "#blocked";\nexport type { Correct } from "#fallback";\n',
      "blocked.d.ts": phantom,
      "fallback.d.ts": correct,
    },
  );
  const { fetch, requests } = registry(pack);
  const options = { fetch, cacheDir: tree({}) };
  const root = tree(typescript(compiler));
  for (const cache of ["miss", "hit"]) {
    const { snippets, freshness } = expect(
      await ask("p", root, "Phantom Correct", { version: "1.0.0" }, options),
      "evidence",
    );
    assert.equal(freshness.cache, cache);
    assert.deepEqual([...new Set(snippets.map((snippet) => snippet.path))].sort(), [
      "fallback.d.ts",
      "index.d.ts",
    ]);
  }
  assert.equal(requests.length, 2);
});

const json = '{ "Phantom": 1 }';
/** What precedes `meta.d.ts` in the lookup, and the file each setting of `resolveJsonModule` loads.
 * @type {[string, Record<string, string>, string, string][]} */
const jsonTargets = [
  ["an existing JSON file", { "meta.json": json }, "meta.json", "meta.d.ts"],
  [
    "a declared JSON file",
    { "meta.json": json, "meta.d.json.ts": phantom },
    "meta.d.json.ts",
    "meta.d.json.ts",
  ],
  [
    "only the declarations of a JSON file",
    { "meta.d.json.ts": phantom },
    "meta.d.json.ts",
    "meta.d.json.ts",
  ],
  ["a missing JSON file", {}, "meta.d.ts", "meta.d.ts"],
];
const jsonMaps = {
  array: ["./meta.json", "./meta.js"],
  conditional: { node: "./meta.json", default: "./meta.js" },
};
const quoted = (/** @type {import("./fixture.js").LookupResult} */ result) =>
  [...new Set(expect(result, "evidence").snippets.map((snippet) => snippet.path))].sort();

for (const [label, files, resolved, unresolved] of jsonTargets) {
  for (const [shape, target] of Object.entries(jsonMaps)) {
    test(`an imports ${shape} with ${label} quotes only what every compiler setting loads`, async () => {
      const pack = release(
        {
          exports: { types: "./index.d.ts", default: "./index.js" },
          imports: { "#meta": target },
        },
        {
          "index.d.ts": 'export type { Phantom } from "#meta";\n',
          "meta.js": "",
          "meta.d.ts": phantom,
          ...files,
        },
      );
      const root = tree({
        "client.mts": 'export type { Phantom } from "p";\n',
        ...under("node_modules/p", pack),
        ...typescript(compiler),
      });
      for (const [setting, file] of Object.entries({ true: resolved, false: unresolved })) {
        const args = ["--noEmit", "--listFiles", "--module", "nodenext", "--types", ""];
        const { stdout } = await run(
          path.join(repo, "node_modules/.bin/tsc"),
          [...args, "--resolveJsonModule", setting, "client.mts"],
          { cwd: root },
        );
        const loaded = stdout.match(/(?<=\/node_modules\/p\/)meta\S+$/gm);
        assert.deepEqual(loaded, [file], `resolveJsonModule ${setting}: ${stdout}`);
      }

      const paths = ["index.d.ts", ...(resolved === unresolved ? [resolved] : [])].sort();
      const from = path.join(root, "client.mts");
      assert.deepEqual(quoted(await ask("p", from, "Phantom")), paths);

      const { fetch, requests } = registry(pack);
      const options = { fetch, cacheDir: tree({}) };
      const consumer = tree(typescript(compiler));
      for (const cache of ["miss", "hit"]) {
        const result = await ask("p", consumer, "Phantom", { version: "1.0.0" }, options);
        assert.equal(expect(result, "evidence").freshness.cache, cache);
        assert.deepEqual(quoted(result), paths, `cache ${cache}`);
      }
      assert.equal(requests.length, 2);
    });
  }
}

test("a JSON imports target is read by the rules of the caller's TypeScript version", async () => {
  // TypeScript 4.9.5 passes over `meta.json` and `meta.d.json.ts`, and reads `meta.json.d.ts` only with
  // `resolveJsonModule`. TypeScript 5 and later never read `meta.json.d.ts`.
  for (const [file, version, declarations] of /** @type {[string, string?, string?][]} */ ([
    ["meta.json", "4.9.5", "meta.d.ts"],
    ["meta.json", "5.0.4"],
    ["meta.json"],
    ["meta.d.json.ts", "4.9.5", "meta.d.ts"],
    ["meta.d.json.ts", "5.0.4", "meta.d.json.ts"],
    ["meta.d.json.ts"],
    ["meta.json.d.ts", "4.9.5"],
    ["meta.json.d.ts", "5.0.4", "meta.d.ts"],
    ["meta.json.d.ts"],
  ])) {
    const pack = release(
      {
        exports: { types: "./index.d.ts", default: "./index.js" },
        imports: { "#meta": jsonMaps.array },
      },
      {
        "index.d.ts": 'export type { Phantom } from "#meta";\n',
        "meta.d.ts": phantom,
        [file]: file.endsWith(".ts") ? phantom : json,
      },
    );
    const root = tree({ ...under("node_modules/p", pack), ...(version && typescript(version)) });
    assert.deepEqual(
      quoted(await ask("p", root, "Phantom")),
      ["index.d.ts", ...(declarations ? [declarations] : [])].sort(),
      `${file} with TypeScript ${version}`,
    );
  }
});
