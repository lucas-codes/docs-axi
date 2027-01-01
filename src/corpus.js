import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { moduleReferences } from "./imports.js";
import { parsing, record } from "./outcome.js";

/** @import { Loader, ModuleImport } from "./imports.js" */
/** @typedef {{ name?: string, version?: string, private?: boolean, type?: unknown, main?: unknown, types?: unknown,
 *   typings?: unknown, typesVersions?: unknown, exports?: unknown, imports?: unknown }} Manifest */
/** @typedef {{ manifest: Manifest, typescript: string | undefined, has(file: string): boolean,
 *   read(file: string): string, list(dir: string): string[] }} PackageFiles `typescript` is the version that
 *   reads the package, when it is known. */
/** @typedef {{ path: string, kind: "types" | "runtime" | "docs", scope: "entry" | "package", text: string,
 *   omitted?: number[] }} CorpusFile `omitted` holds the zero-based lines that `text` leaves blank and no quote may span. */
/** @typedef {{ entry: { runtime?: string, types?: string }, files: CorpusFile[], reexports: string[], notes: string[],
 *   isUnsettled: boolean }} Corpus `isUnsettled` as in `UNSETTLED`, for the entry's declarations */
/** @typedef {"types" | "runtime"} Mode */

const MAX_FILES = 3000;
const MAX_FILE_CHARS = 2_000_000;
const MAX_TOTAL_CHARS = 24_000_000;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const TYPESCRIPT_FILE = /\.[cm]?tsx?$/;
/** What Node tries after a path that names no file. */
export const NODE_EXTENSIONS = [".js", ".json", ".node"];

/** @param {string} content @param {string} source @param {string} [next] @returns {Manifest} */
export const parseManifest = (
  content,
  source,
  next = `Repair or reinstall ${source}, then retry.`,
) =>
  parsing(source, "invalid_package", next, () => record(JSON.parse(content), ["name", "version"]));

/** Declarations that depend on a TypeScript version which is unknown, or on a rule that versions disagree
 * about. */
const UNSETTLED = Symbol("unsettled");
/** @typedef {string | undefined | typeof UNSETTLED} Declaration */

/** The one result that every possible version leads to.
 * @template T @param {Set<T>} outcomes */
const agreed = (outcomes) => (outcomes.size > 1 ? UNSETTLED : [...outcomes][0]);

/** @param {number[]} a @param {number[]} b */
const compareParts = (a, b) => {
  const at = a.findIndex((part, index) => part !== b[index]);
  return at < 0 ? 0 : (a[at] ?? 0) - (b[at] ?? 0);
};

/** Where a prerelease falls among the versions that share its first three parts. */
const RANK = { lowest: 0, prerelease: 1, release: 2, above: 3 };

/** The versions one comparator of a TypeScript range allows, from `low` up to but not including `high`.
 * @param {string} operator @param {string} version @returns {{ low?: number[], high?: number[] } | undefined}
 * undefined when TypeScript cannot parse it */
function comparatorBounds(operator, version) {
  const part = "([x*0]|[1-9]\\d*)";
  const partial = new RegExp(`^${part}(?:\\.${part}(?:\\.${part}(?:[-+][a-z0-9-.+]+)?)?)?$`, "i");
  const parts = partial.exec(version)?.slice(1);
  if (!parts) return undefined;
  const wildcard = parts.findIndex((text) => text === undefined || /[x*]/i.test(text));
  const fixed = parts.slice(0, wildcard < 0 ? 3 : wildcard).map(Number);
  if (!fixed.length) return /^[<>]$/.test(operator) ? { high: [0, 0, 0, RANK.lowest] } : {};
  const start = [...fixed, 0, 0].slice(0, 3);
  const after = (/** @type {number} */ at) =>
    start.map((value, index) => (index < at ? value : index === at ? value + 1 : 0));
  const last = fixed.length - 1;
  const isFull = last === 2;
  const low = [...start, isFull ? RANK.release : RANK.lowest];
  const high = isFull ? [...start, RANK.above] : [...after(last), RANK.lowest];
  switch (operator) {
    case ">=":
      return { low };
    case "<":
      return { high: low };
    case "<=":
      return { high };
    case ">":
      return { low: high };
    case "~":
      return { low: [...start, RANK.release], high: [...after(Math.min(last, 1)), RANK.release] };
    case "^": {
      const significant = fixed.findIndex((value) => value > 0);
      return {
        low: [...start, RANK.release],
        high: [...after(significant < 0 ? last : significant), RANK.release],
      };
    }
    case "from":
      return { low: [...start, RANK.release] };
    case "through":
      return { high: isFull ? high : [...after(last), RANK.release] };
    default:
      return { low, high };
  }
}

/** Whether a TypeScript version is in a range, by the grammar TypeScript has for its own version ranges.
 * It ignores a range it cannot parse. A range that names a prerelease is not evaluated.
 * @param {string | undefined} version @param {string} range @returns {boolean | undefined} */
