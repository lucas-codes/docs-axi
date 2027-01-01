import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ask, bin, expect, registry, repo, run, tree, under } from "./fixture.js";

/** @typedef {import("./fixture.js").Tree} Tree */
/** @typedef {{ dir: string, file?: string, name: string, version: string }} Provider */
/** @typedef {{ name: string, specifier: string, files: Tree, runs?: string, provider?: Provider,
 *   only?: "cts" | "mts", unsupported?: boolean, inside?: boolean }} Case
 * `runs` is the version Node loads. Without a `provider`, no declaration may be quoted. `unsupported` marks
 * a layout that TypeScript reads and docs-axi reports as missing. `inside` skips the direct import. */

const near = (/** @type {string} */ name, /** @type {Tree} */ files) =>
  under(`apps/web/node_modules/${name}`, files);
const far = (/** @type {string} */ name, /** @type {Tree} */ files) =>
  under(`node_modules/${name}`, files);

const declares = (/** @type {string} */ symbol) => `export type ${symbol} = string;\n`;

/** @param {string} name @param {string} version @param {object} [manifest] @returns {Tree} */
const untyped = (name, version, manifest) => ({
  "package.json": { name, version, ...manifest },
  "index.js": "exports.run = () => 1;\n",
  "sub.js": "exports.run = () => 1;\n",
  "README.md": `RunsHere ${version}\n`,
});

/** @param {string} name @param {string} version @param {string} symbol @param {object} [manifest] @returns {Tree} */
const typed = (name, version, symbol, manifest) => ({
  "package.json": { name, version, types: "./index.d.ts", ...manifest },
  "index.d.ts": declares(symbol),
  "index.js": "exports.providerNoise = () => 1;\n",
  "README.md": "providerNoise\n",
});

/** What a package that Node loads adds to its types. */
const running = { "index.js": "", "README.md": "RunsHere\n" };
const phantom = {
  ...far("p", typed("p", "3.0.0", "Phantom")),
  ...far("@types/p", typed("@types/p", "2.0.0", "Phantom")),
};
const hoisted = { dir: "node_modules/p", name: "p", version: "3.0.0" };
const subpaths = { exports: { ".": "./index.js", "./sub": "./sub.js" } };

