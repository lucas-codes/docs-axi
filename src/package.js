import { isBuiltin } from "node:module";
import path from "node:path";
import {
  declaresOutsideRegistry,
  findInstalled,
  installedIn,
  isUnresolvedAlias,
  moduleDirectories,
  readLockfile,
  typescriptVersion,
  usesPublicRegistry,
} from "./consumer.js";
import {
  buildCorpus,
  declarationResolver,
  declarationSearch,
  diskFiles,
  exportedSubpaths,
  isLooseDeclaration,
  memoryFiles,
  referenceConditions,
} from "./corpus.js";
import { missing, quote } from "./outcome.js";
import { rank, termsOf } from "./rank.js";
import { readRelease } from "./registry.js";
import { DEFAULT_CONDITIONS, splitSpecifier } from "./request.js";
import { definitions } from "./retrieval.js";

/** @import { Installed, Lockfile, Resolution } from "./consumer.js" */
/** @import { Corpus, Manifest } from "./corpus.js" */
/** @import { Document } from "./rank.js" */
/** @import { Scope } from "./retrieval.js" */
/** @import { Evidence, Freshness, LookupOptions, PackageIdentity, PackageRequest, Provenance } from "./types.d.ts" */
/** @typedef {{ identity: PackageIdentity, freshness: Freshness, documents: Document[], reexports: string[], notes: string[], root?: string, scopes?: Scope[], splits?: Split[] }} Found */
/** @typedef {{ declaring: Installed, loaded: Installed, documents: Document[] }} Split a name that TypeScript and
 * Node load from different copies, and what `declaring` adds to the evidence */
/** @typedef {PackageRequest & { consumer: string, tokens: number, conditions: string[], name: string, subpath: string,
 *   typescript: string | undefined }} Ask `typescript` as in `PackageFiles` */

/** @param {Corpus} corpus @param {{ name: string, version: string }} subject
 * @param {(file: string) => Provenance} source @returns {Document[]} */
const documentsOf = (corpus, subject, source) =>
  corpus.files.map(({ path: file, kind, scope, text, omitted }) => ({
    path: file,
    kind,
    scope,
    text,
    ...(omitted && { omitted }),
    subject,
    source: source(file),
  }));

/** @param {Ask} ask @param {Manifest} manifest @param {string} version */
function unexported({ name, subpath, conditions, query }, manifest, version) {
  const available = exportedSubpaths(manifest).map((key) => name + key.slice(1));
  const shown = available.slice(0, 20);
  return missing(
    "subpath_not_exported",
    `${name}@${version} does not expose "${subpath}" under conditions ${conditions.join(", ")}.`,
    {
      tried: [`package.json exports of ${name}@${version}`],
      next: [
        ...(shown.length
          ? [`Exposed${available.length > shown.length ? " (first 20)" : ""}: ${shown.join(", ")}`]
          : []),
        `Try another loader: docs-axi ${quote(name + subpath.slice(1))} --conditions require,node,module-sync --query ${quote(query)}`,
      ],
    },
  );
}

/** A module id that can name an npm package, unlike `./a.js`, `#a`, `bun:test` or a URL. */
const PACKAGE_ID = /^(?:@[\w~-][\w.~-]*\/)?[\w~-][\w.~-]*(?:\/[\w~-][\w.~-]*)*$/;

/** The installed copy whose declarations TypeScript loads for a name, which need not be the copy Node
 * loads. Each node_modules directory is tried in turn, the package before its @types.
 * @param {string} from the importing directory @param {string} name as imported, which an npm alias makes
 * differ from the manifest's @param {string} subpath @param {string[]} conditions @param {boolean} isReference
 * @param {string | undefined} typescript
 * @returns {Installed | undefined} undefined when nothing declares it, or when that cannot be told */
function declaringCopy(from, name, subpath, conditions, isReference, typescript) {
  for (const modules of moduleDirectories(from)) {
    for (const installName of [name, typesPackage(name)]) {
      const copy = installedIn(modules, installName);
      if (!copy) {
        if (isLooseDeclaration(path.join(modules, installName, subpath))) return undefined;
        continue;
      }
      const files = diskFiles(copy.root, copy.manifest, typescript);
      const search = declarationSearch(files, subpath, conditions, isReference);
      if (search !== "further") return search === "declared" ? copy : undefined;
    }
  }
  return undefined;
}