function inVersionRange(version, range) {
  const alternatives = range
    .trim()
    .split("||")
    .filter(Boolean)
    .map((alternative) => {
      const [, from, through] = /^\s*(\S+)\s+-\s+(\S+)\s*$/.exec(alternative) ?? [];
      if (from && through)
        return [comparatorBounds("from", from), comparatorBounds("through", through)];
      return alternative
        .trim()
        .split(/\s+/)
        .map((text) => {
          const [, operator = "", rest = ""] = /^([<>]=?|[~^=])?(.*)$/.exec(text) ?? [];
          return comparatorBounds(operator, rest);
        });
    });
  if (alternatives.flat().includes(undefined)) return false;
  const [, major, minor, patch, tag] =
    /^(\d+)\.(\d+)\.(\d+)(-[a-z].*)?$/i.exec(version ?? "") ?? [];
  if (major === undefined || /\S[-+]\S/.test(range)) return undefined;
  const actual = [...[major, minor, patch].map(Number), tag ? RANK.prerelease : RANK.release];
  return (
    !alternatives.length ||
    alternatives.some((bounds) =>
      bounds.every(
        (bound) =>
          (!bound?.low || compareParts(actual, bound.low) >= 0) &&
          (!bound?.high || compareParts(actual, bound.high) < 0),
      ),
    )
  );
}

/** Whether a condition is active, `undefined` when that depends on an unknown TypeScript version.
 * @typedef {(condition: string) => boolean | undefined} IsActive */

/** TypeScript adds `types` to a caller's conditions, and never applies Node's `module-sync`.
 * @param {PackageFiles} files @param {string[]} conditions @param {Mode} mode @returns {IsActive} */
const activeConditions = (files, conditions, mode) => (name) => {
  if (mode === "runtime") return conditions.includes(name);
  if (name.startsWith("types@")) return inVersionRange(files.typescript, name.slice(6));
  return name === "types" || (name !== "module-sync" && conditions.includes(name));
};

/** `undefined` keeps looking. `null` blocks the subpath, but Node's arrays can fall back past it.
 * With `accepts`, TypeScript skips invalid or missing targets and stops at an explicit null.
 * Only `imports` may name another package.
 * @param {unknown} target @param {string} star @param {IsActive} isActive @param {boolean} isImports
 * @param {((file: string) => boolean) | undefined} accepts @returns {Declaration | null} */
function resolveTarget(target, star, isActive, isImports, accepts) {
  const invalid = accepts ? undefined : null;
  if (typeof target === "string") {
    const file = target.replaceAll("*", () => star);
    if (!target.startsWith("./")) return isImports && !/^(?:\.\.)?\//.test(target) ? file : invalid;
    const isInvalid = file
      .slice(2)
      .split(/[\\/]/)
      .some((part) => /^(?:\.\.?|node_modules)$/i.test(part));
    if (isInvalid) return invalid;
    return !accepts || accepts(file) ? file : undefined;
  }
  if (Array.isArray(target)) {
    /** @type {null | undefined} */
    let blocked = target.length ? undefined : invalid;
    for (const option of target) {
      const resolved = resolveTarget(option, star, isActive, isImports, accepts);
      if (resolved || (accepts && resolved === null)) return resolved;
      if (resolved === null) blocked = null;
    }
    return blocked;
  }
  if (target === null) return null;
  if (typeof target !== "object") return invalid;
  /** @type {Set<Declaration | null>} */
  const outcomes = new Set();
  for (const [condition, option] of Object.entries(target)) {
    const applies = condition === "default" || isActive(condition);
    if (applies === false) continue;
    const resolved = resolveTarget(option, star, isActive, isImports, accepts);
    if (resolved === undefined) continue;
    outcomes.add(resolved);
    if (applies) return agreed(outcomes);
  }
  if (outcomes.size) outcomes.add(undefined);
  return agreed(outcomes);
}

/** Node's PACKAGE_IMPORTS_EXPORTS_RESOLVE.
 * @param {Record<string, unknown>} map @param {string} key @param {IsActive} isActive
 * @param {(file: string) => boolean} [accepts] */
function resolveMap(map, key, isActive, accepts) {
  const isImports = key.startsWith("#");
  if (Object.hasOwn(map, key) && !key.includes("*")) {
    return resolveTarget(map[key], "", isActive, isImports, accepts);
  }
  const pattern = Object.keys(map)
    .filter((candidate) => {
      const [prefix = "", suffix, ...extra] = candidate.split("*");
      return (
        suffix !== undefined &&
        extra.length === 0 &&
        key !== prefix &&
        key.startsWith(prefix) &&
        key.endsWith(suffix) &&
        key.length >= candidate.length
      );
    })
    .sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length)[0];
  if (pattern === undefined) return undefined;
  const at = pattern.indexOf("*");
  return resolveTarget(
    map[pattern],
    key.slice(at, key.length - (pattern.length - at - 1)),
    isActive,
    isImports,
    accepts,
  );
}

/** @param {unknown} exports @returns {Record<string, unknown>} */
function exportMap(exports) {
  const isMap =
    typeof exports === "object" &&
    exports !== null &&
    !Array.isArray(exports) &&
    Object.keys(exports).some((key) => key.startsWith("."));
  return isMap ? /** @type {Record<string, unknown>} */ (exports) : { ".": exports };
}

