import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, registry, run, text, tree, under } from "./fixture.js";

/** @typedef {import("./fixture.js").Tree} Tree */

const inner = "exports.onlyInner = 1;\n";
const outer = "exports.onlyOuter = 2;\n";
const loaders = /** @type {const} */ (["import", "require"]);

/** @param {string} name @returns {Tree} */
const release = (name) => ({
  "package.json": { name, version: "2.0.0" },
  "index.js": outer,
  "sub.js": outer,
});

/** The copy Node loads, or `none` when it throws.
 * @param {string} from @param {string} specifier @param {"import" | "require"} loader */
async function nodeLoads(from, specifier, loader) {
  const load = `${loader === "import" ? "await import" : "require"}(${JSON.stringify(specifier)})`;
  const type = loader === "import" ? "module" : "commonjs";
  const program = `console.log(Object.keys(${load}).join())`;
  const { code, stdout } = await run(process.execPath, [`--input-type=${type}`, "-e", program], {
    cwd: from,
  });
  if (code) return "none";
  return stdout.includes("onlyOuter") ? "outer" : "inner";
}

/** What `app/node_modules` holds, the specifier, and what Node loads for `import` and for `require`.
 * @type {[string, Tree, string, "inner" | "outer" | "none", "inner" | "outer" | "none"][]} */
const cases = [
  ["a directory with an index", { "p/index.js": inner }, "p", "inner", "inner"],
  ["a scoped directory", { "@s/p/index.js": inner }, "@s/p", "inner", "inner"],
  ["a JSON index", { "p/index.json": { onlyInner: 1 } }, "p", "none", "inner"],
  ["a directory without an index", { "p/other.js": inner }, "p", "none", "outer"],
  ["an explicit subpath", { "p/sub.js": inner }, "p/sub.js", "inner", "inner"],
  ["a subpath it lacks", { "p/index.js": inner }, "p/sub.js", "none", "outer"],
  ["an extensionless subpath", { "p/sub.js": inner }, "p/sub", "none", "inner"],
  ["a subpath directory", { "p/sub/index.js": inner }, "p/sub", "none", "inner"],
  [
    "a subpath directory with a main",
    { "p/sub/package.json": { main: "./lib" }, "p/sub/lib.js": inner },
    "p/sub",
    "none",
    "inner",
  ],
  [
    "a subpath directory whose main names no file",
    { "p/sub/package.json": { main: "./gone" } },
    "p/sub",
    "none",
    "none",
  ],
  [
    "a directory named like the subpath file",
    { "p/sub.js/a.js": inner },
    "p/sub.js",
    "none",
    "outer",
  ],
  ["a linked directory", { p: { link: "../../src" } }, "p", "inner", "inner"],
  ["a linked file", { "p/index.js": { link: "../../../src/index.js" } }, "p", "inner", "inner"],
  ["a broken link", { p: { link: "../../gone" } }, "p", "outer", "outer"],
  ["a file beside the name", { "p.js": inner }, "p", "outer", "inner"],
  ["a scoped file", { "@s/p.js": inner }, "@s/p", "outer", "inner"],
  ["a JSON file", { "p.json": { onlyInner: 1 } }, "p", "outer", "inner"],
  ["a file without an extension", { p: inner }, "p", "outer", "inner"],
  ["a file and a subpath below the name", { "p.js": inner }, "p/sub.js", "outer", "outer"],
  ["an extension require() does not try", { "p.cjs": inner }, "p", "outer", "outer"],
  ["an unrelated package", { "q/index.js": inner }, "p", "outer", "outer"],
];

for (const [name, files, specifier, ...loaded] of cases) {
  test(`${name} without a package.json hides the outer copy exactly when Node stops there`, async () => {
    const packageName = specifier.startsWith("@") ? "@s/p" : "p";
    const root = tree({
      ...under(`node_modules/${packageName}`, release(packageName)),
      "app/package.json": {},
      "src/index.js": inner,
      ...under("app/node_modules", files),
    });
    const from = path.join(root, "app");
    await Promise.all(
      loaders.map(async (loader, index) => {
        assert.equal(await nodeLoads(from, specifier, loader), loaded[index], loader);
        const conditions = [loader, "node", "module-sync"];
        const result = await ask(specifier, from, "onlyOuter", { conditions });
        if (loaded[index] === "outer") {
          const hit = expect(result, "evidence");
          assert.equal(hit.identity.version, "2.0.0");
          assert.match(text(hit), /onlyOuter/);
        } else {
          assert.equal(expect(result, "missing").reason, "package_not_found", loader);
        }
      }),
    );
  });
}