/** @param {Installed} installed */
const subjectOf = ({ root, manifest, version }) => ({
  name: manifest.name ?? root.split("/node_modules/").at(-1) ?? root,
  version,
});

/** @param {{ name: string, version: string }} subject */
const releaseId = ({ name, version }) => `${name}@${version}`;

/** @param {string} name */
const typesPackage = (name) => `@types/${name.replace(/^@/, "").replace("/", "__")}`;

/** The copy that declares what a caller asks for. The caller's resolver is unknown, so a subpath that
 * only some resolvers complete with an extension counts when the strict ones find no other copy.
 * @param {Ask} ask @param {Installed} installed */
function requestedDeclarations({ consumer, name, subpath, conditions, typescript }, installed) {
  // TypeScript refuses an import of an @types package, so only the requested copy can answer.
  if (name.startsWith("@types/")) return installed;
  const copy = declaringCopy(consumer, name, subpath, conditions, false, typescript);
  const strict = declaringCopy(consumer, name, subpath, conditions, true, typescript);
  return strict && strict.root !== copy?.root ? undefined : copy;
}

/** An installed package's entry point, and the installed packages it re-exports one step away.
 * @param {Installed} installed @param {Corpus} corpus @param {Document[]} documents @param {string[]} conditions
 * @param {string | undefined} typescript
 * @param {Split[]} splits collects the re-exported names that Node and TypeScript load from different copies
 * @returns {Scope} */
function installedScope({ root, manifest }, corpus, documents, conditions, typescript, splits) {
  const own = diskFiles(root, manifest, typescript);
  /** One installed copy can be opened once for each loader that names it. @type {Map<string, Scope | undefined>} */
  const opened = new Map();
  const open = (
    /** @type {Installed} */ dependency,
    /** @type {string} */ subpath,
    /** @type {string[]} */ active,
    /** @type {boolean} */ isLoaded,
  ) => {
    const files = diskFiles(dependency.root, dependency.manifest, typescript);
    const options = {
      isReference: true,
      ...(!isLoaded && { only: /** @type {const} */ ("types") }),
    };
    const reached = buildCorpus(files, subpath, active, options);
    if (!reached) return undefined;
    const subject = subjectOf(dependency);
    return {
      entry: reached.entry.types,
      documents: documentsOf(reached, subject, (file) => ({
        type: "file",
        file: path.join(dependency.root, file),
      })),
      resolve: declarationResolver(files, active),
    };
  };
  return {
    entry: corpus.entry.types,
    documents,
    resolve: declarationResolver(own, conditions),
    external: (importer, reference) => {
      if (!PACKAGE_ID.test(reference.id) || isBuiltin(reference.id)) return undefined;
      const { name, subpath } = splitSpecifier(reference.id);
      const from = path.dirname(path.join(root, importer));
      const active = referenceConditions(own, importer, reference, conditions);
      const { installed: loaded, shadow } = findInstalled(from, name, subpath, active);
      if (shadow) return undefined;
      const declaring = declaringCopy(from, name, subpath, active, true, typescript);
      if (!declaring) return undefined;
      const isLoaded = loaded?.root === declaring.root;
      const key = JSON.stringify([declaring.root, subpath, active, isLoaded]);
      if (!opened.has(key)) opened.set(key, open(declaring, subpath, active, isLoaded));
      const scope = opened.get(key);
      if (scope && loaded && !isLoaded) {
        splits.push({ declaring, loaded, documents: scope.documents });
      }
      return scope;
    },
  };
}

/** @param {Ask} ask @param {Installed} installed @param {Installed[]} copies as in `Resolution`
 * @param {Lockfile} lockfile @returns {Found} */
