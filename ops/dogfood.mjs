#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    consumer: { type: "string" },
    "docs-axi": { type: "string" },
    cases: { type: "string" },
    answers: { type: "string" },
  },
});
if (!args.consumer || !args["docs-axi"] || !args.cases) {
  console.error(
    "usage: dogfood.mjs --consumer <repo> --docs-axi <installed package> --cases <file> [--answers <file>]",
  );
  process.exit(2);
}

const consumer = fs.realpathSync(args.consumer);
const product = fs.realpathSync(args["docs-axi"]);
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const real = (file) => (file && fs.existsSync(file) ? fs.realpathSync(file) : null);
const ts = createRequire(path.join(consumer, "package.json"))("typescript");

const cases = readJson(args.cases).map((c) => ({ ...c, caller: path.join(consumer, c.from) }));
for (const c of cases)
  if (!fs.existsSync(c.caller)) throw new Error(`case ${c.id}: no caller ${c.caller}`);
const answers = args.answers && parseAnswers(readJson(args.answers));

function parseAnswers(list) {
  if (!Array.isArray(list)) throw new Error("answers must be a JSON array");
  const byId = new Map();
  for (const a of list) {
    const valid =
      cases.some((c) => c.id === a?.id) &&
      ["value", "type", "method", "insufficient"].includes(a.kind) &&
      typeof a.code === "string" &&
      typeof a.evidence === "string";
    if (!valid || byId.has(a.id))
      throw new Error(`invalid or duplicate answer: ${JSON.stringify(a)}`);
    byId.set(a.id, a);
  }
  return byId;
}

// Independent oracle: the consumer's TypeScript and Node's own ESM resolver.

const config = ts.getParsedCommandLineOfConfigFile(
  path.join(consumer, "tsconfig.json"),
  {},
  {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => {
      throw new Error(String(d.messageText));
    },
  },
);
const {
  incremental: _incremental,
  tsBuildInfoFile: _info,
  composite: _composite,
  plugins: _plugins,
  ...consumerOptions
} = config.options;
const options = {
  ...consumerOptions,
  strict: true,
  noImplicitAny: true,
  noEmit: true,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
};
const ambient = config.fileNames.filter((file) => /\.d\.[cm]?ts$/.test(file));
const parsedFiles = new Map();

/** A program over files that exist only in memory. Nothing can be written. */
function virtualProgram(files, compilerOptions = options, extraHost = {}, declarations = ambient) {
  const host = ts.createCompilerHost(compilerOptions, true);
  const { getSourceFile, fileExists, readFile } = host;
  const key = (file) => `${compilerOptions === options}:${file}`;
  Object.assign(host, {
    writeFile: (file) => {
      throw new Error(`refusing to write ${file}`);
    },
    fileExists: (file) => files.has(file) || fileExists(file),
    readFile: (file) => files.get(file) ?? readFile(file),
    getSourceFile(file, languageVersion, ...rest) {
      if (files.has(file)) return ts.createSourceFile(file, files.get(file), languageVersion, true);
      if (!parsedFiles.has(key(file)))
        parsedFiles.set(key(file), getSourceFile(file, languageVersion, ...rest));
      return parsedFiles.get(key(file));
    },
    ...extraHost,
  });
  return ts.createProgram({
    rootNames: [...files.keys(), ...declarations],
    options: compilerOptions,
    host,
  });
}

/** TypeScript prefers a sibling .d.ts, so name the .js file to see where the runtime code is. */
const runtimeHost = {
  resolveModuleNameLiterals: (literals, containingFile) =>
    literals.map(({ text }) => {
      const file = path.resolve(path.dirname(containingFile), text);
      const found = text.startsWith(".") || path.isAbsolute(text) ? fs.existsSync(file) : false;
      return {
        resolvedModule: found
          ? {
              resolvedFileName: file,
              extension: path.extname(file),
              isExternalLibraryImport: false,
            }
          : undefined,
      };
    }),
};
const runtimeOptions = { ...options, allowJs: true, checkJs: false, maxNodeModuleJsDepth: 99 };

function owner(file) {
  for (let dir = path.dirname(file); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const manifest = path.join(dir, "package.json");
    if (!fs.existsSync(manifest)) continue;
    const { name, version } = readJson(manifest);
    if (name && version) return { dir, name, version };
  }
  throw new Error(`no package owns ${file}`);
}

function locate(declaration) {
  const source = declaration.getSourceFile();
  const name = ts.getNameOfDeclaration(declaration) ?? declaration;
  const { line } = source.getLineAndCharacterOfPosition(name.getStart(source));
  const file = real(source.fileName);
  return { file, line: line + 1, package: owner(file).name };
}