/** @type {Case[]} */
const cases = [
  {
    name: "@types beside the caller beats the types of a hoisted package",
    specifier: "p",
    files: {
      ...far("p", { ...typed("p", "2.0.0", "Phantom"), ...running }),
      ...near("@types/p", typed("@types/p", "1.0.0", "Correct")),
    },
    runs: "2.0.0",
    provider: { dir: "apps/web/node_modules/@types/p", name: "@types/p", version: "1.0.0" },
  },
  {
    name: "a hoisted package's types beat @types beside it",
    specifier: "p",
    files: {
      ...phantom,
      ...near("p", untyped("p", "1.0.0")),
      ...far("p", typed("p", "3.0.0", "Correct")),
    },
    runs: "1.0.0",
    provider: hoisted,
  },
  {
    name: "a hoisted copy under an alias is found by the alias",
    specifier: "@acme/legacy",
    files: {
      ...far("real", typed("real", "9.0.0", "Phantom")),
      ...far("@types/real", typed("@types/real", "9.0.0", "Phantom")),
      ...near("@acme/legacy", untyped("real", "1.0.0")),
      ...far("@types/acme__legacy", typed("@types/real", "2.0.0", "Correct")),
    },
    runs: "1.0.0",
    provider: { dir: "node_modules/@types/acme__legacy", name: "@types/real", version: "2.0.0" },
  },
  {
    name: "@types without the subpath leaves it to a hoisted package",
    specifier: "p/sub",
    files: {
      ...near("p", untyped("p", "1.0.0", subpaths)),
      ...near("@types/p", typed("@types/p", "1.0.0", "Phantom")),
      ...far("p", {
        ...typed("p", "3.0.0", "Phantom", subpaths),
        "sub.js": "",
        "sub.d.ts": declares("Correct"),
      }),
    },
    runs: "1.0.0",
    provider: { ...hoisted, file: "sub.d.ts" },
  },
  {
    name: "each loader takes its own build of the hoisted types",
    specifier: "p",
    only: "cts",
    files: {
      ...near("p", untyped("p", "1.0.0")),
      ...far("p", {
        "package.json": {
          name: "p",
          version: "3.0.0",
          exports: { import: "./esm.mjs", require: "./cjs.cjs" },
        },
        "esm.d.mts": declares("Phantom"),
        "cjs.d.cts": declares("Correct"),
      }),
    },
    runs: "1.0.0",
    provider: { ...hoisted, file: "cjs.d.cts" },
  },
  {
    name: "a later condition of the nearer package beats a hoisted one",
    specifier: "p",
    files: {
      ...phantom,
      ...near("p", {
        ...untyped("p", "1.0.0", { exports: { node: "./index.js", default: "./typed.js" } }),
        "typed.js": "",
        "typed.d.ts": declares("Correct"),
      }),
    },
    runs: "1.0.0",
    provider: {
      dir: "apps/web/node_modules/p",
      file: "typed.d.ts",
      name: "p",
      version: "1.0.0",
    },
  },
  {
    name: "a null types target ends the search",
    specifier: "p",
    files: {
      ...phantom,
      ...near("p", untyped("p", "1.0.0", { exports: { types: null, default: "./index.js" } })),
    },
    runs: "1.0.0",
  },
  {
    name: "a null types target in an exports array ends the search",
    specifier: "p",
    files: {
      ...phantom,
      ...near("p", untyped("p", "1.0.0", { exports: { ".": [{ types: null }, "./index.js"] } })),
    },
    runs: "1.0.0",
  },
  {
    name: "a nearer typesVersions is not skipped",
    specifier: "p",
    files: {
      ...phantom,
      ...near("p", {
        ...untyped("p", "1.0.0", { typesVersions: { "*": { "*": ["ts/*"] } } }),
        "ts/index.d.ts": declares("Correct"),
      }),
    },
    runs: "1.0.0",
    unsupported: true,
  },
  {
    name: "a nearer versioned types condition is not skipped",
    specifier: "p",
    files: {
      ...phantom,
      ...near("p", {
        ...untyped("p", "1.0.0", { exports: { "types@>=5": "./v5.d.ts", default: "./index.js" } }),
        "v5.d.ts": declares("Correct"),
      }),
    },
    runs: "1.0.0",
    unsupported: true,
  },
  {
    name: "a nearer directory without a package.json is not skipped",
    specifier: "p",
    only: "cts",
    files: {
      ...phantom,
      ...far("p", running),
      ...near("p", { "index.d.ts": declares("Correct") }),
    },
    runs: "3.0.0",
    unsupported: true,
  },
  {
    name: "a nearer declaration file without a package is not skipped",
    specifier: "p",
    only: "cts",
    files: {
      ...phantom,
      ...far("p", running),
      "apps/web/node_modules/p.d.ts": declares("Correct"),
    },
    runs: "3.0.0",
    unsupported: true,
  },
  {
    name: "a name with only @types is read from there",
    specifier: "p",
    files: far("@types/p", typed("@types/p", "2.0.0", "Correct")),
    provider: { dir: "node_modules/@types/p", name: "@types/p", version: "2.0.0" },
    inside: true,
  },
];

/** A package whose only declarations are the ones it re-exports. @param {string} specifier @returns {Tree} */
const wrapper = (specifier) => ({
  "package.json": {
    name: "wrap",
    version: "7.0.0",
    exports: { import: "./index.mjs", require: "./index.cjs" },
  },
  "index.d.mts": `export * from "${specifier}";\n`,
  "index.d.cts": `export * from "${specifier}";\n`,
  "index.mjs": "",
  "index.cjs": "",
});

/** @param {string} cwd @param {string} extension @param {string} specifier */
async function compile(cwd, extension, specifier) {
  const symbols = ["Correct", "Phantom"];
  for (const symbol of symbols) {
    const code = `import type { ${symbol} } from "${specifier}";\nexport type Found = ${symbol};\n`;
    fs.writeFileSync(path.join(cwd, `${symbol}.${extension}`), code);
  }
  const flags = ["--noEmit", "--strict", "--pretty", "false", "--module", "nodenext"];
  const { stdout } = await run(
    path.join(repo, "node_modules/.bin/tsc"),
    [...flags, "--types", "", "--listFiles", ...symbols.map((name) => `${name}.${extension}`)],
    { cwd },
  );
  const lines = stdout.split("\n");
  const visible = symbols.filter(
    (name) => !lines.some((line) => line.startsWith(`${name}.${extension}(`)),
  );
  return { lines, visible, stdout };
}