test("a file beside an identified package hides it from require() unless it has exports", async () => {
  for (const [exports, loaded] of /** @type {const} */ ([
    [undefined, "inner"],
    ["./index.js", "outer"],
  ])) {
    const from = tree({
      "node_modules/p/package.json": { name: "p", version: "2.0.0", exports },
      "node_modules/p/index.js": outer,
      "node_modules/p.js": inner,
    });
    assert.equal(await nodeLoads(from, "p", "require"), loaded);
    const result = await ask("p", from, "onlyOuter", { conditions: ["require", "node"] });
    expect(result, loaded === "outer" ? "evidence" : "missing");
  }
});

test("import also stops in a node_modules directory inside node_modules", async () => {
  const root = tree({
    ...under("node_modules/p", release("p")),
    "node_modules/caller/index.js": "",
    "node_modules/node_modules/p/index.js": inner,
  });
  const from = path.join(root, "node_modules/caller");
  assert.equal(await nodeLoads(from, "p", "import"), "inner");
  assert.equal(await nodeLoads(from, "p", "require"), "outer");
  expect(await ask("p", from, "onlyOuter"), "missing");
  const hit = await ask("p", from, "onlyOuter", { conditions: ["require", "node"] });
  assert.match(text(expect(hit, "evidence")), /onlyOuter/);
});

test("conditions that name no single loader miss when either loader would stop", async () => {
  const from = tree({
    ...under("node_modules/p", release("p")),
    "app/node_modules/p.js": inner,
  });
  for (const conditions of [["node"], ["import", "require"]]) {
    expect(await ask("p", path.join(from, "app"), "onlyOuter", { conditions }), "missing");
  }
});

test("a nearer package.json still identifies its copy past a shadow further out", async () => {
  const root = tree({
    "node_modules/p/index.js": inner,
    ...under("app/node_modules/p", release("p")),
  });
  const hit = expect(await ask("p", path.join(root, "app"), "onlyOuter"), "evidence");
  assert.equal(hit.identity.version, "2.0.0");
});