/** @param {Manifest} manifest */
export const exportedSubpaths = (manifest) =>
  manifest.exports == null
    ? []
    : Object.entries(exportMap(manifest.exports))
        .filter(([key, target]) => target !== null && key !== "./package.json")
        .map(([key]) => key);

/** @param {string} file @returns {string | undefined} a package-relative path, unless it escapes */
function inside(file) {
  const normal = path.posix.normalize(file);
  return normal.startsWith("..") || path.posix.isAbsolute(normal) ? undefined : normal;
}

/** What TypeScript tries for a path, in order, after it drops any JavaScript or TypeScript extension.
 * @param {string} file @returns {{ typed: string[], untyped: string[] }} */
function substitutes(file) {
  const [extension = "", m = "", x] = /(?:\.d(?=\.[cm]?ts$))?\.([cm]?)[jt]s(x?)$/.exec(file) ?? [];
  const bare = file.slice(0, file.length - extension.length);
  if (m) return { typed: [`${bare}.${m}ts`, `${bare}.d.${m}ts`], untyped: [`${bare}.${m}js`] };
  const sources = [`${bare}.ts`, `${bare}.tsx`];
  return {
    typed: [...(x ? sources.reverse() : sources), `${bare}.d.ts`],
    untyped: [`${bare}.js`, `${bare}.jsx`],
  };
}

/** What TypeScript adds to a path that may omit its extension. */
const ADDED_EXTENSIONS = [".ts", ".tsx", ".d.ts"];

/** The declarations a path may name. Only the `require` loader adds an extension.
 * @param {string} file @param {Loader} loader */
const pathDeclarations = (file, loader) => [
  ...(SOURCE_FILE.test(file) ? substitutes(file).typed : []),
  ...(loader === "require" ? ADDED_EXTENSIONS.map((extension) => file + extension) : []),
];

/** The declarations an `exports` or `imports` target may name. A TypeScript file is exact.
 * @param {string} target */
function targetDeclarations(target) {
  if (TYPESCRIPT_FILE.test(target)) return [target];
  return SOURCE_FILE.test(target) ? substitutes(target).typed : [];
}

/** What an `imports` target that names a JSON file leads to. TypeScript 5 and later stop at the file only
 * with `resolveJsonModule`, which is not read here. Earlier versions pass over it, and need that setting to
 * read `<name>.json.d.ts`.
 * @param {PackageFiles} files @param {string} file @returns {Declaration} */
function jsonDeclaration(files, file) {
  const isModern = inVersionRange(files.typescript, ">=5.0");
  if (!isModern && files.has(`${file}.d.ts`)) return UNSETTLED;
  if (isModern === false) return undefined;
  const declared = firstFile(files, [file.replace(/json$/, "d.json.ts")]);
  if (declared && isModern) return declared;
  return declared || files.has(file) ? UNSETTLED : undefined;
}

/** The files a reference comment may name.
 * @param {string} target */
const referenceFiles = (target) =>
  path.posix.basename(target).includes(".")
    ? [target]
    : ADDED_EXTENSIONS.map((extension) => target + extension);

/** The runtime file a bundler finds for a path.
 * @param {PackageFiles} files @param {string} target */
function bundledFile(files, target) {
  const file = inside(target);
  if (file === undefined) return undefined;
  const extension = /\.([cm]?)jsx?$/.exec(file);
  const bare = extension ? file.slice(0, extension.index) : file;
  return firstFile(files, [
    file,
    ...["js", "cjs", "mjs", "json", "ts", "tsx"].map((ext) => `${file}.${ext}`),
    `${bare}.${extension?.[1] ?? ""}ts`,
    `${bare}.tsx`,
    ...["index.js", "index.cjs", "index.mjs", "index.ts"].map((name) =>
      path.posix.join(file, name),
    ),
  ]);
}

/** @param {unknown} value */
const text = (value) => (typeof value === "string" && value ? value : undefined);

/** @param {PackageFiles} files @param {string[]} candidates */
const firstFile = (files, candidates) =>
  candidates.map(inside).find((file) => file !== undefined && files.has(file));

/** @param {PackageFiles} files @param {string} directory @returns {Manifest | undefined} */
function directoryManifest(files, directory) {
  if (directory === ".") return files.manifest;
  const file = path.posix.join(directory, "package.json");
  return files.has(file)
    ? parseManifest(files.read(file), `${files.manifest.name}/${file}`)
    : undefined;
}

export const INDEX_FILES = NODE_EXTENSIONS.map((extension) => `index${extension}`);

/** @param {PackageFiles} files @param {string} directory @param {Manifest | undefined} manifest */
function mainFile(files, directory, manifest) {
  const main = text(manifest?.main);
  if (!main) return undefined;
  const target = path.posix.join(directory, main).replace(/\/$/, "");
  return firstFile(files, [
    ...["", ...NODE_EXTENSIONS].map((extension) => target + extension),
    ...INDEX_FILES.map((file) => path.posix.join(target, file)),
  ]);
}

/** Node's LOAD_AS_DIRECTORY, which never reads `exports`.
 * @param {PackageFiles} files @param {string} directory */