function readInstalled(ask, installed, copies, lockfile) {
  const { consumer, conditions, subpath, typescript } = ask;
  const { root, manifest, version } = installed;
  const name = manifest.name ?? ask.name;
  const files = diskFiles(root, manifest, typescript);
  const declaring = requestedDeclarations(ask, installed);
  const isSplit = declaring?.root !== root;
  const corpus = buildCorpus(files, subpath, conditions, isSplit ? { only: "runtime" } : {});
  if (!corpus) throw unexported(ask, manifest, version);
  const isDisplaced =
    isSplit && declarationSearch(files, subpath, conditions, false) === "declared";
  const fromDisk = (/** @type {string} */ dir) => (/** @type {string} */ file) =>
    /** @type {const} */ ({ type: "file", file: path.join(dir, file) });
  const documents = documentsOf(corpus, { name, version }, fromDisk(root));
  /** @type {Split[]} */
  const splits = [];
  const scopes = [
    installedScope(installed, corpus, [...documents], conditions, typescript, splits),
  ];
  const notes = [...corpus.notes, ...lockfile.notes];

  const patched = root.includes("patch_hash=") || lockfile.patched(name, version);
  if (patched) notes.push("This install is patched, so it differs from the published release.");
  // The lockfile is read for the nearest copy, so it says nothing about one further out.
  const isNearest = copies[0]?.root === root;
  const lockedVersion =
    isNearest && lockfile.locked?.isPublic ? lockfile.locked.version : undefined;
  if (lockedVersion && lockedVersion !== version) {
    notes.push(
      `Installed is ${version}, but ${lockfile.file} locks ${lockedVersion}. A clean install changes this answer.`,
    );
  }

  const types =
    declaring &&
    isSplit &&
    buildCorpus(diskFiles(declaring.root, declaring.manifest, typescript), subpath, conditions, {
      only: "types",
    });
  if (types) {
    const subject = subjectOf(declaring);
    const declared = documentsOf(types, subject, fromDisk(declaring.root));
    documents.push(...declared);
    scopes.push(installedScope(declaring, types, declared, conditions, typescript, splits));
    notes.push(
      `Declarations come from ${releaseId(subject)} at ${declaring.root}, which is versioned separately. Node loads ${name}@${version}, ${isDisplaced ? "whose own declarations TypeScript does not reach" : "which ships none for this entry"}.`,
    );
  } else if (isDisplaced) {
    notes.push(
      `${name}@${version} ships declarations for this entry, but they are left out because TypeScript may load another copy's.`,
    );
  } else if (isSplit && !corpus.isUnsettled && !name.startsWith("@types/")) {
    notes.push(
      `${name} ships no declarations for this entry, and none could be read from ${typesPackage(ask.name)} or another installed copy.`,
    );
  }
  return {
    identity: {
      kind: "package",
      specifier: ask.specifier,
      name,
      version,
      subpath,
      conditions,
      target: "installed",
      consumer,
      versionSource: path.join(root, "package.json"),
      installedVersion: version,
      ...(lockedVersion && { lockedVersion }),
      patched,
      entry: corpus.entry,
    },
    freshness: { observedAt: new Date().toISOString(), immutable: false, cache: "bypass" },
    documents,
    reexports: corpus.reexports,
    notes,
    root,
    scopes,
    splits,
  };
}

/** Every copy the search met can make the package private or patched, even one Node passes over.
 * @param {Ask} ask @param {Resolution} resolution @param {Lockfile} lockfile
 * @param {LookupOptions} options @returns {Promise<Found>} */