test("a copy without a package.json is never answered from the registry or its cache", async () => {
  const integrity = "sha512-unused";
  const lock = {
    lockfileVersion: 3,
    packages: { "node_modules/p": { version: "2.0.0", integrity } },
  };
  const root = tree({
    "package-lock.json": lock,
    "package.json": {},
    "app/node_modules/p/index.js": inner,
  });
  const from = path.join(root, "app");
  const { fetch, requests } = registry(release("p"));
  const cold = { cacheDir: tree({}), fetch };
  for (const version of [undefined, "2.0.0"]) {
    const result = await ask("p", from, "onlyOuter", version ? { version } : {}, cold);
    const miss = expect(result, "missing");
    assert.equal(miss.reason, version ? "not_public" : "package_not_found");
    assert.deepEqual(miss.tried, [path.join(from, "node_modules/p")]);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(fs.readdirSync(cold.cacheDir), []);

  const warm = { cacheDir: tree({}), fetch };
  const request = { version: "2.0.0" };
  expect(await ask("p", tree({}), "onlyOuter", request, warm), "evidence");
  expect(await ask("p", from, "onlyOuter", request, warm), "missing");
});

test("a re-export from a package that a nested copy hides is not quoted from the outer one", async () => {
  const shadow = "node_modules/adapter/node_modules/core";
  const files = {
    "node_modules/adapter/package.json": { name: "adapter", version: "1.0.0", type: "module" },
    "node_modules/adapter/index.d.ts": 'export * from "core";\n',
    "node_modules/adapter/index.js": 'export * from "core";\n',
    "node_modules/core/package.json": { name: "core", version: "2.0.0" },
    "node_modules/core/index.js": "exports.Outer = class {};\n",
    "node_modules/core/index.d.ts": "export declare class Outer {}\n",
  };
  const hit = expect(await ask("adapter", tree(files), "Outer"), "evidence");
  assert.match(text(hit), /declare class Outer/);
  const hidden = tree({ ...files, [`${shadow}/index.js`]: inner });
  expect(await ask("adapter", hidden, "Outer"), "missing");
});

test("a TypeScript copy without a package.json leaves the compiler version unknown", async () => {
  const files = {
    "node_modules/typescript/package.json": { name: "typescript", version: "5.9.0" },
    "node_modules/p/package.json": {
      name: "p",
      version: "2.0.0",
      exports: { "types@>=5.0": "./new.d.ts", types: "./old.d.ts", default: "./index.js" },
    },
    "node_modules/p/index.js": outer,
    "node_modules/p/new.d.ts": "export declare const onlyOuter: 5;\n",
    "node_modules/p/old.d.ts": "export declare const onlyOuter: 4;\n",
  };
  const known = expect(
    await ask("p", path.join(tree({ ...files, "app/a.js": "" }), "app"), "onlyOuter"),
    "evidence",
  );
  assert.match(text(known), /onlyOuter: 5/);
  const root = tree({ ...files, "app/node_modules/typescript/index.js": inner });
  const unknown = expect(await ask("p", path.join(root, "app"), "onlyOuter"), "evidence");
  assert.doesNotMatch(text(unknown), /declare const/);
});

/** What an identified inner release holds beside its package.json and README, the specifier, and what Node
 * loads for `import` and for `require`.
 * @type {[string, Tree, string, "inner" | "outer" | "none", "inner" | "outer" | "none"][]} */
const identified = [
  ["no code", {}, "p", "none", "outer"],
  ["no code in a scoped package", {}, "@s/p", "none", "outer"],
  ["only declarations", { "index.d.ts": "export declare const a: 1;\n" }, "p", "none", "outer"],
  ["only an index.mjs", { "index.mjs": inner }, "p", "none", "outer"],
  ["only an index.ts", { "index.ts": inner }, "p", "none", "outer"],
  ["an index directory", { "index.js/a.js": inner }, "p", "none", "outer"],
  ["an empty main", { "package.json": { main: "" } }, "p", "none", "outer"],
  ["a main that is not a string", { "package.json": { main: 1 } }, "p", "none", "outer"],
  ["null exports", { "package.json": { exports: null } }, "p", "none", "outer"],
  ["an index", { "index.js": inner }, "p", "inner", "inner"],
  ["a JSON index", { "index.json": { onlyInner: 1 } }, "p", "none", "inner"],
  ["a main", { "package.json": { main: "lib" }, "lib/index.js": inner }, "p", "inner", "inner"],
  ["a main that names no file", { "package.json": { main: "./gone" } }, "p", "none", "none"],
  [
    "a main that names no file beside an index",
    { "package.json": { main: "./gone" }, "index.js": inner },
    "p",
    "inner",
    "inner",
  ],
  ["empty exports", { "package.json": { exports: {} } }, "p", "none", "none"],
  ["exports without the subpath", { "package.json": { exports: {} } }, "p/sub.js", "none", "none"],
  ["a linked index", { "index.js": { link: "../../../src/index.js" } }, "p", "inner", "inner"],
  ["an index but not the subpath", { "index.js": inner }, "p/sub.js", "none", "outer"],
  ["an index but not the extensionless subpath", { "index.js": inner }, "p/sub", "none", "outer"],
  ["the subpath", { "sub.js": inner }, "p/sub.js", "inner", "inner"],
  ["the subpath without its extension", { "sub.js": inner }, "p/sub", "none", "inner"],
  ["a subpath directory without an index", { "sub/a.js": inner }, "p/sub", "none", "outer"],
  ["a subpath directory", { "sub/index.js": inner }, "p/sub", "none", "inner"],
  [
    "a subpath directory whose main names no file",
    { "sub/package.json": { main: "./gone" } },
    "p/sub",
    "none",
    "none",
  ],
];

for (const [name, files, specifier, ...loaded] of identified) {
  test(`a nearer release with ${name} answers ${specifier} unless require() passes it over`, async () => {
    const packageName = specifier.startsWith("@") ? "@s/p" : "p";
    const manifest = Object(files["package.json"]);
    const root = tree({
      ...under(`node_modules/${packageName}`, release(packageName)),
      "app/package.json": {},
      "src/index.js": inner,
      ...under(`app/node_modules/${packageName}`, {
        "README.md": "onlyInner\n",
        ...files,
        "package.json": { name: packageName, version: "1.0.0", ...manifest },
      }),
    });
    const from = path.join(root, "app");
    await Promise.all(
      loaders.map(async (loader, index) => {
        assert.equal(await nodeLoads(from, specifier, loader), loaded[index], loader);
        const conditions = [loader, "node", "module-sync"];
        const result = await ask(specifier, from, "onlyInner onlyOuter", { conditions });
        if (loaded[index] === "outer") {
          const hit = expect(result, "evidence");
          assert.equal(hit.identity.version, "2.0.0");
          assert.match(text(hit), /onlyOuter/);
          // TypeScript can still stop at the inner copy, whose declarations carry their own version.
          for (const { kind, subject } of hit.snippets) {
            assert.equal(subject.version, kind === "types" ? "1.0.0" : "2.0.0");
          }
        } else if (loaded[index] === "inner" || (specifier === packageName && !manifest.exports)) {
          assert.equal(expect(result, "evidence").identity.version, "1.0.0", loader);
        } else if (result.status === "evidence") {
          assert.equal(result.identity.version, "1.0.0", loader);
        }
      }),
    );
  });
}

const bare = (/** @type {string} */ version) => ({
  "package.json": { name: "p", version },
  "README.md": `readme of ${version}\n`,
});
const asRequire = { conditions: ["require", "node", "module-sync"] };

test("require() passes over every nearer release it cannot load", async () => {
  const root = tree({
    ...under("node_modules/p", release("p")),
    ...under("a/node_modules/p", bare("1.1.0")),
    ...under("a/b/node_modules/p", bare("1.0.0")),
  });
  const from = path.join(root, "a/b");
  assert.equal(await nodeLoads(from, "p", "require"), "outer");
  const hit = expect(await ask("p", from, "onlyOuter", asRequire), "evidence");
  assert.equal(hit.identity.version, "2.0.0");
});

test("import keeps the docs of the nearest release whatever lies further out", async () => {
  const root = tree({
    ...under("node_modules/p", release("p")),
    ...under("app/node_modules/p", bare("1.0.0")),
  });
  const hit = expect(await ask("p", path.join(root, "app"), "readme"), "evidence");
  assert.equal(hit.identity.version, "1.0.0");
});

test("a release require() passes over does not hide a copy without a package.json", async () => {
  const root = tree({
    "node_modules/p/index.js": inner,
    ...under("app/node_modules/p", bare("1.0.0")),
  });
  const from = path.join(root, "app");
  assert.equal(await nodeLoads(from, "p", "require"), "inner");
  const miss = expect(await ask("p", from, "readme", asRequire), "missing");
  assert.deepEqual(miss.tried, [path.join(root, "node_modules/p/index.js")]);
});

test("the nearest release answers when no copy has code that require() loads", async () => {
  const declared = { "index.d.ts": "export declare const readme: 1;\n" };
  for (const files of [{}, declared]) {
    const root = tree({
      ...under("node_modules/p", { ...bare("2.0.0"), ...files }),
      ...under("app/node_modules/p", { ...bare("1.0.0"), ...files }),
    });
    const from = path.join(root, "app");
    for (const conditions of [["require"], ["import"], ["node"]]) {
      const hit = expect(await ask("p", from, "readme", { conditions }), "evidence");
      assert.equal(hit.identity.version, "1.0.0");
      assert.doesNotMatch(text(hit), /readme of 2/);
    }
  }
});

test("declarations of a release require() passes over are quoted under their own version", async () => {
  const root = tree({
    ...under("node_modules/p", release("p")),
    ...under("app/node_modules/p", {
      ...bare("1.0.0"),
      "index.d.ts": "export declare const onlyOuter: 1;\n",
    }),
  });
  const hit = expect(await ask("p", path.join(root, "app"), "onlyOuter", asRequire), "evidence");
  assert.equal(hit.identity.version, "2.0.0");
  for (const { kind, subject } of hit.snippets) {
    assert.equal(subject.version, kind === "types" ? "1.0.0" : "2.0.0");
  }
  assert.ok(hit.notes.some((note) => note.includes("Declarations come from p@1.0.0")));
});

test("a re-export names the copy Node loads past a nested release without code", async () => {
  const root = tree({
    "node_modules/adapter/package.json": { name: "adapter", version: "1.0.0" },
    "node_modules/adapter/index.d.ts": 'export * from "core";\n',
    "node_modules/adapter/index.js": 'module.exports = require("core");\n',
    "node_modules/adapter/node_modules/core/package.json": { name: "core", version: "1.0.0" },
    "node_modules/adapter/node_modules/core/index.d.ts": "export declare class Outer {}\n",
    "node_modules/core/package.json": { name: "core", version: "2.0.0" },
    "node_modules/core/index.js": outer,
  });
  assert.equal(await nodeLoads(root, "adapter", "require"), "outer");
  const hit = expect(await ask("adapter", root, "Outer", asRequire), "evidence");
  assert.match(text(hit), /declare class Outer/);
  assert.ok(hit.notes.some((note) => /reads core@1\.0\.0 .*Node loads core@2\.0\.0/.test(note)));
});

test("conditions that name no single loader miss when the loaders stop at different releases", async () => {
  const root = tree({
    ...under("node_modules/p", release("p")),
    ...under("app/node_modules/p", bare("1.0.0")),
  });
  const from = path.join(root, "app");
  for (const conditions of [["node"], ["import", "require"]]) {
    const miss = expect(await ask("p", from, "readme onlyOuter", { conditions }), "missing");
    assert.equal(miss.reason, "package_not_found");
    assert.deepEqual(miss.tried, [
      path.join(from, "node_modules/p"),
      path.join(root, "node_modules/p"),
    ]);
  }
  const { fetch } = registry(release("p"));
  const request = { version: "2.0.0", conditions: ["node"] };
  expect(await ask("p", from, "onlyOuter", request, { fetch }), "evidence");
});

test("the lock entry of a release require() passes over is not compared with the loaded one", async () => {
  const root = tree({
    "package.json": {},
    "package-lock.json": {
      lockfileVersion: 3,
      packages: {
        "node_modules/p": { version: "2.0.0", integrity: "sha512-unused" },
        "app/node_modules/p": { version: "1.0.0", integrity: "sha512-unused" },
      },
    },
    ...under("node_modules/p", release("p")),
    ...under("app/node_modules/p", bare("1.0.0")),
  });
  const hit = expect(await ask("p", path.join(root, "app"), "onlyOuter", asRequire), "evidence");
  assert.equal(hit.identity.version, "2.0.0");
  assert.ok(!("lockedVersion" in hit.identity));
  assert.ok(!hit.notes.some((note) => note.includes("clean install")));
});

test("a private, linked or patched release that require() passes over still blocks the registry", async () => {
  const manifest = { name: "p", version: "1.0.0" };
  /** @type {Tree[]} */
  const blocked = [
    { "app/node_modules/p/package.json": { ...manifest, private: true } },
    { "app/node_modules/p": { link: "../../src" }, "src/package.json": manifest },
    { "app/node_modules/p/package.json": manifest, "patches/p+1.0.0.patch": "" },
  ];
  for (const files of blocked) {
    const root = tree({ "package.json": {}, ...under("node_modules/p", release("p")), ...files });
    const { fetch, requests } = registry(release("p"));
    const request = { ...asRequire, version: "2.0.0" };
    const result = await ask("p", path.join(root, "app"), "onlyOuter", request, { fetch });
    assert.equal(expect(result, "missing").reason, "not_public");
    assert.deepEqual(requests, []);
  }
});

test("a TypeScript release that only import stops at leaves the compiler version unknown", async () => {
  const root = tree({
    "node_modules/typescript/package.json": { name: "typescript", version: "5.9.0" },
    "node_modules/typescript/index.js": "",
    "app/node_modules/typescript/package.json": { name: "typescript", version: "4.9.0" },
    ...under("node_modules/p", {
      "package.json": {
        name: "p",
        version: "2.0.0",
        exports: { "types@>=5.0": "./new.d.ts", types: "./old.d.ts", default: "./index.js" },
      },
      "index.js": outer,
      "new.d.ts": "export declare const onlyOuter: 5;\n",
      "old.d.ts": "export declare const onlyOuter: 4;\n",
    }),
  });
  const hit = expect(await ask("p", path.join(root, "app"), "onlyOuter"), "evidence");
  assert.doesNotMatch(text(hit), /declare const/);
});