const directoryFile = (files, directory) =>
  mainFile(files, directory, directoryManifest(files, directory)) ??
  firstFile(
    files,
    INDEX_FILES.map((file) => path.posix.join(directory, file)),
  );

/** A path that Node and TypeScript read only as a directory. */
const DIRECTORY_PATH = /(?:^|\/)\.{0,2}$/;

/** The file Node loads for a path. `import` takes an exact file. Only `require` adds extensions and
 * reads directories.
 * @param {PackageFiles} files @param {string} target @param {Loader} loader */
function runtimeFile(files, target, loader) {
  if (loader === "import") return firstFile(files, [target]);
  const file = DIRECTORY_PATH.test(target)
    ? undefined
    : firstFile(
        files,
        ["", ...NODE_EXTENSIONS].map((extension) => target + extension),
      );
  const directory = inside(target)?.replace(/\/$/, "");
  return file ?? (directory === undefined ? undefined : directoryFile(files, directory));
}

/** Whether TypeScript stops at a JavaScript file for a path, which leaves the import untyped.
 * @param {PackageFiles} files @param {string} file */
function isUntyped(files, file) {
  const { typed, untyped } = substitutes(file);
  return !firstFile(files, typed) && Boolean(firstFile(files, untyped));
}

/** @param {PackageFiles} files @param {string} directory */
const indexDeclaration = (files, directory) =>
  firstFile(
    files,
    ADDED_EXTENSIONS.map((extension) => path.posix.join(directory, `index${extension}`)),
  );

/** The paths `typesVersions` puts in place of a name, `undefined` when it leaves the name alone.
 * @param {unknown} paths @param {string} name @returns {{ target: string, file: string }[] | undefined} */
function mappedPaths(paths, name) {
  const map = typeof paths === "object" && paths !== null ? paths : {};
  const [key] = Object.keys(map)
    .filter((candidate) => {
      const [prefix = "", suffix, ...extra] = candidate.split("*");
      if (suffix === undefined) return candidate === name;
      const fits = name.length >= prefix.length + suffix.length;
      return !extra.length && fits && name.startsWith(prefix) && name.endsWith(suffix);
    })
    .sort((a, b) => Number(b === name) - Number(a === name) || b.indexOf("*") - a.indexOf("*"));
  if (key === undefined) return undefined;
  const at = key.indexOf("*");
  const star = at < 0 ? "" : name.slice(at, name.length - (key.length - at - 1));
  const targets = /** @type {Record<string, unknown>} */ (map)[key];
  return (Array.isArray(targets) ? targets : [])
    .filter((target) => typeof target === "string")
    .map((target) => ({ target, file: star ? target.replace("*", () => star) : target }));
}

/** What a `typesVersions` mapping leads to. JavaScript that it names exactly leaves the import untyped.
 * TypeScript versions disagree about a `*` with nothing to stand for, and about a way out of `directory`.
 * @param {PackageFiles} files @param {string} directory @param {{ target: string, file: string }[]} mapping
 * @param {(file: string) => Declaration} load @returns {Declaration} */
function mappedDeclaration(files, directory, mapping, load) {
  for (const { target, file } of mapping) {
    const location = path.posix.join(directory, file).replace(/\/$/, "");
    const isWithin = /^(?!\.\.)./.test(path.posix.relative(directory, location));
    if (!isWithin || file.includes("*")) return UNSETTLED;
    const exact = /\.(?:[cm]?[jt]sx?|json)$/.test(target) && firstFile(files, [location]);
    if (exact) return TYPESCRIPT_FILE.test(exact) ? exact : UNSETTLED;
    const found = load(location);
    if (found) return found;
  }
  return undefined;
}

/** The declarations of a path in `directory`, which the `typesVersions` in `home` may map elsewhere.
 * TypeScript 7 falls back when a mapping leads to no file, where earlier versions stop.
 * @param {PackageFiles} files @param {string} home @param {string} directory @param {string} file
 * @param {(file: string) => Declaration} load @param {() => Declaration} unmapped */
function versionedDeclaration(files, home, directory, file, load, unmapped) {
  const { typesVersions } = directoryManifest(files, home) ?? {};
  const name = path.posix.relative(directory, file);
  if (typeof typesVersions !== "object" || typesVersions === null || name.startsWith("..")) {
    return unmapped();
  }
  /** @type {Set<Declaration>} */
  const outcomes = new Set();
  for (const [range, paths] of Object.entries(typesVersions)) {
    const applies = inVersionRange(files.typescript, range);
    if (applies === false) continue;
    const mapping = mappedPaths(paths, name);
    const mapped = mapping && mappedDeclaration(files, directory, mapping, load);
    if (mapping) outcomes.add(mapped);
    if (mapped === undefined) outcomes.add(unmapped());
    if (applies) return agreed(outcomes);
  }
  outcomes.add(unmapped());
  return agreed(outcomes);
}

/** The declarations of the file that a directory's `types` or `main` names, or of its index. When that file
 * would sit in a missing directory, TypeScript 7 applies `typesVersions` and earlier versions do not.
 * @param {PackageFiles} files @param {string} home @param {string} directory @param {string} file
 * @param {(file: string) => Declaration} load @param {() => Declaration} unmapped */
