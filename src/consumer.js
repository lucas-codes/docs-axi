import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { FAILSAFE_SCHEMA, loadAll } from "js-yaml";
import { INDEX_FILES, NODE_EXTENSIONS, parseManifest } from "./corpus.js";
import { failure, parsing, record } from "./outcome.js";
import { REGISTRY } from "./registry.js";
import { isExact } from "./request.js";

/** @import { Manifest } from "./corpus.js" */
/** @import { Loader } from "./imports.js" */
/** @typedef {{ root: string, manifest: Manifest, version: string, linked: boolean }} Installed */
/** @typedef {{ installed?: Installed | undefined, shadow?: string, isSelf?: boolean, copies: Installed[] }} Resolution
 * `shadow` is a path where Node stops although no package.json says which package it is, or with `isSelf`
 * the caller's own package, which Node uses before any node_modules. `copies` are the releases the search
 * met, nearest first. Without `installed` or `shadow`, `import` and `require` stop at different ones. */
/** @typedef {{ name: string, version: string, integrity?: string, isPublic: boolean, patched: boolean, specifier?: string }} Locked
 * `specifier` is the declared spec that a pnpm lockfile says it resolved. */
/** @typedef {{ file?: string, locked?: Locked, patched(name: string, version: string): boolean, notes: string[] }} Lockfile */

/** @param {string} dir @returns {string[]} dir and its ancestors, nearest first */
export function ancestors(dir) {
  const parent = path.dirname(dir);
  return parent === dir ? [dir] : [dir, ...ancestors(parent)];
}

/** @param {string} file */
const readIfPresent = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : undefined);

/** @template T @param {string} file @param {(content: string) => T} parse */
const parseLockfile = (file, parse) =>
  parsing(file, "invalid_lockfile", `Repair or regenerate ${file}, then retry.`, () =>
    parse(fs.readFileSync(file, "utf8")),
  );

/** @template T @param {string} file @param {(content: string) => unknown} load
 * @param {(config: Record<string, any>) => T} read @returns {T | undefined} */
function readConfig(file, load, read) {
  return parsing(file, "invalid_package", `Repair ${file}, then retry.`, () => {
    const content = readIfPresent(file);
    return content === undefined ? undefined : read(record(load(content)));
  });
}

/** @template T @param {string} dir @param {(config: Record<string, any>) => T} read */
const readPackageJson = (dir, read) => readConfig(path.join(dir, "package.json"), JSON.parse, read);

/** @param {string} content */
const loadYaml = (content) => loadAll(content)[0] ?? {};

/** @template T @param {string} dir @param {(config: Record<string, any>) => T} read */
const readPnpmWorkspace = (dir, read) =>
  readConfig(path.join(dir, "pnpm-workspace.yaml"), loadYaml, read);

/** The manifests in a directory that pnpm may read.
 * @param {string} dir */
const projectManifests = (dir) =>
  ["package.json", "package.json5", "package.yaml"].filter((file) =>
    fs.existsSync(path.join(dir, file)),
  );

/** Reads package.json, or the package.yaml that pnpm accepts in its place. It ignores what
 * `refuseUnclearManifest` refuses, so anything that permits a registry request must call that too.
 * @template T @param {string} dir @param {(config: Record<string, any>) => T} read */
const readProject = (dir, read) =>
  projectManifests(dir)[0] === "package.yaml"
    ? readConfig(path.join(dir, "package.yaml"), loadYaml, read)
    : readPackageJson(dir, read);

/** Stops where a manifest is JSON5, which is not parsed, or where several compete.
 * @param {string} dir */
function refuseUnclearManifest(dir) {
  const manifests = projectManifests(dir);
  if (manifests.length < 2 && manifests[0] !== "package.json5") return;
  const found = manifests.map((file) => path.join(dir, file)).join(" and ");
  throw failure(
    "invalid_package",
    `Cannot tell which packages are private from ${found}, so nothing was requested. One package.json or package.yaml per directory is supported, and package.json5 is not.`,
    [
      `Keep a single package.json or package.yaml in ${dir}, or look up an installed copy without a version.`,
    ],
  );
}

/** @param {string} file @returns {Manifest & { packageManager?: unknown } | undefined} */
export function readManifest(file) {
  const content = readIfPresent(file);
  return content === undefined ? undefined : parseManifest(content, file);
}

/** The node_modules directories that `require` and TypeScript search for a caller, nearest first.
 * @param {string} consumer */
export const moduleDirectories = (consumer) =>
  ancestors(consumer)
    .filter((dir) => path.basename(dir) !== "node_modules")
    .map((dir) => path.join(dir, "node_modules"));

/** @param {string} modules a node_modules directory @param {string} name @returns {Installed | undefined} */
export function installedIn(modules, name) {
  const link = path.join(modules, name);
  const manifest = readManifest(path.join(link, "package.json"));
  if (!manifest) return undefined;
  const root = fs.realpathSync(link);
  return {
    root,
    manifest,
    version: manifest.version || "unversioned",
    linked: !root.split(path.sep).includes("node_modules"),
  };
}