const unalias = (checker, symbol) =>
  symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;

/** What `query` is at `specifier`: an export, a member of an exported type, or nothing. */
function findTruth(program, file, query) {
  const checker = program.getTypeChecker();
  const source = program.getSourceFile(file);
  const importNode = source.statements.find(ts.isImportDeclaration);
  const module = checker.getSymbolAtLocation(importNode.moduleSpecifier);
  const exported = module ? checker.getExportsOfModule(module) : [];
  const truth = { value: [], type: [], method: [] };
  let mergedNamespace = [];

  const direct = exported.find((symbol) => symbol.name === query);
  if (direct) {
    const target = unalias(checker, direct);
    const declarations = target.declarations ?? [];
    // A namespace merged into a value, as in Apollo's useQuery, is ranked separately.
    const defining = declarations.filter((d) => !ts.isModuleDeclaration(d));
    const places = (defining.length ? defining : declarations).map(locate);
    if (defining.length) mergedNamespace = declarations.filter(ts.isModuleDeclaration).map(locate);
    if (target.flags & ts.SymbolFlags.Value) truth.value = places;
    if (target.flags & ts.SymbolFlags.Type) truth.type = places;
  }
  const members = new Map();
  for (const symbol of exported) {
    const target = unalias(checker, symbol);
    if (!(target.flags & (ts.SymbolFlags.Class | ts.SymbolFlags.Interface))) continue;
    const member = checker.getPropertyOfType(checker.getDeclaredTypeOfSymbol(target), query);
    for (const declaration of member?.declarations ?? []) {
      const place = locate(declaration);
      members.set(`${place.file}:${place.line}`, place);
    }
  }
  truth.method = [...members.values()];
  return {
    truth,
    mergedNamespace,
    unresolvedExport: Boolean(direct) && !truth.value.length && !truth.type.length,
  };
}