function versionedField(files, home, directory, file, load, unmapped) {
  const found = versionedDeclaration(files, home, directory, file, load, unmapped);
  const isDisputed =
    found !== undefined &&
    directoryManifest(files, home)?.typesVersions != null &&
    !files.list(path.posix.dirname(file)).length;
  return isDisputed ? UNSETTLED : found;
}

/** The declarations of a path that a `types` or `main` field in `home` names. Only a module package holds
 * it to the `import` loader's rules.
 * @param {PackageFiles} files @param {string} home @param {string} file @param {Loader} loader */
function fieldDeclaration(files, home, file, loader) {
  const isModule = directoryManifest(files, home)?.type === "module";
  const fieldLoader = isModule ? loader : "require";
  const exact = TYPESCRIPT_FILE.test(file) ? [file] : [];
  const found = firstFile(files, [...exact, ...pathDeclarations(file, fieldLoader)]);
  return found ?? (fieldLoader === "require" ? indexDeclaration(files, file) : undefined);
}

/** The declarations TypeScript loads for a path. A JavaScript file without declarations ends the search,
 * which a package name does not do. Only the `require` loader reads a directory, where `types` or `main`
 * comes before the index, and a `main` without declarations leaves the directory untyped.
 * @param {PackageFiles} files @param {string} target @param {Loader} loader */
function declarationFile(files, target, loader) {
  const directory = inside(target)?.replace(/\/$/, "");
  if (directory === undefined) return undefined;
  if (!DIRECTORY_PATH.test(target)) {
    if (isUntyped(files, directory)) return undefined;
    const file = firstFile(files, pathDeclarations(directory, loader));
    if (file) return file;
  }
  if (loader === "import") return undefined;
  const manifest = directoryManifest(files, directory);
  const types = text(manifest?.typings) ?? text(manifest?.types);
  const field = types ?? text(manifest?.main);
  const file = path.posix.join(directory, field ?? "index");
  const load = (/** @type {string} */ at) =>
    isUntyped(files, at) ? UNSETTLED : fieldDeclaration(files, directory, at, loader);
  const found = versionedField(files, directory, directory, file, load, () => {
    const declared = field && fieldDeclaration(files, directory, file, loader);
    if (declared || (field && isUntyped(files, file))) return declared;
    return !types && mainFile(files, directory, manifest)
      ? undefined
      : indexDeclaration(files, directory);
  });
  return found === UNSETTLED ? undefined : found;
}

/** The declarations of a directory in a package that is loaded by name. The fields in `home` count only
 * for that directory itself.
 * @param {PackageFiles} files @param {string} home @param {string} directory @param {Loader} loader */
function directoryDeclaration(files, home, directory, loader) {
  const manifest = directory === home ? directoryManifest(files, home) : undefined;
  const field = text(manifest?.typings) ?? text(manifest?.types) ?? text(manifest?.main);
  const file = path.posix.join(directory, field ?? "index");
  const load = (/** @type {string} */ at) => fieldDeclaration(files, home, at, loader);
  return versionedField(files, home, directory, file, load, () => {
    const declared = field && load(file);
    if (declared) return declared;
    return loader === "require" ? indexDeclaration(files, directory) : undefined;
  });
}

/** The declarations TypeScript loads for a name in a package without an `exports` map. Unlike
 * `declarationFile`, it skips JavaScript without declarations, and either loader reads `types` and `main`.
 * @param {PackageFiles} files @param {string} subpath @param {Loader} loader @returns {Declaration} */
function packageDeclaration(files, subpath, loader) {
  const directory = path.posix.normalize(subpath).replace(/\/$/, "");
  const home = directoryManifest(files, directory) ? directory : ".";
  const load = (/** @type {string} */ at) =>
    (at !== "." && firstFile(files, pathDeclarations(at, loader))) ||
    directoryDeclaration(files, home, at, loader);
  if (directory === ".") return load(".") ?? indexDeclaration(files, ".");
  if (home === directory) return load(directory);
  return versionedDeclaration(files, ".", ".", directory, load, () => load(directory));
}

/** What an `exports` map names for a subpath. `null` blocks it.
 * @param {PackageFiles} files @param {string} subpath @param {string[]} conditions @param {Mode} mode */
function exportTarget(files, subpath, conditions, mode) {
  const map = exportMap(files.manifest.exports);
  const isActive = activeConditions(files, conditions, mode);
  if (mode === "runtime") return resolveMap(map, subpath, isActive);
  return resolveMap(map, subpath, isActive, (file) =>
    Boolean(firstFile(files, targetDeclarations(file))),
  );
}

/** Conditions that name neither loader, or both, read a subpath as `import` does.
 * @param {PackageFiles} files @param {string} subpath @param {string[]} conditions @param {Mode} mode
 * @returns {Declaration} */
