import { resolutionModeAt } from "./imports.js";

/** @import { ModuleImport } from "./imports.js" */
/** @import { Document, Pin } from "./rank.js" */
/** @typedef {{ documents: Document[], entry: string | undefined, resolve(importer: string, reference: ModuleImport): string | undefined,
 *   external?(importer: string, reference: ModuleImport): Scope | undefined }} Scope
 * One package as an entry point sees it. `external` opens a package it re-exports. */
/** @typedef {{ name: string, keyword: string, module: Module, start: number, at: number, end: number, body?: [number, number],
 *   exported: boolean }} Declaration `start` to `end` is the statement, `at` its name, `body` what its braces hold. */
/** @typedef {{ module: Module, start: number, end: number, at: number }} Hop an `export` statement, and the name in it */
/** @typedef {{ reference: ModuleImport, name: string, typeOnly: boolean }} Binding `*` names the whole module */
/** @typedef {{ local: string, reference?: ModuleImport, hop: Hop, typeOnly: boolean }} Exported */
/** @typedef {{ scope: Scope, document: Document, code: string, top: string, declarations: Map<string, Declaration[]>,
 *   imports: Map<string, Binding>, exported: Map<string, Exported>, stars: { reference: ModuleImport, hop: Hop, typeOnly: boolean }[] }} Module */
/** @typedef {{ declarations: Declaration[], namespace?: Module, hops: Hop[], typeOnly: boolean }} Resolution */
/** @typedef {{ names: Map<string, () => Resolution | undefined>, externalStars: { reference: ModuleImport, module: Module, hops: Hop[], typeOnly: boolean }[] }} Surface */

const MAX_DECLARATIONS = 4;
const MAX_OWNERS = 2;
const LINES_ABOVE = 10;
const LINES_BELOW = 9;
/** An export list on one line is quoted up to the name. Past this, the quote costs more than it tells. */
const MAX_EXPORT_LINE = 2000;