/** @param {string} location @param {"file" | "directory"} kind */
const isPresent = (location, kind) =>
  fs.existsSync(location) && fs.statSync(location).isDirectory() === (kind === "directory");

/** Where `require` stops in a node_modules directory for a package without `exports`. It goes on to the next
 * directory when it finds nothing to load, even past a package.json.
 * @param {string} modules @param {string} name @param {string} subpath */
function requireStop(modules, name, subpath) {
  const location = path.join(modules, name, subpath);
  const file = ["", ...NODE_EXTENSIONS]
    .map((extension) => location + extension)
    .find((candidate) => isPresent(candidate, "file"));
  if (file) return file;
  // Node throws when a `main` leads nowhere, so it never goes on to an outer copy.
  const main = readManifest(path.join(location, "package.json"))?.main;
  if (main && typeof main === "string") return location;
  return INDEX_FILES.map((index) => path.join(location, index)).find((candidate) =>
    isPresent(candidate, "file"),
  );
}

/** One loader's node_modules walk. `import` stops at any directory with the name. When `require` finds
 * nothing to load, the nearest release answers, for its declarations and docs.
 * @param {string} consumer @param {string} name @param {string} subpath @param {Loader} loader
 * @returns {Resolution} */
function walk(consumer, name, subpath, loader) {
  /** @type {Installed[]} */
  const copies = [];
  for (const dir of ancestors(consumer)) {
    // Only `import` looks for a node_modules directory inside another one.
    if (loader === "require" && path.basename(dir) === "node_modules") continue;
    const modules = path.join(dir, "node_modules");
    const directory = path.join(modules, name);
    const installed = installedIn(modules, name);
    if (installed) copies.push(installed);
    if (installed && (loader === "import" || installed.manifest.exports != null)) {
      return { installed, copies };
    }
    const stop =
      loader === "require"
        ? requireStop(modules, name, subpath)
        : isPresent(directory, "directory")
          ? directory
          : undefined;
    if (!stop) continue;
    // `require` tries a file beside the directory first, which the package.json does not describe.
    const isBeside = path.relative(directory, stop).startsWith("..");
    return installed && !isBeside ? { installed, copies } : { shadow: stop, copies };
  }
  return { installed: copies[0], copies };
}

/** The package around a caller, when Node resolves `name` to it. The nearest package.json decides, whatever
 * it holds, and Node reads only these two types of `exports`.
 * @param {string} consumer @param {string} name @returns {string | undefined} */
function selfReference(consumer, name) {
  for (const dir of ancestors(consumer)) {
    if (path.basename(dir) === "node_modules") return undefined;
    const isSelf = readPackageJson(
      dir,
      ({ name: own, exports }) =>
        own === name &&
        (typeof exports === "string" || (typeof exports === "object" && exports !== null)),
    );
    if (isSelf !== undefined) return isSelf ? dir : undefined;
  }
  return undefined;
}

/** The copy Node loads for a caller. A link in node_modules can lead back to the caller's own package, which
 * then answers as that copy.
 * @param {string} consumer @param {string} name @param {string} subpath @param {string[]} conditions
 * @returns {Resolution} */
export function findInstalled(consumer, name, subpath, conditions) {
  const found = searchModules(consumer, name, subpath, conditions);
  const self = selfReference(consumer, name);
  return self === undefined || found.installed?.root === self
    ? found
    : { shadow: self, isSelf: true, copies: found.copies };
}

/** The copy the node_modules walk finds. Conditions that name neither loader, or both, need the two to agree.
 * @param {string} consumer @param {string} name @param {string} subpath @param {string[]} conditions
 * @returns {Resolution} */
function searchModules(consumer, name, subpath, conditions) {
  const both = /** @type {Loader[]} */ (["import", "require"]);
  const named = both.filter((loader) => conditions.includes(loader));
  const found = (named.length ? named : both)
    .map((loader) => walk(consumer, name, subpath, loader))
    .filter(({ installed, shadow }) => installed || shadow);
  const shadowed = found.find(({ shadow }) => shadow);
  if (shadowed) return shadowed;
  const copies = [
    ...new Map(found.flatMap((it) => it.copies).map((copy) => [copy.root, copy])).values(),
  ];
  const isAgreed = new Set(found.map(({ installed }) => installed?.root)).size === 1;
  return { installed: isAgreed ? found[0]?.installed : undefined, copies };
}

/** Whether a dependency spec can only mean a package from the npm registry. Every path, URL, git and
 * workspace form has a colon, a slash, a leading dot or an archive extension, and no range or tag does.
 * @param {string} spec */
const isRegistrySpec = (spec) =>
  spec.startsWith("npm:") || !/^\.|[:/\\]|\.(?:tgz|tar|tar\.gz)$/i.test(spec);