function resolveEntry(files, subpath, conditions, mode) {
  const { manifest } = files;
  if (manifest.exports != null) {
    const target = exportTarget(files, subpath, conditions, mode);
    if (target === UNSETTLED) return target;
    if (!target?.startsWith("./")) return undefined;
    return firstFile(files, mode === "types" ? targetDeclarations(target) : [target]);
  }
  const isRequire = conditions.includes("require") && !conditions.includes("import");
  const loader = isRequire ? "require" : "import";
  if (mode === "types") return packageDeclaration(files, subpath, loader);
  return subpath === "." ? directoryFile(files, ".") : runtimeFile(files, subpath, loader);
}

/** @param {PackageFiles} files @param {string} subpath @param {string[]} conditions */
function runtimeEntry(files, subpath, conditions) {
  const entry = resolveEntry(files, subpath, conditions, "runtime");
  return entry === UNSETTLED ? undefined : entry;
}

/** The declarations of an entry point.
 * @param {PackageFiles} files @param {string} subpath @param {string[]} conditions
 * @param {boolean} isReference whether a file names the subpath, so `conditions` holds its real loader */
function typesEntry(files, subpath, conditions, isReference) {
  // A caller may omit the extension of a subpath that has only declarations, whatever its loader.
  const isLoose =
    !isReference && subpath !== "." && !SOURCE_FILE.test(subpath) && files.manifest.exports == null;
  return resolveEntry(files, subpath, isLoose ? ["require"] : conditions, "types");
}

/** Whether TypeScript's search for a name ends at this copy, `further` when it goes on to the next one.
 * `unknown` covers an entry that is blocked or unsettled.
 * @param {PackageFiles} files @param {string} subpath @param {string[]} conditions @param {boolean} isReference
 * @returns {"declared" | "further" | "unknown"} */
export function declarationSearch(files, subpath, conditions, isReference) {
  const entry = typesEntry(files, subpath, conditions, isReference);
  if (entry === UNSETTLED) return "unknown";
  if (entry) return "declared";
  const isBlocked =
    files.manifest.exports != null && exportTarget(files, subpath, conditions, "types") === null;
  return isBlocked ? "unknown" : "further";
}

/** Whether a directory without a package.json, or a file beside it, declares the entry.
 * @param {string} location the path an import names, under node_modules */
export const isLooseDeclaration = (location) =>
  ADDED_EXTENSIONS.some(
    (extension) =>
      fs.existsSync(location + extension) ||
      fs.existsSync(path.join(location, `index${extension}`)),
  );

/** The nearest package.json above a file, which sets its module format and its `#` names.
 * @param {PackageFiles} files @param {string} file @returns {{ directory: string, manifest: Manifest }} */
function packageScope(files, file) {
  for (let dir = path.posix.dirname(file); dir !== "."; dir = path.posix.dirname(dir)) {
    const manifest = directoryManifest(files, dir);
    if (manifest) return { directory: dir, manifest };
  }
  return { directory: ".", manifest: files.manifest };
}

/** The loader TypeScript gives a static or type `import`, from the module format of the file that holds it.
 * @param {PackageFiles} files @param {string} file @returns {Loader} */
function formatLoader(files, file) {
  if (/\.[cm]ts$/.test(file)) return file.endsWith(".mts") ? "import" : "require";
  return packageScope(files, file).manifest.type === "module" ? "import" : "require";
}

/** @param {PackageFiles} files @param {string} importer @param {ModuleImport} reference @returns {Loader} */
function referenceLoader(files, importer, { syntax, resolutionMode }) {
  if (resolutionMode) return resolutionMode;
  if (syntax === "require") return "require";
  // Only a runtime `import()` ignores the module format TypeScript gives the file.
  const followsFormat = DECLARATION_FILE.test(importer) || syntax !== "import()";
  return TYPESCRIPT_FILE.test(importer) && followsFormat ? formatLoader(files, importer) : "import";
}

/** The caller's conditions, with its loader replaced by the one this reference uses.
 * @param {PackageFiles} files @param {string} importer @param {ModuleImport} reference @param {string[]} conditions */
export function referenceConditions(files, importer, reference, conditions) {
  const loader = referenceLoader(files, importer, reference);
  return [loader, ...conditions.filter((name) => name !== "import" && name !== "require")];
}

/** Node runs JavaScript only, so a TypeScript file's references are read as its compiler or bundler would.
 * @param {string} importer @param {Mode} mode */
const followsNode = (importer, mode) => mode === "runtime" && !TYPESCRIPT_FILE.test(importer);

