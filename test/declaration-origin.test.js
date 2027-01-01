import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { ask, expect, repo, run, tree, under } from "./fixture.js";

/** @typedef {import("./fixture.js").Tree} Tree */
/** @typedef {{ name: string, version: string }} Subject */

/** @param {string} name @param {string} version @param {string} symbol @returns {Tree} */
const declares = (name, version, symbol) => ({
  "package.json": { name, version, types: "./index.d.ts" },
  "index.d.ts": `export declare const ${symbol}: 1;\n`,
});

/** @param {string} name @param {string} version @param {string} symbol @returns {Tree} */
const runs = (name, version, symbol) => ({
  "package.json": { name, version },
  "index.js": `exports.${symbol} = 1;\n`,
});

const aliased = {
  ...under("node_modules/real", runs("real", "2.0.0", "Phantom")),
  ...under("node_modules/@types/real", declares("@types/real", "2.0.0", "Phantom")),
};

/** Each symbol is declared by one installed file, given here with its package.
 * @type {[string, string, Tree, Record<string, [string, Subject]>][]} */
const cases = [
  [
    "an npm alias takes the @types package installed under its own name",
    "legacy",
    {
      ...aliased,
      ...under("node_modules/legacy", runs("real", "1.0.0", "Correct")),
      ...under("node_modules/@types/legacy", declares("@types/real", "1.0.0", "Correct")),
    },
    {
      Correct: ["@types/legacy", { name: "@types/real", version: "1.0.0" }],
      Phantom: ["@types/real", { name: "@types/real", version: "2.0.0" }],
    },
  ],
  [
    "a scoped npm alias takes the @types package installed under its own name",
    "@acme/legacy",
    {
      ...aliased,
      ...under("node_modules/@acme/legacy", runs("real", "1.0.0", "Correct")),
      ...under("node_modules/@types/acme__legacy", declares("@types/real", "1.0.0", "Correct")),
    },
    {
      Correct: ["@types/acme__legacy", { name: "@types/real", version: "1.0.0" }],
      Phantom: ["@types/real", { name: "@types/real", version: "2.0.0" }],
    },
  ],
  [
    "an npm alias without its own @types package does not borrow its target's",
    "legacy",
    { ...aliased, ...under("node_modules/legacy", runs("real", "1.0.0", "Correct")) },
    { Phantom: ["@types/real", { name: "@types/real", version: "2.0.0" }] },
  ],
  [
    "a re-export takes the copy nearest the file that names it",
    "p",
    {
      ...under("node_modules/p", {
        "package.json": { name: "p", version: "1.0.0", types: "./dist/index.d.ts" },
        "dist/index.d.ts": 'export * from "dep";\n',
        ...under("dist/node_modules/dep", declares("dep", "1.0.0", "Correct")),
      }),
      ...under("node_modules/dep", declares("dep", "2.0.0", "Phantom")),
    },
    {
      Correct: ["p/dist/node_modules/dep", { name: "dep", version: "1.0.0" }],
      Phantom: ["dep", { name: "dep", version: "2.0.0" }],
    },
  ],
  [
    "two directories that re-export one name each take their own copy",
    "p",
    {
      ...under("node_modules/p", {
        "package.json": { name: "p", version: "1.0.0", types: "./index.d.ts" },
        "index.d.ts": 'export * from "./a/index.js";\nexport * from "./b/index.js";\n',
        "a/index.d.ts": 'export * from "dep";\n',
        "b/index.d.ts": 'export * from "dep";\n',
        ...under("a/node_modules/dep", declares("dep", "1.0.0", "First")),
        ...under("b/node_modules/dep", declares("dep", "3.0.0", "Second")),
      }),
      ...under("node_modules/dep", declares("dep", "2.0.0", "Phantom")),
    },
    {
      First: ["p/a/node_modules/dep", { name: "dep", version: "1.0.0" }],
      Second: ["p/b/node_modules/dep", { name: "dep", version: "3.0.0" }],
      Phantom: ["dep", { name: "dep", version: "2.0.0" }],
    },
  ],
];

for (const [name, specifier, files, symbols] of cases) {
  test(`${name}, as TypeScript does`, async () => {
    const callers = Object.keys(symbols).map((symbol) => `${symbol}.cts`);
    const root = tree({
      "package.json": {},
      ...files,
      ...Object.fromEntries(
        Object.keys(symbols).map((symbol) => [
          `${symbol}.cts`,
          `export type Found = typeof import("${specifier}").${symbol};\n`,
        ]),
      ),
    });
    const flags = ["--noEmit", "--strict", "--pretty", "false", "--module", "nodenext"];
    const { stdout } = await run(
      path.join(repo, "node_modules/.bin/tsc"),
      [...flags, "--types", "", "--listFiles", ...callers],
      { cwd: root },
    );
    const lines = stdout.split("\n");
    const conditions = ["require", "node", "module-sync"];
    const visible = Object.keys(symbols).filter(
      (symbol) => !lines.some((line) => line.startsWith(`${symbol}.cts(`)),
    );
    assert.deepEqual(
      visible,
      Object.keys(symbols).filter((symbol) => symbol !== "Phantom"),
      stdout,
    );

    for (const query of [...Object.keys(symbols), ...(visible.length ? [visible.join(" ")] : [])]) {
      const result = await ask(specifier, root, query, { conditions });
      if (query === "Phantom") {
        assert.equal(expect(result, "missing").reason, "no_match");
        continue;
      }
      const { snippets } = expect(result, "evidence");
      for (const symbol of query.split(" ")) {
        const [dir, subject] = symbols[symbol] ?? assert.fail(symbol);
        const file = path.join(root, "node_modules", dir, "index.d.ts");
        assert.ok(lines.includes(file), stdout);
        const declared = snippets.find(({ text }) => text.includes(`const ${symbol}: 1`));
        assert.deepEqual(declared?.subject, subject, query);
        assert.deepEqual(declared?.source, { type: "file", file }, query);
      }
    }
  });
}