/** Whether a dependency spec may install a package with another name. Yarn and pnpm also write a plain range
 * after `npm:`, which keeps the name, but npm reads `npm:1.x` as a package named `1.x`. Only a character that
 * no package name holds, as in `npm:^1.0.0`, makes it a range to all of them.
 * @param {string} spec @param {string} name as declared */
function isAliasSpec(spec, name) {
  if (!spec.startsWith("npm:")) return false;
  const target = spec.slice("npm:".length);
  const isSameName = target === name || target.startsWith(`${name}@`);
  const isOnlyRange = /^[~^<>=*v\d][^@/:]*$/.test(target) && /[^\w.!~*'()-]/.test(target);
  return !isSameName && !isOnlyRange;
}

/** @typedef {(spec: string) => boolean} SpecTest */
/** @type {SpecTest} */
const isOutsideSpec = (spec) => !isRegistrySpec(spec);

/** @param {unknown} group @param {string} name @param {string} field @returns {string | undefined} */
function specIn(group, name, field) {
  const specs = record(group ?? {});
  if (!Object.hasOwn(specs, name)) return undefined;
  const spec = specs[name];
  if (typeof spec !== "string") throw new TypeError(`${field}.${name} is not a string`);
  return spec.trim();
}

/** @param {string} dir @param {string} name */
const declaredSpecs = (dir, name) =>
  readProject(dir, (manifest) =>
    ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap(
      (field) => {
        const spec = specIn(manifest[field], name, field);
        return spec === undefined ? [] : [{ spec, decides: field !== "peerDependencies" }];
      },
    ),
  ) ?? [];

/** Whether a spec written in `dir`, or the catalog entry it refers to, passes a test. pnpm refuses to
 * install a catalog spec that has no entry, so one always passes.
 * @param {string} spec @param {string} name @param {string} dir @param {SpecTest} test */
function specPasses(spec, name, dir, test) {
  if (!spec.startsWith("catalog:")) return test(spec);
  const catalog = spec.slice("catalog:".length) || "default";
  for (const root of ancestors(dir)) {
    const found = readPnpmWorkspace(root, (config) => {
      const named = record(config.catalogs ?? {})[catalog];
      const group = named ?? (catalog === "default" ? config.catalog : undefined);
      return { entry: specIn(group, name, `catalog ${catalog}`) };
    });
    if (found) return found.entry === undefined || test(found.entry);
  }
  return false;
}

/** The specs that npm `overrides`, pnpm `overrides` or `resolutions` set for a package. Parent and
 * version selectors are not evaluated, so an override that covers some copies counts for all.
 * @param {unknown} overrides @param {string} name @returns {string[]} */
const overrideSpecs = (overrides, name) =>
  Object.entries(record(overrides ?? {})).flatMap(([key, value]) => {
    // pnpm writes `parent>name@range`, where the range may itself hold a `>`.
    const selector = key.split(/(?<=[^ |@])>/).at(-1) ?? "";
    const target = /(?:^|\/)((?:@[^/@]+\/)?[^/@]+)(?:@.*)?$/.exec(selector)?.[1];
    const nested = typeof value === "string" ? [] : overrideSpecs(value, name);
    const own = typeof value === "string" ? value : value["."];
    return target === name && typeof own === "string" ? [own.trim(), ...nested] : nested;
  });

/** Whether an override in `dir` gives this package a spec that passes a test.
 * @param {string} dir @param {string} name @param {SpecTest} test */
function overridePasses(dir, name, test) {
  const specs = [
    ...(readProject(dir, ({ overrides, resolutions, pnpm }) =>
      [overrides, resolutions, record(pnpm ?? {}).overrides].flatMap((group) =>
        overrideSpecs(group, name),
      ),
    ) ?? []),
    ...(readPnpmWorkspace(dir, ({ overrides }) => overrideSpecs(overrides, name)) ?? []),
  ];
  return specs.some((spec) => {
    if (!spec.startsWith("$")) return specPasses(spec, name, dir, test);
    const reference = spec.slice(1);
    const declared = declaredSpecs(dir, reference);
    return !declared.length || declared.some((it) => specPasses(it.spec, reference, dir, test));
  });
}

/** @param {unknown} patterns @returns {string[]} */
function patternList(patterns) {
  if (!Array.isArray(patterns) || patterns.some((pattern) => typeof pattern !== "string"))
    throw new TypeError("workspace patterns are not an array of strings");
  return patterns;
}

const WORKSPACE_ENTRY_LIMIT = 100_000;

/** The paths that workspace patterns select. A later pattern can bring back what an earlier `!`
 * removed, as in npm. pnpm would leave it out.
 * @param {string} root @param {string[]} patterns */
function workspacePaths(root, patterns) {
  /** @type {Set<string>} */
  const paths = new Set();
  let entries = 0;
  const exclude = (/** @type {string} */ entry) => {
    if (++entries > WORKSPACE_ENTRY_LIMIT)
      throw new RangeError(`workspace patterns cover over ${WORKSPACE_ENTRY_LIMIT} entries`);
    return /^(?:node_modules|bower_components)$/.test(path.basename(entry));
  };
  for (const pattern of patterns) {
    const glob = path.join(".", pattern.replace(/^!/, ""));
    if (pattern.startsWith("!")) {
      for (const found of paths)
        if (path.matchesGlob(path.join(found, "package.json"), path.join(glob, "package.json")))
          paths.delete(found);
    } else {
      // Globbing for package.json itself would skip symlinked members.
      for (const found of fs.globSync(glob, { cwd: root, exclude })) paths.add(path.join(found));
    }
  }
  return [...paths].map((found) => path.join(root, found));
}

/** Whether a workspace rooted at `root` has a member with this name, installed or not.
 * @param {string} root @param {string} name */
function hasMember(root, name) {
  const npm = readPackageJson(root, ({ workspaces }) =>
    workspaces == null
      ? undefined
      : patternList(Array.isArray(workspaces) ? workspaces : (record(workspaces).packages ?? [])),
  );
  const pnpm = readPnpmWorkspace(root, ({ packages }) => patternList(packages ?? []));
  const members = (/** @type {string[]} */ patterns) =>
    parsing(root, "invalid_package", `Narrow the workspace patterns in ${root}, then retry.`, () =>
      workspacePaths(root, patterns),
    );
  const manifestOf = (/** @type {string} */ dir) => readManifest(path.join(dir, "package.json"));
  const isNamed = (/** @type {string} */ dir) => {
    refuseUnclearManifest(dir);
    return readProject(dir, (manifest) => record(manifest, ["name"]).name) === name;
  };
  return (
    ((npm || pnpm) && isNamed(root)) ||
    members(pnpm ?? []).some(isNamed) ||
    members(npm ?? []).some((dir) => {
      const manifest = manifestOf(dir);
      return manifest && (manifest.name ? manifest.name === name : dir.endsWith(`/${name}`));
    })
  );
}

/** Whether the nearest manifest that decides where this dependency comes from gives it a spec that
 * passes a test. A peer range leaves that to a manifest further up.
 * @param {string[]} dirs @param {string} name @param {SpecTest} test */
function dependencyPasses(dirs, name, test) {
  for (const dir of dirs) {
    const specs = declaredSpecs(dir, name);
    if (specs.some(({ spec }) => specPasses(spec, name, dir, test))) return true;
    if (specs.some(({ decides }) => decides)) return false;
  }
  return false;
}

/** Whether a declaration, an override or a workspace member gives this package a source other than
 * the registry. A member counts whatever range its dependents declare.
 * @param {string} consumer @param {string} name */
export function declaresOutsideRegistry(consumer, name) {
  const dirs = ancestors(consumer);
  dirs.forEach(refuseUnclearManifest);
  return (
    dependencyPasses(dirs, name, isOutsideSpec) ||
    dirs.some((dir) => overridePasses(dir, name, isOutsideSpec) || hasMember(dir, name))
  );
}

/** Whether this name may be an npm alias here, although no installed copy or lock entry gives its real name.
 * A pnpm lockfile that resolved the same spec to this name shows that it is none.
 * @param {string} consumer @param {string} name
 * @param {boolean} isResolved whether a copy or lock entry has this very name. That cannot be what a
 * declared alias installs, but it can be a copy that an override for another parent leaves alone. */
export function isUnresolvedAlias(consumer, name, isResolved) {
  const dirs = ancestors(consumer);
  const isLockedAsItself = (/** @type {string} */ spec) => {
    const { locked } = readLockfile(consumer, name);
    return locked?.specifier === spec && locked.name === name;
  };
  const isAlias = (/** @type {string} */ spec) =>
    isAliasSpec(spec, name) && !isLockedAsItself(spec);
  return (
    dependencyPasses(dirs, name, isAlias) ||
    (!isResolved && dirs.some((dir) => overridePasses(dir, name, isAlias)))
  );
}

/** @param {unknown} patchedDependencies */
const patchKeys = (patchedDependencies) => Object.keys(record(patchedDependencies ?? {}));

/** Whether a pnpm patch key covers a release. A key may hold a range, which is not evaluated and so
 * counts as covering every version.
 * @param {string} key @param {string} name @param {string} version */
const keyCovers = (key, name, version) =>
  key === name ||
  key === `${name}@${version}` ||
  (key.startsWith(`${name}@`) && !isExact(key.slice(name.length + 1)));

/** Whether a patch-package file, such as `parent++@scope+name+1.0.0+001+label.patch`, applies to the
 * copy of a release that a caller below `dir` loads.
 * @param {string} file @param {string} dir @param {string[]} callerDirs
 * @param {string} name @param {string} version */
function patchFileCovers(file, dir, callerDirs, name, version) {
  const parents = file.split("++");
  const subject = parents.pop() ?? "";
  const release = `${name.replace("/", "+")}+${version}`;
  if (!subject.startsWith(release)) return false;
  if (!/^(?:\+\d+(?:\+[^+]+)?)?(?:\.dev)?\.patch$/.test(subject.slice(release.length)))
    return false;
  const parent = parents.flatMap((part) => ["node_modules", part.replace("+", "/")]);
  return callerDirs.includes(path.join(dir, ...parent));
}

/** @param {string[]} dirs @returns {Lockfile["patched"]} */
function readPatches(dirs) {
  const keys = dirs.flatMap((dir) => [
    ...(readPnpmWorkspace(dir, (config) => patchKeys(config.patchedDependencies)) ?? []),
    ...(readProject(dir, ({ pnpm }) => patchKeys(record(pnpm ?? {}).patchedDependencies)) ?? []),
  ]);
  const patchFiles = dirs.flatMap((dir) => {
    const patches = path.join(dir, "patches");
    return fs.statSync(patches, { throwIfNoEntry: false })?.isDirectory()
      ? fs.readdirSync(patches).map((file) => ({ file, dir }))
      : [];
  });
  return (name, version) =>
    keys.some((key) => keyCovers(key, name, version)) ||
    patchFiles.some(({ file, dir }) => patchFileCovers(file, dir, dirs, name, version));
}

/** @param {string} consumer @param {string} name @returns {Lockfile} */
export function readLockfile(consumer, name) {
  const dirs = ancestors(consumer);
  const configuredPatch = readPatches(dirs);
  for (const dir of dirs) {
    const has = (/** @type {string} */ file) => fs.existsSync(path.join(dir, file));
    const npm = ["npm-shrinkwrap.json", "package-lock.json"].find(has);
    if (has("pnpm-lock.yaml"))
      return readPnpm(path.join(dir, "pnpm-lock.yaml"), consumer, name, configuredPatch);
    if (npm) return readNpm(path.join(dir, npm), consumer, name, configuredPatch);
    const other = ["yarn.lock", "bun.lock", "bun.lockb"].find(has);
    if (other) {
      const note = `${path.join(dir, other)} is not supported, so the locked version is unknown.`;
      return { patched: configuredPatch, notes: [note] };
    }
  }
  return { patched: configuredPatch, notes: [] };
}

/** The TypeScript version that compiles a caller, installed or else locked. Another package under the
 * name has its own versions, so it does not count.
 * @param {string} consumer */
export function typescriptVersion(consumer) {
  const { installed, shadow, copies } = findInstalled(consumer, "typescript", ".", []);
  if (shadow || (!installed && copies.length)) return undefined;
  const { name, version } =
    installed?.manifest ?? readLockfile(consumer, "typescript").locked ?? {};
  return name === "typescript" ? version : undefined;
}

/** @param {string} file @param {string} consumer @param {string} name @param {Lockfile["patched"]} configuredPatch
 * @returns {Lockfile} */
function readNpm(file, consumer, name, configuredPatch) {
  const packages = parseLockfile(file, (content) => {
    const lock = record(JSON.parse(content));
    return lock.packages == null ? undefined : record(lock.packages);
  });
  if (!packages) {
    return {
      file,
      patched: configuredPatch,
      notes: [`${file} has no packages map. Only npm 7+ lockfiles are read.`],
    };
  }
  const root = path.dirname(file);
  for (const dir of ancestors(consumer)) {
    const key = path.posix.join(path.relative(root, dir), "node_modules", name);
    const entry =
      packages[key] === undefined
        ? undefined
        : parseLockfile(file, () =>
            record(packages[key], ["name", "version", "resolved", "integrity"]),
          );
    if (entry?.link) {
      return {
        file,
        patched: configuredPatch,
        notes: [],
        locked: { name, version: "link", isPublic: false, patched: false },
      };
    }
    if (entry) {
      const real = entry.name ?? name;
      return {
        file,
        patched: configuredPatch,
        notes: [],
        locked: {
          name: real,
          version: entry.version ?? "unversioned",
          ...(entry.integrity && { integrity: entry.integrity }),
          isPublic:
            isExact(entry.version ?? "") &&
            (!entry.resolved || entry.resolved.startsWith(REGISTRY)),
          patched: configuredPatch(real, entry.version),
        },
      };
    }
    if (dir === root) break;
  }
  return { file, patched: configuredPatch, notes: [] };
}

/** @param {string} file @param {string} consumer @param {string} name @param {Lockfile["patched"]} configuredPatch
 * @returns {Lockfile} */
function readPnpm(file, consumer, name, configuredPatch) {
  // pnpm 11+ writes its own toolchain as a first YAML document. The project is always the last one.
  const lock = parseLockfile(file, (content) => record(loadAll(content).at(-1)));
  const format = parseLockfile(file, () => {
    if (typeof lock.lockfileVersion === "object")
      throw new TypeError("lockfileVersion is an object");
    return String(lock.lockfileVersion);
  });
  if (!/^[69]\./.test(format)) {
    const note = `${file} has lockfileVersion ${format}. Only 6 and 9 are read.`;
    return { file, patched: configuredPatch, notes: [note] };
  }
  const patches = parseLockfile(file, () => patchKeys(lock.patchedDependencies));
  const patched = (/** @type {string} */ pkg, /** @type {string} */ version) =>
    patches.some((key) => keyCovers(key, pkg, version)) || configuredPatch(pkg, version);

  const project = ancestors(consumer).find((dir) => projectManifests(dir).length) ?? consumer;
  const key = path.relative(path.dirname(file), project).split(path.sep).join("/") || ".";
  const importing = parseLockfile(file, () => {
    const importer = record(record(lock.importers ?? { ".": lock })[key] ?? {});
    const group = ["dependencies", "devDependencies", "optionalDependencies"]
      .map((field) => record(importer[field] ?? {}))
      .find((dependencies) => Object.hasOwn(dependencies, name));
    if (!group) return undefined;
    const { version, specifier } =
      typeof group[name] === "string"
        ? { version: group[name] }
        : record(group[name], ["specifier"]);
    if (typeof version !== "string") throw new TypeError(`${name} has no version string`);
    return { raw: version, specifier };
  });
  if (!importing) return { file, patched, notes: [] };
  const { raw, specifier } = importing;

  const [pinned = ""] = raw.split("(");
  const alias = /^\/?((?:@[^/]+\/)?[^@/:]+)@(.+)$/.exec(pinned);
  const real = alias?.[1] ?? name;
  const version = alias?.[2] ?? pinned;
  // Format 6 records each set of peers apart, and their sources may differ. Format 9 records one.
  const entry = format.startsWith("6.")
    ? lock.packages?.[`/${real}@${version}${raw.slice(pinned.length)}`]
    : (lock.packages?.[`${real}@${version}`] ?? lock.packages?.[`/${real}@${version}`]);
  const resolution =
    entry?.resolution == null
      ? undefined
      : parseLockfile(file, () => record(entry.resolution, ["integrity", "tarball"]));
  return {
    file,
    patched,
    notes: [],
    locked: {
      name: real,
      version,
      ...(specifier && { specifier }),
      ...(resolution?.integrity && { integrity: resolution.integrity }),
      isPublic:
        isExact(version) &&
        Boolean(resolution?.integrity) &&
        (!resolution?.tarball || resolution.tarball.startsWith(REGISTRY)),
      patched: raw.includes("patch_hash=") || patched(real, version),
    },
  };
}

/** Values set through the environment, which npm and pnpm skip when empty. npm lowercases a key and
 * turns `_` into `-`, while pnpm 10 reads a scoped key as written, so a value that only some of them
 * read comes with an empty one.
 * @param {string} key @param {"npm" | "pnpm"} tool whose variables to read */
const environmentConfig = (key, tool) =>
  Object.entries(process.env).flatMap(([name, value]) => {
    const [, prefix, option = ""] = /^(p?npm)_config_(.+)$/i.exec(name) ?? [];
    if (!value || prefix?.toLowerCase() !== tool) return [];
    const normalized = option.toLowerCase().replace(/(?!^)_/g, "-");
    if (normalized !== key && option.toLowerCase() !== key.toLowerCase()) return [];
    return option === key && normalized === key ? [value] : [value, ""];
  });

/** Decodes an .npmrc key or value as npm's ini parser does.
 * @param {string} raw */
function decodeNpmrc(raw) {
  const written = raw.trim();
  const [, quoteMark, inner = ""] = /^(["'])(.*)\1$/.exec(written) ?? [];
  if (!quoteMark) {
    const [uncommented = ""] = /^(?:\\.?|[^\\;#])*/.exec(written) ?? [];
    return uncommented.replace(/\\([\\;#])/g, "$1").trim();
  }
  const quoted = quoteMark === "'" ? inner : written;
  try {
    return `${JSON.parse(quoted)}`;
  } catch {
    // npm keeps text that is not valid JSON as it is written.
    return quoted;
  }
}

/** Whether a decoded .npmrc key can name `key` once variables are expanded. An unset variable or one
 * with a modifier, such as `${SCOPE:-@acme}`, can hold anything.
 * @param {string} decoded @param {string} key */
function canName(decoded, key) {
  const pattern = decoded
    .replace(/\[\]$/, "")
    .split(/\$\{([^${}]+)\}/)
    .map((part, index) => {
      const text = index % 2 ? process.env[part] : part;
      return text === undefined ? ".*" : text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
    });
  return new RegExp(`^${pattern.join("")}$`, "s").test(key);
}

/** The values an .npmrc may give `key`. npm and pnpm versions disagree on sections, variables, arrays
 * and comments in keys, so a value that only some of them read comes with an empty one.
 * @param {string} content @param {string} key @returns {string[]} */
function npmrcValues(content, key) {
  let inSection = false;
  return content.split(/[\r\n]+/).flatMap((line) => {
    inSection ||= /^\[[^\]]*\]\s*$/.test(line);
    const [, raw, written = ""] = /^([^=]+)=(.*)$/.exec(line) ?? [];
    if (raw === undefined || !canName(decodeNpmrc(raw), key)) return [];
    const value =
      key === "registry" || key.endsWith(":registry")
        ? written
            .trim()
            .replace(/^["']|["']$/g, "")
            .trim()
        : decodeNpmrc(written);
    const agreed = !inSection && raw.trim().replace(/^(["'])(.*)\1$/, "$2") === key;
    return agreed ? [value] : [value, ""];
  });
}

/** One place that sets registries, read by key: `registry`, `scope` or `@scope:registry`. An empty
 * value means that the key may not apply.
 * @typedef {(key: string) => unknown[]} RegistrySource */

/** Where a config file path may lead, by the rules npm has for paths. A relative one starts where
 * the tool runs, which can be any of `bases`.
 * @param {string} written @param {string[]} bases */
function configPaths(written, bases) {
  const expanded = written
    .trim()
    .replace(
      /\$\{([^${}?]+)(\?)?\}/g,
      (unset, name, optional) => process.env[name] ?? (optional ? "" : unset),
    );
  const inHome = expanded.startsWith("~/") ? [path.resolve(os.homedir(), expanded.slice(2))] : [];
  return [...inHome, ...bases.map((base) => path.resolve(base, expanded))];
}

/** Package managers ignore a directory where a config file could be.
 * @param {string} file */
const readUnlessDirectory = (file) =>
  fs.existsSync(file) && !fs.statSync(file).isDirectory() ? fs.readFileSync(file, "utf8") : "";

/** @param {string} file @returns {RegistrySource} */
function npmrcSource(file) {
  // An unset variable can lead to any file, and so to any registry.
  if (file.includes("${")) return () => [file];
  const content = readUnlessDirectory(file);
  return (key) => npmrcValues(content, key);
}

/** The .npmrc files that npm or any pnpm version may read. Each can choose others: npm follows
 * `userconfig` in a project file, and `globalconfig` in a project or user file.
 * @param {string[]} dirs @returns {RegistrySource[]} */
function npmrcSources(dirs) {
  const load = (/** @type {string[]} */ files) => [...new Set(files)].map(npmrcSource);
  const chosen = (/** @type {string} */ key, /** @type {RegistrySource[]} */ sources) =>
    [
      ...environmentConfig(key, "npm"),
      ...environmentConfig(key, "pnpm"),
      ...sources.flatMap((source) => source(key)),
    ]
      .filter(Boolean)
      .flatMap((file) => configPaths(`${file}`, [process.cwd(), ...dirs]));

  const project = load(dirs.map((dir) => path.join(dir, ".npmrc")));
  // Only these spellings replace the default for every tool.
  const replaced = process.env.npm_config_userconfig || process.env.NPM_CONFIG_USERCONFIG;
  const user = load([
    ...(replaced ? [] : [path.join(os.homedir(), ".npmrc")]),
    ...chosen("userconfig", project),
    ...chosen("npmrc-auth-file", []),
  ]);
  return [...project, ...user, ...load(chosen("globalconfig", [...project, ...user]))];
}

/** Keeps every value a string, as Yarn does, so that a scope such as `007` is not read as a number.
 * YAML errors quote the lines around them, and a .yarnrc.yml can hold auth tokens.
 * @param {string} content */
function loadYarnrc(content) {
  try {
    return loadAll(content, { schema: FAILSAFE_SCHEMA })[0] ?? {};
  } catch {
    throw new SyntaxError("it is not valid YAML");
  }
}

/** A .yarnrc.yml, which Yarn 2+ reads. Yarn lets any object on the way to a setting hold a merge
 * directive, which moves the setting or drops what other files set. Merging is not emulated, so a
 * directive counts as private. A blank value also drops what other files set.
 * @param {string} file @returns {RegistrySource} */
const yarnrcYmlSource = (file) => (key) =>
  readConfig(file, loadYarnrc, (config) => {
    if (key === "scope") return [];
    const scope = /^@(.*):registry$/.exec(key)?.[1];
    /** @type {unknown} */
    let setting = config;
    for (const name of [
      ...(scope === undefined ? [] : ["npmScopes", scope]),
      "npmRegistryServer",
    ]) {
      const settings = record(setting);
      if (Object.hasOwn(settings, "onConflict")) return [file];
      if (!Object.hasOwn(settings, name)) return [];
      setting = settings[name];
      if (!setting) return [""];
    }
    return [setting];
  }) ?? [];

/** A Yarn 1 or Bun config file, whose format is not parsed. One that may set any registry, or
 * name another file, counts as private for every package. An escape can spell a key that the text does
 * not show.
 * @param {string} file @returns {RegistrySource} */
function unparsedSource(file) {
  const maySetRegistry = /registry|scopes|use-yarnrc|\\[ux]/i.test(readUnlessDirectory(file));
  return () => (maySetRegistry ? [file] : []);
}

/** The registries that Yarn and Bun may use, apart from those in the npm config they share.
 * @param {string[]} dirs @returns {RegistrySource[]} */
function yarnAndBunSources(dirs) {
  const home = os.homedir();
  const xdg = process.env.XDG_CONFIG_HOME;
  const variables = (/** @type {RegExp} */ name) =>
    Object.entries(process.env).flatMap(([key, value]) => (value && name.test(key) ? [value] : []));
  const inDirs = (/** @type {string} */ file) => dirs.map((dir) => path.join(dir, file));

  const yml = [
    ...[".yarnrc.yml", ...variables(/^yarn_rc_filename$/i)].flatMap(inDirs),
    path.join(home, ".yarnrc.yml"),
  ];
  const unparsed = [
    ...inDirs(".yarnrc"),
    path.join(home, ".yarnrc"),
    path.join(home, ".yarn/config"),
    path.join(home, ".config/yarn"),
    path.join(home, ".config/yarn/config"),
    ...variables(/^YARN_CONFIG$/).flatMap((file) => configPaths(file, [process.cwd(), ...dirs])),
    ...inDirs("bunfig.toml"),
    path.join(home, ".bunfig.toml"),
    ...(xdg ? [path.join(xdg, "yarn"), path.join(xdg, ".bunfig.toml")] : []),
  ];
  const registries = variables(
    /^(?:yarn_(?:@.+:)?registry|yarn_npm_registry_server|bun_config_registry)$/i,
  );
  return [
    (key) => (key === "registry" ? registries : []),
    ...[...new Set(yml)].map(yarnrcYmlSource),
    ...[...new Set(unparsed)].map(unparsedSource),
  ];
}

/** @param {string[]} dirs @returns {RegistrySource[]} */
function registrySources(dirs) {
  return [
    (key) => environmentConfig(key, "npm"),
    // Not every pnpm version is known to read a scoped registry from its own variables.
    (key) => environmentConfig(key, "pnpm").flatMap((value) => [value, ""]),
    ...npmrcSources(dirs),
    ...yarnAndBunSources(dirs),
    ...dirs.map(
      (dir) => (/** @type {string} */ key) =>
        readPnpmWorkspace(dir, (config) => {
          if (key === "scope") return [];
          const name = key === "registry" ? "default" : key.replace(/:registry$/, "");
          const named = record(config.registries ?? {}, [name])[name];
          const values = key === "registry" ? [record(config, [key])[key], named] : [named];
          return values.filter((value) => value !== undefined);
        }) ?? [],
    ),
  ];
}

/** The keys of the registries that npm's `scope` setting can select for a package whose own scope
 * has none.
 * @param {RegistrySource[]} sources */
const fallbackKeys = (sources) =>
  sources
    .flatMap((source) => source("scope"))
    .filter(Boolean)
    .map((scope) => {
      const expanded = `${scope}`.replace(
        /\$\{([^${}?]+)\??\}/g,
        (written, variable) => process.env[variable] ?? written,
      );
      return `${expanded.replace(/^@?/, "@")}:registry`;
    });

/** Whether the consumer is inside a private package with this name, which npm refuses to publish, so
 * a public release under the name is another package. A nearer manifest does not end the search.
 * @param {string[]} dirs @param {string} name */
const isInsidePrivate = (dirs, name) =>
  dirs.some((dir) => readProject(dir, (manifest) => manifest.private && manifest.name === name));

/** Whether the consumer's configuration sends this package to the public npm registry. Which sources
 * apply depends on the tool and on the workspace, so every one must lead there by itself. The
 * package's own scope therefore hides only the other registries that are set beside it.
 * @param {string} consumer @param {string} name */
export function usesPublicRegistry(consumer, name) {
  const dirs = ancestors(consumer);
  if (isInsidePrivate(dirs, name)) return false;
  const sources = registrySources(dirs);
  const fallbacks = fallbackKeys(sources);
  // An unset variable can hold any scope.
  if (fallbacks.some((key) => key.includes("${"))) return false;
  const settings = sources.map((source) => ({
    scoped: name.startsWith("@") ? source(`${name.split("/")[0]}:registry`) : [],
    others: ["registry", ...fallbacks].flatMap(source),
  }));
  // An empty value for the scope sends it to the other registries, whichever source sets it.
  const scopeApplies = settings.every(({ scoped }) => scoped.every(Boolean));
  const isPublic = (/** @type {unknown} */ value) => `${value}`.replace(/\/*$/, "/") === REGISTRY;
  return settings
    .flatMap(({ scoped, others }) =>
      scopeApplies && scoped.length ? scoped : [...scoped, ...others],
    )
    .filter(Boolean)
    .every(isPublic);
}