/** @param {PackageFiles} files @param {string} importer @param {ModuleImport} reference @param {string[]} conditions @param {Mode} mode */
function resolveInternal(files, importer, reference, conditions, mode) {
  const { id } = reference;
  const exact = followsNode(importer, mode);
  if (/^\.\.?(?:\/|$)/.test(id)) {
    const target = `${path.posix.dirname(importer)}/${id}`;
    const loader = referenceLoader(files, importer, reference);
    if (mode === "types") return declarationFile(files, target, loader);
    return exact ? runtimeFile(files, target, loader) : bundledFile(files, target);
  }
  const active = () => referenceConditions(files, importer, reference, conditions);
  if (id.startsWith("#")) {
    const { directory, manifest } = packageScope(files, importer);
    if (!manifest.imports) return undefined;
    const map = /** @type {Record<string, unknown>} */ (manifest.imports);
    const isActive = activeConditions(files, active(), mode);
    const target =
      mode === "runtime"
        ? resolveMap(map, id, isActive)
        : resolveMap(map, id, isActive, (target) => {
            const file = path.posix.join(directory, target);
            if (file.endsWith(".json")) return Boolean(jsonDeclaration(files, file));
            // An imports target can resolve to JavaScript before a later target supplies declarations.
            return (
              Boolean(firstFile(files, targetDeclarations(file))) ||
              (/\.(?:[cm]?js|jsx)$/.test(file) && isUntyped(files, file))
            );
          });
    if (typeof target !== "string" || !target.startsWith("./")) return undefined;
    const file = path.posix.join(directory, target);
    if (mode === "types") {
      const declared = file.endsWith(".json")
        ? jsonDeclaration(files, file)
        : firstFile(files, targetDeclarations(file));
      return declared === UNSETTLED ? undefined : declared;
    }
    return exact ? runtimeFile(files, file, "import") : bundledFile(files, file);
  }
  const { name } = files.manifest;
  if (name && (id === name || id.startsWith(`${name}/`))) {
    // Without an exports map, the `require` lookup also covers every file `import` accepts.
    const loose = mode === "runtime" && !exact && files.manifest.exports == null;
    const names = loose ? ["require"] : active();
    const entry = resolveEntry(files, `.${id.slice(name.length)}`, names, mode);
    return entry === UNSETTLED ? undefined : entry;
  }
  return undefined;
}

/** The declaration file a module names, when it is in the same package.
 * @param {PackageFiles} files @param {string[]} conditions */
export const declarationResolver =
  (files, conditions) => (/** @type {string} */ importer, /** @type {ModuleImport} */ reference) =>
    resolveInternal(files, importer, reference, conditions, "types");

/** Whether a subpath without a runtime entry has code that Node would load under another name or loader,
 * so its declarations describe an import that fails.
 * @param {PackageFiles} files @param {string} subpath */
const hasUnreachableCode = (files, subpath) =>
  files.manifest.exports == null &&
  subpath !== "." &&
  Boolean(bundledFile(files, subpath) ?? runtimeEntry(files, subpath, ["require"]));

/** Blanks out the types in TypeScript source, as Node does, so every line keeps its number.
 * @param {string} source @returns {string | undefined} undefined when Node cannot erase them in place */
function eraseTypes(source) {
  try {
    return stripTypeScriptTypes(source);
  } catch (error) {
    const { code } = /** @type {NodeJS.ErrnoException} */ (error);
    if (code === "ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX" || code === "ERR_INVALID_TYPESCRIPT_SYNTAX") {
      return undefined;
    }
    throw error;
  }
}

/** The TypeScript lines that run as written. A changed line is not what the package ships, and a comment
 * above an erased type describes something no caller can import.
 * @param {string} source @param {string} erased the same lines without their types
 * @returns {Pick<CorpusFile, "text" | "omitted">} */
function runtimeLines(source, erased) {
  const lines = source.split("\n");
  const kept = erased.split("\n");
  /** @type {number[]} */
  const omitted = [];
  let aboveType = false;
  for (let at = lines.length - 1; at >= 0; at--) {
    const line = lines[at] ?? "";
    const isChanged = line !== kept[at];
    aboveType = isChanged ? !kept[at]?.trim() : aboveType && /^\s*(?:\/?\*|\/\/)/.test(line);
    if (isChanged || aboveType) omitted.push(at);
  }
  const blank = new Set(omitted);
  return { text: lines.map((line, at) => (blank.has(at) ? "" : line)).join("\n"), omitted };
}

/** Collects the files one entry point reaches, plus the package's own docs. When Node and TypeScript load
 * different copies, `only` takes one side of each: `types` is the declarations alone, and `runtime` is
 * everything else.
 * @param {PackageFiles} files @param {string} subpath @param {string[]} conditions
 * @param {{ isReference?: boolean, only?: Mode }} [options] `isReference` as in `typesEntry`
 * @returns {Corpus | undefined} undefined when the package does not expose the subpath */