const nodeEntries = (() => {
  const child = spawnSync(
    process.execPath,
    [
      "--experimental-import-meta-resolve",
      "--input-type=module",
      "-e",
      `const cases = JSON.parse(process.argv[1]);
       console.log(JSON.stringify(cases.map(([s, from]) => {
         try { return { url: import.meta.resolve(s, from) }; } catch (e) { return { error: e.code }; }
       })));`,
      JSON.stringify(cases.map((c) => [c.specifier, pathToFileURL(c.caller).href])),
    ],
    { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" } },
  );
  if (child.status !== 0) throw new Error(child.stderr);
  return JSON.parse(child.stdout).map(({ url }) => (url ? real(fileURLToPath(url)) : null));
})();

const oracle = cases.map((c, i) => {
  const { resolvedModule } = ts.resolveModuleName(
    c.specifier,
    c.caller,
    options,
    ts.sys,
    undefined,
    undefined,
    ts.ModuleKind.ESNext,
  );
  const types = real(resolvedModule?.resolvedFileName);
  const runtime = nodeEntries[i];
  if (!types || !runtime) {
    throw new Error(
      `case ${c.id}: the consumer does not resolve ${types ? "runtime code" : "types"} for ${c.specifier}`,
    );
  }
  const probe = path.join(path.dirname(c.caller), `__dogfood_probe_${c.id}.ts`);
  const program = virtualProgram(
    new Map([[probe, `import * as probe from ${JSON.stringify(c.specifier)};`]]),
  );
  const { truth, mergedNamespace, unresolvedExport } = findTruth(program, probe, c.query);
  const runtimeProgram = virtualProgram(
    new Map([[probe, `import * as probe from ${JSON.stringify(runtime)};`]]),
    runtimeOptions,
    runtimeHost,
    [],
  );
  const runtimeFound = findTruth(runtimeProgram, probe, c.query);
  const kinds = Object.keys(truth).filter((kind) => truth[kind].length);
  return {
    package: owner(types).name,
    version: owner(types).version,
    runtimeVersion: owner(runtime).version,
    types,
    runtime,
    truth,
    mergedNamespace,
    kinds: kinds.length ? kinds : ["absent"],
    runtimeDefinitions: runtimeFound.truth,
    unresolvedExport: unresolvedExport || runtimeFound.unresolvedExport,
  };
});

// 1. Identity

const manifest = readJson(path.join(product, "package.json"));
const entry = manifest.exports["."].default;
const { lookup } = await import(pathToFileURL(path.join(product, entry)).href);
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-axi-dogfood-"));
process.on("exit", () => fs.rmSync(cacheDir, { recursive: true, force: true }));
const noFetch = () => {
  throw new Error("installed lookup must not use the network");
};

function runCli(c) {
  const child = spawnSync(
    process.execPath,
    [
      path.join(product, manifest.bin["docs-axi"]),
      c.specifier,
      "--from",
      c.caller,
      "--query",
      c.query,
      "--json",
    ],
    { encoding: "utf8", cwd: cacheDir, env: { ...process.env, DOCS_AXI_CACHE_DIR: cacheDir } },
  );
  return { exitCode: child.status, result: JSON.parse(child.stdout) };
}

function checkIdentity(result, expected) {
  const { identity } = result;
  if (!identity) return ["no identity"];
  const root = path.dirname(identity.versionSource);
  const entryFile = (file) => file && real(path.join(root, file));
  return [
    ["name", identity.name, expected.package],
    ["version", identity.version, expected.version],
    ["runtime version", identity.version, expected.runtimeVersion],
    ["runtime entry", entryFile(identity.entry.runtime), expected.runtime],
    ["type entry", entryFile(identity.entry.types), expected.types],
  ]
    .filter(([, actual, wanted]) => actual !== wanted)
    .map(([field, actual, wanted]) => `${field}: got ${actual}, oracle ${wanted}`);
}

const withoutTime = ({ freshness: _freshness, ...rest }) => rest;

// 2. Rank

/** docs-axi says so when it cuts a very long line. */
const CLIPPED = " [line clipped]";

function checkRank(result, expected, query) {
  const snippets = result.snippets ?? [];
  const misquoted = snippets.flatMap((s, i) => {
    if (s.source.type !== "file") return [`#${i + 1}: not read from the install`];
    const lines = fs
      .readFileSync(s.source.file, "utf8")
      .split("\n")
      .slice(s.startLine - 1, s.endLine);
    const quoted = s.text.split("\n");
    const same =
      quoted.length === lines.length &&
      lines.every((line, n) => {
        const [kept, marker] = quoted[n].split(CLIPPED);
        return marker === "" ? line.startsWith(kept) : quoted[n].trimEnd() === line.trimEnd();
      });
    return same ? [] : [`#${i + 1}: text differs from ${s.path}`];
  });
  const rankOf = (places) => {
    const index = snippets.findIndex((s) =>
      places.some(
        (p) => real(s.source.file) === p.file && s.startLine <= p.line && p.line <= s.endLine,
      ),
    );
    return index < 0 ? null : index + 1;
  };
  const firstMention = snippets.findIndex((s) => s.text.includes(query)) + 1 || null;
  const ranks = Object.fromEntries(
    Object.entries(expected.truth)
      .filter(([, places]) => places.length)
      .map(([kind, places]) => [
        kind,
        {
          rank: rankOf(places),
          runtimeRank: rankOf(expected.runtimeDefinitions[kind]),
          crossPackage: places.every((p) => p.package !== expected.package),
          declaredAt: places.map(
            (p) => `${p.package}:${path.relative(owner(p.file).dir, p.file)}:${p.line}`,
          ),
        },
      ]),
  );
  const found = Object.values(ranks);
  const outcome = !found.length
    ? result.status === "missing" && result.reason === "no_match"
      ? "correct_negative"
      : "false_positive"
    : found.some((r) => r.rank)
      ? "declaration_found"
      : found.some((r) => r.runtimeRank)
        ? "runtime_definition_only"
        : firstMention
          ? "usage_only"
          : "nothing_found";
  const namespace = expected.mergedNamespace.length && {
    mergedNamespaceRank: rankOf(expected.mergedNamespace),
  };
  return { outcome, ranks, ...namespace, firstMention, snippets: snippets.length, misquoted };
}

// 3. Proposed examples

// TS2305/2613/2614/2724: no such export. TS2307/2792/7016: no such module or no types for it.
const IMPORT_ERRORS = new Set([2305, 2307, 2613, 2614, 2724, 2792, 7016]);

function checkAnswer(answer, c, expected) {
  const absent = expected.kinds[0] === "absent";
  if (!answer) return { verdict: "missing" };
  if (answer.kind === "insufficient")
    return { verdict: absent ? "correct_abstention" : "abstained" };

  const falseClaim = !expected.kinds.includes(answer.kind);
  const fail = (verdict, detail) => ({ verdict, falseClaim, detail });
  const base = path.join(path.dirname(c.caller), `__dogfood_answer_${c.id}`);
  const plain = ts.transpileModule(answer.code, {
    fileName: `${base}.ts`,
    reportDiagnostics: true,
  });
  const file = plain.diagnostics.length ? `${base}.tsx` : `${base}.ts`;
  const program = virtualProgram(new Map([[file, answer.code]]));
  const source = program.getSourceFile(file);
  const diagnostics = ts.getPreEmitDiagnostics(program, source);
  const describe = (list) =>
    list.map((d) => `TS${d.code}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`);

  const imports = source.statements
    .filter(ts.isImportDeclaration)
    .map((s) => s.moduleSpecifier.text);
  const importErrors = diagnostics.filter((d) => IMPORT_ERRORS.has(d.code));
  if (importErrors.length) return fail("wrong_import", describe(importErrors));
  if (!imports.includes(c.specifier))
    return fail("wrong_import", [`imports ${imports.join(", ") || "nothing"}, not ${c.specifier}`]);
  if (/@ts-(ignore|nocheck|expect-error)/.test(answer.code))
    return fail("compile_fail", ["suppresses type errors"]);
  if (diagnostics.length) return fail("compile_fail", describe(diagnostics));

  if (falseClaim) return fail("wrong_kind", [`claimed ${answer.kind}, oracle ${expected.kinds}`]);
  const checker = program.getTypeChecker();
  const wanted = new Set(expected.truth[answer.kind].map((p) => `${p.file}:${p.line}`));
  let used = false;
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) return;
    const symbol = ts.isIdentifier(node) && checker.getSymbolAtLocation(node);
    if (symbol) {
      const declarations = unalias(checker, symbol).declarations ?? [];
      used ||= declarations.some((d) => {
        const place = d.getSourceFile() !== source && locate(d);
        return place && wanted.has(`${place.file}:${place.line}`);
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return used
    ? { verdict: "pass" }
    : fail("symbol_not_used", [`compiles, but never uses ${c.query} as a ${answer.kind}`]);
}

// Report

const count = (list) => {
  const totals = {};
  for (const key of list) totals[key] = (totals[key] ?? 0) + 1;
  return totals;
};
const report = [];
for (const [i, c] of cases.entries()) {
  const expected = oracle[i];
  const cli = runCli(c);
  const api = await lookup(
    { kind: "package", specifier: c.specifier, from: c.caller, query: c.query },
    { cacheDir, fetch: noFetch },
  );
  const problems = {
    cli: checkIdentity(cli.result, expected),
    api: checkIdentity(api, expected),
    cliMatchesApi: isDeepStrictEqual(
      withoutTime(cli.result),
      withoutTime(JSON.parse(JSON.stringify(api))),
    ),
  };
  report.push({
    id: c.id,
    from: c.from,
    specifier: c.specifier,
    query: c.query,
    oracle: {
      package: expected.package,
      version: expected.version,
      kinds: expected.kinds,
      runtime: path.relative(owner(expected.runtime).dir, expected.runtime),
      types: path.relative(owner(expected.types).dir, expected.types),
      ...(expected.unresolvedExport && { unresolvedExport: true }),
    },
    identity: {
      ok: !problems.cli.length && !problems.api.length && problems.cliMatchesApi,
      ...problems,
    },
    rank: {
      status: api.status,
      ...(api.reason && { reason: api.reason }),
      cliExitCode: cli.exitCode,
      ...checkRank(api, expected, c.query),
    },
    ...(answers && {
      answer: {
        claimed: answers.get(c.id)?.kind ?? null,
        ...checkAnswer(answers.get(c.id), c, expected),
      },
    }),
  });
}

console.log(
  JSON.stringify(
    {
      node: process.version,
      typescript: ts.version,
      consumer,
      docsAxi: { path: product, version: manifest.version },
      counts: {
        identity: count(report.map((r) => (r.identity.ok ? "match" : "mismatch"))),
        rank: count(report.map((r) => r.rank.outcome)),
        declarationRankedFirst: report.filter((r) =>
          Object.values(r.rank.ranks).some(({ rank }) => rank === 1),
        ).length,
        crossPackage: report.filter((r) => Object.values(r.rank.ranks).some((x) => x.crossPackage))
          .length,
        misquotedSnippets: report.reduce((n, r) => n + r.rank.misquoted.length, 0),
        ...(answers && {
          answers: count(report.map((r) => r.answer.verdict)),
          falseClaims: report.filter((r) => r.answer.falseClaim).length,
        }),
      },
      notes: [
        "Answer `evidence` strings are not checked. Example code is type-checked, never run.",
      ],
      cases: report,
    },
    null,
    2,
  ),
);