async function readPublished(ask, { installed, copies }, lockfile, options) {
  const { specifier, consumer, conditions, subpath, typescript } = ask;
  const { locked } = lockfile;
  const name = (installed ?? copies[0])?.manifest.name ?? locked?.name ?? ask.name;
  const version = ask.version ?? locked?.version;
  const patched =
    copies.some(({ root }) => root.includes("patch_hash=")) ||
    locked?.patched ||
    [...copies.map((copy) => copy.version), version].some(
      (known) => known && lockfile.patched(name, known),
    );
  const privately =
    copies.some(({ linked, manifest }) => linked || manifest.private) ||
    (locked && !locked.isPublic) ||
    [...new Set([ask.name, name])].some((known) => declaresOutsideRegistry(consumer, known)) ||
    !usesPublicRegistry(consumer, name);
  const isUnresolved =
    !privately &&
    name === ask.name &&
    isUnresolvedAlias(consumer, name, copies.length > 0 || locked !== undefined);
  if (!version || privately || isUnresolved) {
    throw missing(
      "not_public",
      isUnresolved
        ? `${name} is an npm alias here, and no installed copy or lockfile confirms which package it names, so nothing was requested.`
        : `${name} does not come from the public npm registry here, so it was not requested.`,
      {
        tried: lockfile.file ? [lockfile.file] : [],
        next: [
          `Install it, then read the local copy: docs-axi ${quote(specifier)} --from ${quote(consumer)} --query ${quote(ask.query)}`,
        ],
      },
    );
  }
  if (patched) {
    const local = `docs-axi ${quote(specifier)} --from ${quote(consumer)} --query ${quote(ask.query)}`;
    throw missing(
      copies.length ? "not_public" : "patched_not_installed",
      `${name} is patched here, so its public release was not requested.`,
      {
        tried: lockfile.file ? [lockfile.file] : [],
        next: [
          `${copies.length ? "Read" : "Install dependencies, then read"} the patched copy: ${local}`,
        ],
      },
    );
  }

  const integrity =
    locked?.name === name && locked.version === version ? locked.integrity : undefined;
  const result = await readRelease(
    { name, version, subpath, conditions, typescript },
    integrity,
    options,
  );
  if (result.status === "unexported") throw unexported({ ...ask, name }, result.manifest, version);
  if (result.status === "unpublished") {
    throw missing(
      "version_not_published",
      `${name}@${version} is not on the public npm registry.`,
      {
        tried: [result.url],
        next: [`List real versions: npm view ${name} versions --json`],
      },
    );
  }
  const { release, cache, notes } = result;
  if (!release.corpus.entry.types && !release.corpus.isUnsettled) {
    notes.push(
      `${name}@${version} ships no declarations for this entry. Look up its @types package separately.`,
    );
  }
  return {
    identity: {
      kind: "package",
      specifier,
      name,
      version,
      subpath,
      conditions,
      target: ask.version ? "explicit" : "locked",
      consumer,
      versionSource: ask.version ? "request" : (lockfile.file ?? "request"),
      ...(installed && { installedVersion: installed.version }),
      ...(locked && { lockedVersion: locked.version }),
      patched: false,
      entry: release.corpus.entry,
    },
    freshness: { observedAt: release.fetchedAt, immutable: true, cache },
    documents: documentsOf(release.corpus, { name, version }, () => ({
      type: "registry",
      url: release.url,
      integrity: release.integrity,
    })),
    reexports: release.corpus.reexports,
    notes: [...notes, ...release.corpus.notes, ...lockfile.notes],
  };
}

/** @param {PackageRequest & { consumer: string, tokens: number }} request @param {LookupOptions} options
 * @returns {Promise<Evidence>} */