for (const { name, specifier, files, runs, provider, only, unsupported, inside } of cases) {
  for (const through of inside ? ["wrap"] : [specifier, "wrap"]) {
    const where = through === "wrap" ? "behind a re-export" : "imported directly";
    test(`${name}, ${where}`, async () => {
      const root = tree({
        "package.json": { private: true, workspaces: ["apps/*"] },
        "apps/web/package.json": { name: "web", private: true },
        ...files,
        ...(through === "wrap" && near("wrap", wrapper(specifier))),
      });
      const cwd = path.join(root, "apps/web");
      for (const extension of only ? [only] : ["cts", "mts"]) {
        const { lines, visible, stdout } = await compile(cwd, extension, through);
        assert.deepEqual(visible, provider || unsupported ? ["Correct"] : [], stdout);

        const conditions = [extension === "cts" ? "require" : "import", "node", "module-sync"];
        const from = path.join(cwd, `Correct.${extension}`);
        for (const query of ["Phantom", "providerNoise", ...(provider ? [] : ["Correct"])]) {
          const miss = expect(await ask(through, from, query, { conditions }), "missing");
          assert.equal(miss.reason, "no_match", `${extension} ${query}`);
        }
        if (through !== "wrap") {
          const { identity, snippets } = expect(
            await ask(through, from, "RunsHere", { conditions }),
            "evidence",
          );
          assert.equal(identity.version, runs);
          assert.equal(snippets[0].subject.version, runs);
        }
        if (!provider) continue;

        const file = path.join(root, provider.dir, provider.file ?? "index.d.ts");
        assert.ok(lines.includes(file), stdout);
        const hit = expect(await ask(through, from, "Correct", { conditions }), "evidence");
        const quoted = hit.snippets.find(({ text }) => text.includes("type Correct"));
        const { name: subject, version } = provider;
        assert.deepEqual(quoted?.subject, { name: subject, version });
        assert.deepEqual(quoted?.source, { type: "file", file });
        if (through !== "wrap" && version !== runs) {
          const { entry } = /** @type {import("../src/types.d.ts").PackageIdentity} */ (
            hit.identity
          );
          assert.equal(entry.types, undefined);
        }
        if (runs && version !== runs) {
          const notes = hit.notes.join("\n");
          assert.ok(notes.includes(`${subject}@${version}`), notes);
          assert.ok(notes.includes(path.join(root, provider.dir)), notes);
          assert.match(notes, new RegExp(`Node loads \\S+@${runs}`));
        }
      }
    });
  }
}

test("a published package's later condition declares it when an earlier one has no types", async () => {
  const { fetch } = registry({
    "package.json": {
      name: "late",
      version: "1.0.0",
      exports: { node: "./index.js", default: "./typed.js" },
    },
    "index.js": "",
    "typed.js": "",
    "typed.d.ts": declares("Correct"),
  });
  const hit = expect(
    await ask("late", tree({}), "Correct", { version: "1.0.0" }, { fetch }),
    "evidence",
  );
  assert.equal(hit.snippets[0].path, "typed.d.ts");
});

test("the CLI cites the copy TypeScript loads", async () => {
  const [{ files } = assert.fail()] = cases;
  const root = tree({ "apps/web/client.cts": "", ...files });
  const look = async (/** @type {string} */ query) => {
    const from = path.join(root, "apps/web/client.cts");
    const args = ["p", "--from", from, "--query", query, "--json"];
    const { stdout } = await run(process.execPath, [
      bin,
      ...args,
      "--conditions",
      "require,node,module-sync",
    ]);
    return JSON.parse(stdout);
  };
  assert.equal((await look("Phantom")).reason, "no_match");
  assert.deepEqual((await look("Correct")).snippets[0].subject, {
    name: "@types/p",
    version: "1.0.0",
  });
});

test("a subpath whose types depend on the caller's resolver is not guessed", async () => {
  const root = tree({
    ...near("p", { ...untyped("p", "1.0.0"), "shapes.d.ts": declares("Loose") }),
    ...far("p", typed("p", "3.0.0", "Exact", { exports: { "./shapes": "./index.js" } })),
  });
  const from = path.join(root, "apps/web");
  for (const query of ["Loose", "Exact"]) {
    expect(await ask("p/shapes", from, query), "missing");
  }
  const conditions = ["require", "node", "module-sync"];
  const hit = expect(await ask("p/shapes", from, "Loose", { conditions }), "evidence");
  assert.equal(hit.snippets[0].subject.version, "1.0.0");
});