const COMMENT_OR_TEXT =
  /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"[^"\\\n]*(?:\\.[^"\\\n]*)*"|'[^'\\\n]*(?:\\.[^'\\\n]*)*'|`[^`\\]*(?:\\[\s\S][^`\\]*)*`/g;
const DECLARED =
  /(?:^|[;}])[^\S\n]*((?:(?:export|default|declare|abstract|async)\s+)*)(const\s+enum|function(?:\s*\*)?|class|interface|type|enum|const|let|var|namespace|module)\s+([\w$]+)/gm;
const EXPORTED =
  /(?:^|[;}])[^\S\n]*(export\s*(type\s*)?(?:\*\s*(?:as\s+([\w$]+)\s*)?|\{(\s*)\}\s*))(?:from\s*(["']))?/gm;
const IMPORTED =
  /(?:^|[;}])[^\S\n]*import\s*(type\s+)?(?:([\w$]+)\s*,?\s*)?(?:\*\s*as\s+([\w$]+)\s*|\{(\s*)\}\s*)?from\s*(["'])/gm;
const NEXT_STATEMENT =
  /;|\n(?=\s*(?:export|import|declare|abstract|interface|type|class|function|const|let|var|enum|namespace)\b)/g;
const VALUES = /^(?:const|let|var|function|class|enum)/;

/** Blanks text without moving anything after it. @param {string} text */
const blank = (text) => text.replace(/[^\n]/g, " ");

/** Blanks comments and quoted text. @param {string} text */
const codeOf = (text) =>
  text.replace(COMMENT_OR_TEXT, (match) =>
    match.startsWith("/") ? blank(match) : `${match[0]}${blank(match.slice(1, -1))}${match[0]}`,
  );

/** Blanks everything inside brackets, so that what is left is at the top level. @param {string} code */
function topLevel(code) {
  let depth = 0;
  let from = 0;
  let top = "";
  for (const { 0: bracket, index } of code.matchAll(/[(){}[\]]/g)) {
    const opens = "({[".includes(bracket);
    if (opens ? depth++ === 0 : depth > 0 && --depth === 0) {
      const part = code.slice(from, index);
      top += (opens ? part : blank(part)) + bracket;
      from = index + 1;
    }
  }
  const rest = code.slice(from);
  return top + (depth ? blank(rest) : rest);
}

/** Removes type arguments. @param {string} top */
function withoutTypeArguments(top) {
  let depth = 0;
  let kept = "";
  for (const token of top.replaceAll("=>", "\0\0")) {
    if (token === "<") depth++;
    else if (token === ">") depth--;
    else if (depth === 0) kept += token;
  }
  return kept.replaceAll("\0\0", "=>");
}

/** @param {string} top @param {number} from @returns {[number, number] | undefined} what the braces hold */
function bodyAfter(top, from) {
  for (let open = top.indexOf("{", from); open !== -1; open = top.indexOf("{", open + 1)) {
    const head = top.slice(from, open).replaceAll("=>", "");
    const close = top.indexOf("}", open);
    if (head.split("<").length === head.split(">").length) {
      return close === -1 ? undefined : [open + 1, close];
    }
  }
  return undefined;
}

/** @param {string} list @param {number} offset
 * @returns {{ local: string, name: string, at: number, typeOnly: boolean }[]} */
const specifiers = (list, offset) =>
  [...list.matchAll(/(?:^|,)\s*(type\s+(?!as\b|,|$))?([\w$]+)(?:\s+as\s+([\w$]+))?/g)].map(
    (match) => ({
      local: match[2] ?? "",
      name: match[3] ?? match[2] ?? "",
      at: offset + match.index + match[0].length - 1,
      typeOnly: Boolean(match[1]),
    }),
  );

/** @param {Scope} scope @param {Document} document @returns {Module} */
function parseModule(scope, document) {
  const code = codeOf(document.text);
  const top = topLevel(code);
  /** @type {Module} */
  const module = {
    scope,
    document,
    code,
    top,
    declarations: new Map(),
    imports: new Map(),
    exported: new Map(),
    stars: [],
  };
  /** @param {number} open the specifier's opening quote @returns {ModuleImport} */
  const referenceAt = (open) => {
    const close = code.indexOf(code[open] ?? "", open + 1);
    return {
      id: document.text.slice(open + 1, close),
      syntax: "import",
      ...resolutionModeAt(document.text, close + 1),
    };
  };

  for (const match of top.matchAll(DECLARED)) {
    const [all, modifiers = "", keyword = "", name = ""] = match;
    const at = match.index + all.length - name.length;
    const start = match.index + all.search(/[a-z]/);
    const braced = /^(?:class|interface|const\s+enum|enum|namespace|module)/.test(keyword);
    const body = braced ? bodyAfter(top, at) : undefined;
    NEXT_STATEMENT.lastIndex = at;
    const end = body ? body[1] : (NEXT_STATEMENT.exec(top)?.index ?? top.length);
    const exported = /\bexport\b/.test(modifiers);
    const declaration = { name, keyword, module, start, at, end, exported, ...(body && { body }) };
    module.declarations.set(name, [...(module.declarations.get(name) ?? []), declaration]);
    if (exported) {
      const publicName = /\bdefault\b/.test(modifiers) ? "default" : name;
      const hop = { module, start, end: start, at };
      module.exported.set(publicName, { local: name, hop, typeOnly: false });
    }
  }
  for (const match of top.matchAll(IMPORTED)) {
    const [all, type, initial, namespace, list] = match;
    const reference = referenceAt(match.index + all.length - 1);
    const typeOnly = Boolean(type);
    if (initial) module.imports.set(initial, { reference, name: "default", typeOnly });
    if (namespace) module.imports.set(namespace, { reference, name: "*", typeOnly });
    if (list === undefined) continue;
    const open = match.index + all.indexOf("{") + 1;
    for (const item of specifiers(code.slice(open, open + list.length), open)) {
      module.imports.set(item.name, {
        reference,
        name: item.local,
        typeOnly: typeOnly || item.typeOnly,
      });
    }
  }
  for (const match of top.matchAll(EXPORTED)) {
    const [all, statement = "", type, namespace, list, quoted] = match;
    const start = match.index + all.indexOf(statement);
    const open = match.index + all.length - 1;
    const named = quoted ? referenceAt(open) : undefined;
    const reference = named?.id ? named : undefined;
    const end = reference ? open : start + statement.trimEnd().length;
    const typeOnly = Boolean(type);
    if (list === undefined) {
      if (!reference) continue;
      const hop = { module, start, end, at: start };
      if (namespace) module.exported.set(namespace, { local: "*", reference, hop, typeOnly });
      else module.stars.push({ reference, hop, typeOnly });
      continue;
    }
    const from = match.index + all.indexOf("{") + 1;
    for (const item of specifiers(code.slice(from, from + list.length), from)) {
      if (module.exported.has(item.name)) continue;
      module.exported.set(item.name, {
        local: item.local,
        ...(reference && { reference }),
        hop: { module, start, end, at: item.at },
        typeOnly: typeOnly || item.typeOnly,
      });
    }
  }
  return module;
}

/** Follows names through declaration files the way TypeScript does, one package at a time. */
class Exports {
  /** @type {Map<Scope, Map<string, Document>>} */
  #documents = new Map();
  /** @type {Map<Document, Module>} */
  #modules = new Map();
  /** @type {Map<Module, Surface>} */
  #surfaces = new Map();

  /** @param {Scope} scope @param {string | undefined} file @returns {Module | undefined} */
  module(scope, file) {
    const documents =
      this.#documents.get(scope) ??
      new Map(scope.documents.filter((d) => d.kind === "types").map((d) => [d.path, d]));
    this.#documents.set(scope, documents);
    const document = file === undefined ? undefined : documents.get(file);
    if (!document) return undefined;
    const module = this.#modules.get(document) ?? parseModule(scope, document);
    this.#modules.set(document, module);
    return module;
  }

  /** @param {Module} importer @param {ModuleImport} reference @returns {Module | undefined} */
  #target(importer, reference) {
    const { scope, document } = importer;
    const file = scope.resolve(document.path, reference);
    return file === undefined ? this.#external(importer, reference) : this.module(scope, file);
  }

  /** @param {Module} importer @param {ModuleImport} reference @returns {Module | undefined} */
  #external({ scope, document }, reference) {
    const external = scope.external?.(document.path, reference);
    return external && this.module(external, external.entry);
  }

  /** What an entry point exports. Star exports of other packages stay unopened until a name needs them.
   * @param {Module} module @returns {Surface} */
  surface(module) {
    const known = this.#surfaces.get(module);
    if (known) return known;
    /** @type {Surface} */
    const surface = { names: new Map(), externalStars: [] };
    this.#surfaces.set(module, surface);
    for (const [name, item] of module.exported) {
      surface.names.set(name, () => {
        const { reference, local, hop, typeOnly } = item;
        const origin = reference
          ? this.#imported(module, { reference, name: local, typeOnly })
          : this.origin(module, local);
        const own = origin?.declarations.some(({ start }) => start === hop.start);
        return (
          origin && {
            ...origin,
            hops: own ? origin.hops : [hop, ...origin.hops],
            typeOnly: typeOnly || origin.typeOnly,
          }
        );
      });
    }
    for (const { reference, hop, typeOnly } of module.stars) {
      const { scope, document } = module;
      const file = scope.resolve(document.path, reference);
      const target = this.module(scope, file);
      if (!target) {
        if (file === undefined)
          surface.externalStars.push({ reference, module, hops: [hop], typeOnly });
        continue;
      }
      const inner = this.surface(target);
      for (const [name, resolve] of inner.names) {
        if (name === "default" || surface.names.has(name)) continue;
        surface.names.set(name, () => behind(resolve(), [hop], typeOnly));
      }
      for (const star of inner.externalStars) {
        surface.externalStars.push({
          ...star,
          hops: [hop, ...star.hops],
          typeOnly: typeOnly || star.typeOnly,
        });
      }
    }
    return surface;
  }

  #resolving = new Set();

  /** @param {Module} module @param {string} name @returns {Resolution | undefined} */
  find(module, name) {
    const { names, externalStars } = this.surface(module);
    const key = `${module.document.subject.name}\0${module.document.path}\0${name}`;
    if (this.#resolving.has(key)) return undefined;
    this.#resolving.add(key);
    try {
      const own = names.get(name);
      if (own) return own();
      if (name === "default") return undefined;
      for (const { reference, module: importer, hops, typeOnly } of externalStars) {
        const entry = this.#external(importer, reference);
        const found = entry && behind(this.find(entry, name), hops, typeOnly);
        if (found) return found;
      }
      return undefined;
    } finally {
      this.#resolving.delete(key);
    }
  }

  /** Every resolved export, with other packages' star exports last.
   * @param {Module} module @returns {Resolution[]} */
  all(module) {
    const { names, externalStars } = this.surface(module);
    const own = [...names.keys()].flatMap((name) => this.find(module, name) ?? []);
    const others = externalStars.flatMap(({ reference, module: importer, hops, typeOnly }) => {
      const entry = this.#external(importer, reference);
      return entry ? this.all(entry).map((found) => behind(found, hops, typeOnly)) : [];
    });
    return [...own, ...others.filter((found) => found !== undefined)];
  }

  /** @param {Module} module @param {Binding} binding @returns {Resolution | undefined} */
  #imported(module, { reference, name, typeOnly }) {
    const target = this.#target(module, reference);
    if (!target) return undefined;
    if (name === "*") return { declarations: [], namespace: target, hops: [], typeOnly };
    return behind(this.find(target, name), [], typeOnly);
  }

  /** What a name means inside a module. @param {Module} module @param {string} name
   * @returns {Resolution | undefined} */
  origin(module, name) {
    const [first = "", ...rest] = name.split(".");
    const declarations = module.declarations.get(first);
    const binding = module.imports.get(first);
    /** @type {Resolution | undefined} */
    const found = declarations
      ? { declarations, hops: [], typeOnly: false }
      : binding && this.#imported(module, binding);
    if (rest.length === 0) return found;
    return found?.namespace && this.find(found.namespace, rest.join("."));
  }

  /** Whether a class or interface is, or inherits from, `owner`.
   * @param {Declaration} declaration @param {Declaration} owner @param {Set<Declaration>} [seen] @returns {boolean} */
  inherits(declaration, owner, seen = new Set()) {
    if (declaration === owner) return true;
    if (seen.has(declaration) || !declaration.body) return false;
    seen.add(declaration);
    const { module, at, body } = declaration;
    const head = withoutTypeArguments(module.top.slice(at, body[0] - 1));
    const parents = head.split(/\b(?:extends|implements)\b/).slice(1);
    return parents
      .flatMap((list) => list.match(/[\w$.]+/g) ?? [])
      .flatMap((parent) => this.origin(module, parent)?.declarations ?? [])
      .some((parent) => this.inherits(parent, owner, seen));
  }
}

/** @param {Resolution | undefined} found @param {Hop[]} hops @param {boolean} typeOnly */
const behind = (found, hops, typeOnly) =>
  found && { ...found, hops: [...hops, ...found.hops], typeOnly: typeOnly || found.typeOnly };

/** @param {Declaration} owner @param {string} name
 * @returns {{ at: number, end: number, modifiers: string }[]} public members called `name` */
function membersOf({ module, body }, name) {
  if (!body) return [];
  const inner = topLevel(module.code.slice(...body));
  const pattern = new RegExp(
    `(?:^|[;{},\\n])[^\\S\\n]*((?:(?:public|static|readonly|abstract|declare|override|async|get|set|protected|private)\\s+)*)(${name.replaceAll("$", "\\$")})\\s*[?!]?\\s*[(:<=;]`,
    "g",
  );
  return [...inner.matchAll(pattern)].flatMap((match) => {
    const [all, modifiers = ""] = match;
    if (/private|protected/.test(modifiers)) return [];
    const at = match.index + all.indexOf(name, all.indexOf(modifiers) + modifiers.length);
    const stop = inner.indexOf(";", at);
    return [{ at: body[0] + at, end: body[0] + (stop === -1 ? at : stop), modifiers }];
  });
}

/** The type a function returns and how many arguments it needs. @param {Declaration} declaration */
function signatureOf({ module, keyword, at, name, end }) {
  if (!/^(?:const|let|var|function)/.test(keyword)) return undefined;
  const top = module.top.slice(at + name.length, end);
  const open = top.indexOf("(");
  const before = withoutTypeArguments(top.slice(0, open)).trim();
  const close = top.indexOf(")", open);
  if (open === -1 || (before !== "" && before !== ":")) return undefined;
  const returned = /^\)\s*(?::|=>)\s*([\w$.]+)\s*$/.exec(withoutTypeArguments(top.slice(close)));
  if (!returned?.[1]) return undefined;
  const base = at + name.length;
  const parameters = withoutTypeArguments(
    topLevel(module.code.slice(base + open + 1, base + close)),
  );
  const required = parameters
    .split(",")
    .filter((p) => p.trim() && !/^\s*(?:\.\.\.|[\w$]+\s*\?)/.test(p));
  return { returns: returned[1], required: required.length };
}

/** @param {string} text @param {number} at */
const lineOf = (text, at) => text.slice(0, at).split("\n").length - 1;

/** Quotes a statement from its doc comment to its end. @param {Module} module @param {number} at
 * @param {number} end @param {string} [term] @returns {Pin} */
function quoted({ document }, at, end, term) {
  const lines = document.text.split("\n");
  const hit = lineOf(document.text, at);
  let start = hit;
  while (
    start > 0 &&
    hit - start < LINES_ABOVE &&
    /^\s*(?:\/\*\*|\*|\/\/)/.test(lines[start - 1] ?? "")
  )
    start--;
  return {
    document,
    hit,
    start,
    end: Math.min(lineOf(document.text, end), hit + LINES_BELOW),
    ...(term && { term }),
  };
}

/** @param {Declaration} declaration @returns {Pin} its first line */
const header = ({ module, at }) => {
  const hit = lineOf(module.document.text, at);
  return { document: module.document, hit, start: hit, end: hit };
};

/** @param {Hop} hop @returns {Pin[]} */
function exportLine({ module: { document }, start, end, at }) {
  const { text } = document;
  const hit = lineOf(text, at);
  const column = at - (text.lastIndexOf("\n", at - 1) + 1) + 1;
  if (column > MAX_EXPORT_LINE) return [];
  const first = lineOf(text, start);
  const last = lineOf(text, end);
  const whole = last - first <= LINES_BELOW;
  return [{ document, hit, start: whole ? first : hit, end: whole ? last : hit, width: column }];
}

/** @param {Declaration} declaration */
const isAbstract = ({ module, start, at }) => /\babstract\b/.test(module.top.slice(start, at));

/** @param {Exports} exports @param {Resolution[]} surface @param {Declaration} owner
 * @returns {Pin[]} what a caller needs to hold an instance of `owner` */
function construction(exports, surface, owner) {
  const constructible = (/** @type {Declaration} */ declaration) => {
    const { module, keyword } = declaration;
    if (keyword !== "class" || isAbstract(declaration)) return undefined;
    const inner = declaration.body && topLevel(module.code.slice(...declaration.body));
    const found = /(?:^|[;{}\n])[^\S\n]*(?:(private|protected)\s+)?constructor\s*\(/.exec(
      inner ?? "",
    );
    if (found?.[1]) return undefined;
    const [member] = membersOf(declaration, "constructor");
    return [header(declaration), ...(member ? [quoted(module, member.at, member.end)] : [])];
  };
  const direct = surface.some((found) => !found.typeOnly && found.declarations.includes(owner));
  const own = direct && constructible(owner);
  if (own) return own;

  const builders = surface
    .filter(({ typeOnly }) => !typeOnly)
    .flatMap(({ declarations, hops }) => declarations.map((builder) => ({ builder, hops })))
    .flatMap(({ builder, hops }) => {
      const signature = signatureOf(builder);
      const returned = signature && exports.origin(builder.module, signature.returns);
      const type = returned?.declarations.find((made) => exports.inherits(made, owner));
      return type ? [{ builder, hops, type, required: signature?.required ?? 0 }] : [];
    });
  const nearness = (/** @type {Declaration} */ { module }) => (module === owner.module ? 0 : 1);
  // A builder that returns an abstract class does not show how to make a concrete one.
  const [best] = builders.sort(
    (a, b) =>
      Number(isAbstract(a.type)) - Number(isAbstract(b.type)) ||
      a.required - b.required ||
      nearness(a.builder) - nearness(b.builder) ||
      a.builder.module.document.path.localeCompare(b.builder.module.document.path) ||
      a.builder.at - b.builder.at,
  );
  if (best) {
    const { builder, hops, type } = best;
    return [
      quoted(builder.module, builder.at, builder.end),
      ...hops.flatMap(exportLine).reverse(),
      header(owner),
      ...(type === owner ? [] : [header(type)]),
    ];
  }
  for (const { declarations, hops, typeOnly } of surface) {
    const made = declarations.find((d) => d !== owner && !typeOnly && exports.inherits(d, owner));
    const pins = made && constructible(made);
    if (pins) return [...pins, ...hops.flatMap(exportLine).reverse(), header(owner)];
  }
  return [header(owner)];
}

/** Finds where the entry points define each word of a query, and the lines that make it usable from
 * outside. Exact definitions come first, in query order.
 * @param {Scope[]} scopes @param {{ word: string, identifier: boolean }[]} terms @returns {Pin[]} */
export function definitions(scopes, terms) {
  const exports = new Exports();
  const entries = scopes.flatMap((scope) => exports.module(scope, scope.entry) ?? []);
  /** @type {Pin[]} */
  const defining = [];
  /** @type {Pin[]} */
  const context = [];
  for (const { word, identifier } of terms) {
    if (!/^[\w$]+$/.test(word)) continue;
    const found = entries.map((entry) => exports.find(entry, word)).find(Boolean);
    if (found) {
      const { declarations, hops } = found;
      const exact = declarations.filter(({ keyword }) => !/^(?:namespace|module)/.test(keyword));
      const shown = exact.length ? exact : declarations;
      const ordered = [...shown].sort(
        (a, b) => Number(VALUES.test(b.keyword)) - Number(VALUES.test(a.keyword)),
      );
      for (const { module, at, end } of ordered.slice(0, MAX_DECLARATIONS))
        defining.push(quoted(module, at, end, word));
      context.push(...hops.flatMap(exportLine));
      continue;
    }
    // In prose, an ordinary word that happens to be some type's member is usually a coincidence.
    if (!identifier && terms.length > 1) continue;
    for (const entry of entries) {
      const surface = exports.all(entry);
      const owners = new Map(
        surface.flatMap(({ declarations, hops }) =>
          declarations
            .filter(({ keyword }) => keyword === "class" || keyword === "interface")
            .map((owner) => /** @type {const} */ ([owner, hops])),
        ),
      );
      const matches = [...owners]
        .map(([owner, hops]) => ({ owner, hops, members: membersOf(owner, word) }))
        .filter(({ members }) => members.length);
      for (const { owner, members } of matches.slice(0, MAX_OWNERS)) {
        for (const { at, end } of members.slice(0, MAX_DECLARATIONS))
          defining.push(quoted(owner.module, at, end, word));
      }
      const [first] = matches;
      if (!first) continue;
      context.push(
        ...construction(exports, surface, first.owner),
        ...first.hops.flatMap(exportLine),
      );
      break;
    }
  }
  return [...defining, ...context];
}