export function buildCorpus(files, subpath, conditions, { isReference = false, only } = {}) {
  let runtime = runtimeEntry(files, subpath, conditions);
  const declared = typesEntry(files, subpath, conditions, isReference);
  const isUnsettled = declared === UNSETTLED;
  let types = isUnsettled ? undefined : declared;
  if (only === "types") {
    runtime = undefined;
  } else {
    const isMissing = !runtime && !types && !isUnsettled;
    if (isMissing && (subpath !== "." || files.manifest.exports != null)) return undefined;
    if (!runtime && hasUnreachableCode(files, subpath)) return undefined;
    if (only === "runtime") types = undefined;
  }

  /** @type {Map<string, CorpusFile>} */
  const found = new Map();
  /** @type {Set<string>} */
  const reexports = new Set();
  /** @type {Set<string>} */
  const skipped = new Set();
  /** @type {Set<string>} */
  const unerased = new Set();
  /** @type {Set<string>} */
  const altered = new Set();
  let size = 0;
  /** Returns the text whose imports to follow, which an omitted line may hold. */
  const add = (/** @type {Omit<CorpusFile, "text" | "omitted">} */ file) => {
    const content = files.read(file.path);
    if (
      content.length > MAX_FILE_CHARS ||
      size + content.length > MAX_TOTAL_CHARS ||
      found.size >= MAX_FILES
    ) {
      skipped.add(file.path);
      return undefined;
    }
    // The types walk ran first, so TypeScript does not load a source that only the runtime walk reaches.
    const isErased = file.kind === "runtime" && TYPESCRIPT_FILE.test(file.path);
    const code = isErased ? eraseTypes(content) : content;
    if (code === undefined) {
      unerased.add(file.path);
      return content;
    }
    size += content.length;
    const evidence = isErased ? runtimeLines(content, code) : { text: content };
    if (evidence.omitted?.length) altered.add(file.path);
    found.set(file.path, { ...file, ...evidence });
    return code;
  };

  /** @type {[string | undefined, Mode][]} */
  const starts = [
    [types, "types"],
    [runtime, "runtime"],
  ];
  for (const [start, mode] of starts) {
    const queue = start ? [start] : [];
    for (const file of queue) {
      if (
        found.has(file) ||
        skipped.has(file) ||
        unerased.has(file) ||
        !(SOURCE_FILE.test(file) || file.endsWith(".json"))
      )
        continue;
      const content = add({ path: file, kind: mode, scope: "entry" });
      if (content === undefined || !SOURCE_FILE.test(file)) continue;
      const { imports, references, reexports: names } = moduleReferences(content);
      for (const reference of imports) {
        const next = resolveInternal(files, file, reference, conditions, mode);
        if (next) queue.push(next);
      }
      // Node ignores a reference comment.
      for (const target of followsNode(file, mode) ? [] : references) {
        const next = firstFile(
          files,
          referenceFiles(path.posix.join(path.posix.dirname(file), target)),
        );
        if (next) queue.push(next);
      }
      for (const id of names) {
        if (/^(?:[./#]|node:)/.test(id) || id.startsWith(`${files.manifest.name}/`)) continue;
        reexports.add(id);
      }
    }
  }

  const docs = [
    ...files.list(".").filter((file) => /^readme(?:\.\w+)?$/i.test(file)),
    ...["docs", "dist/docs"]
      .flatMap((dir) => files.list(dir))
      .filter((file) => /\.mdx?$/i.test(file)),
  ];
  for (const file of only === "types" ? [] : docs)
    add({ path: file, kind: "docs", scope: "package" });
  const listed = (/** @type {string} */ why, /** @type {Set<string>} */ paths) =>
    paths.size ? [`${why}: ${[...paths].slice(0, 5).join(", ")} (${paths.size} in total).`] : [];
  return {
    entry: { ...(runtime && { runtime }), ...(types && { types }) },
    files: [...found.values()],
    reexports: [...reexports],
    isUnsettled,
    notes: [
      ...(isUnsettled
        ? [
            `Declarations of ${files.manifest.name} are left out because they depend on the TypeScript version, ${files.typescript ? `and ${files.typescript} does not settle which apply` : "and no installed or locked one was found for this consumer"}.`,
          ]
        : []),
      ...listed("Not searched because of size", skipped),
      ...listed("Not searched because Node cannot erase their types", unerased),
      ...listed("Lines that hold types were not searched in runtime source", altered),
    ],
  };
}

/** @param {string} root a real path @param {Manifest} manifest @param {string | undefined} typescript
 * @returns {PackageFiles} */
export function diskFiles(root, manifest, typescript) {
  const real = (/** @type {string} */ file) => {
    const absolute = path.join(root, file);
    if (!fs.existsSync(absolute)) return undefined;
    const resolved = fs.realpathSync(absolute);
    return resolved === root || resolved.startsWith(root + path.sep) ? resolved : undefined;
  };
  return {
    manifest,
    typescript,
    has: (file) => {
      const resolved = real(file);
      return resolved !== undefined && fs.statSync(resolved).isFile();
    },
    read: (file) => fs.readFileSync(path.join(root, file), "utf8"),
    list: (dir) => {
      const resolved = real(dir);
      if (!resolved || !fs.statSync(resolved).isDirectory()) return [];
      return fs
        .readdirSync(resolved, { recursive: dir !== ".", withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) =>
          path.posix.join(dir, path.relative(resolved, path.join(entry.parentPath, entry.name))),
        )
        .sort();
    },
  };
}

/** @param {Map<string, string>} contents @param {Manifest} manifest @param {string | undefined} typescript
 * @returns {PackageFiles} */
export const memoryFiles = (contents, manifest, typescript) => ({
  manifest,
  typescript,
  has: (file) => contents.has(file),
  read: (file) => contents.get(file) ?? "",
  list: (dir) =>
    [...contents.keys()]
      .filter((file) => (dir === "." ? !file.includes("/") : file.startsWith(`${dir}/`)))
      .sort(),
});

/** Whether a packed file could ever be part of a corpus. @param {string} file */
export const isCorpusFile = (file) =>
  SOURCE_FILE.test(file) ||
  DECLARATION_FILE.test(file) ||
  /\.(?:json|mdx?)$/i.test(file) ||
  /^readme/i.test(file);