export async function lookupPackage(request, options) {
  const { specifier, query, consumer, tokens, version } = request;
  if (isBuiltin(specifier)) {
    throw missing("builtin_module", `${specifier} is built into Node.js, not an npm package.`, {
      next: [
        `docs-axi @types/node --query ${quote(query)}`,
        "Read https://nodejs.org/api/ for the running version.",
      ],
    });
  }
  const { name, subpath } = splitSpecifier(specifier);
  const ask = {
    ...request,
    name,
    subpath,
    conditions: [...(request.conditions ?? DEFAULT_CONDITIONS)],
    typescript: typescriptVersion(consumer),
  };
  const resolution = findInstalled(consumer, name, subpath, ask.conditions);
  const { installed, shadow, isSelf, copies } = resolution;
  if (shadow && isSelf) {
    const manifest = path.join(shadow, "package.json");
    throw missing(
      version ? "not_public" : "package_not_found",
      `${name} is the caller's own name in ${manifest}, so Node resolves ${specifier} through that file's exports and never searches node_modules. docs-axi does not read a package from its own source.`,
      {
        tried: [manifest],
        next: [
          `Read the file that exports in ${manifest} selects for "${subpath}".`,
          "For a copy that another package installs, pass --from that package.",
        ],
      },
    );
  }
  if (shadow) {
    throw missing(
      version ? "not_public" : "package_not_found",
      `Node stops at ${shadow} for ${specifier}, and no package.json there says which package or version it is.`,
      {
        tried: [shadow],
        next: [
          `Read ${shadow} directly, or reinstall dependencies if it should not be there.`,
          "If the caller uses another loader, pass it with --conditions.",
        ],
      },
    );
  }
  if (!version && !installed && copies.length) {
    const command = `docs-axi ${quote(specifier)} --from ${quote(consumer)} --query ${quote(query)}`;
    throw missing(
      "package_not_found",
      `import and require() stop at different copies of ${name}, and conditions ${ask.conditions.join(", ")} do not say which one loads it.`,
      {
        tried: copies.map(({ root }) => root),
        next: ["import", "require"].map(
          (loader) => `For ${loader}: ${command} --conditions ${loader},node,module-sync`,
        ),
      },
    );
  }
  const lockfile = readLockfile(consumer, name);
  if (!version && !installed && !lockfile.locked) {
    throw missing(
      "package_not_found",
      `${name} is neither installed for nor locked by ${consumer}.`,
      {
        tried: [
          path.join(consumer, "node_modules", name),
          ...(lockfile.file ? [lockfile.file] : []),
        ],
        next: [
          "Pass --from the file or workspace package that imports it.",
          `For a dependency you plan to add: docs-axi ${quote(specifier)} --version <exact> --query ${quote(query)}`,
          ...lockfile.notes,
        ],
      },
    );
  }

  const found =
    installed && !version
      ? readInstalled(ask, installed, copies, lockfile)
      : await readPublished(ask, resolution, lockfile, options);
  const { identity, freshness, documents, reexports, notes, root } = found;
  const published = () => ({
    entry: identity.entry.types,
    documents,
    resolve: declarationResolver(
      memoryFiles(new Map(documents.map((d) => [d.path, d.text])), {}, ask.typescript),
      ask.conditions,
    ),
  });
  const pins = definitions(found.scopes ?? [published()], termsOf(query));
  const { snippets, unmatched } = rank(documents, query, tokens, pins);
  const own = new Set(documents.map(({ subject }) => subject.name));
  const origins = snippets.filter(({ subject }) => !own.has(subject.name));
  for (const origin of new Set(
    origins.map(({ subject }) => `${subject.name}@${subject.version}`),
  )) {
    notes.push(
      `${specifier} re-exports declarations from ${origin}, which is versioned separately.`,
    );
  }
  const quoted = new Set(snippets.map(({ source }) => source));
  const splits = (found.splits ?? []).filter(({ documents }) =>
    documents.some(({ source }) => quoted.has(source)),
  );
  for (const note of new Set(
    splits.map(
      ({ declaring, loaded }) =>
        `TypeScript reads ${releaseId(subjectOf(declaring))} at ${declaring.root}, where Node loads ${releaseId(subjectOf(loaded))}.`,
    ),
  )) {
    notes.push(note);
  }
  const [first, ...rest] = snippets;
  if (!first) {
    throw missing(
      "no_match",
      `${specifier} at ${identity.version} does not mention: ${unmatched.join(", ") || query}.`,
      {
        identity,
        tried: documents
          .slice(0, 20)
          .map((document) => `${document.subject.name}/${document.path}`),
        next: [
          ...reexports
            .slice(0, 5)
            .map(
              (id) =>
                `Re-exported from elsewhere: docs-axi ${quote(id)} --from ${quote(root ?? consumer)} --query ${quote(query)}`,
            ),
          "Use the exact exported name, or fewer words.",
          ...notes,
        ],
      },
    );
  }
  return {
    schemaVersion: 1,
    status: "evidence",
    identity,
    freshness,
    snippets: [first, ...rest],
    unmatched,
    notes,
  };
}
