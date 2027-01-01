/** @typedef {"import" | "require"} Loader */
/** `resolutionMode` is the loader a TypeScript `resolution-mode` attribute asks for, and `import type` is a
 * type such as `import("x").T`, which never runs.
 * @typedef {{ id: string, syntax: Loader | "import()" | "import type", resolutionMode?: Loader }} ModuleImport */
/** @typedef {{ imports: ModuleImport[], reexports: string[], references: string[] }} ModuleReferences
 * `imports` holds every module specifier, and `reexports` the ones an `export ... from` names. */

const TOKEN = /\s+|\/\/.*|\+\+|--|[\w$\u0080-\uffff]+|[\s\S]/gy;
const REFERENCE = /^\/\/\/\s*<reference\s+path=(["'])([^"']+)\1/;
/** Follows a specifier, as in `from "x" with { … }` or `import("x", { with: { … } })`. */
const RESOLUTION_MODE =
  /\s*(?:,\s*\{\s*)?(?:with|assert)\s*:?\s*\{\s*(["'])resolution-mode\1\s*:\s*(["'])(import|require)\2/y;
/** Follows the specifier in `import("x").T`. A promise method or any other call belongs to a runtime `import()`. */
const TYPE_MEMBER =
  /\s*\)\s*\.\s*(?!(?:then|catch|finally)\b)[\w$\u0080-\uffff]+(?![\w$\u0080-\uffff]|[ \t]*\()/y;
/** After these words a slash starts a regular expression, unless the word is a property name such as
 * `node.else`. After any other word it divides. */
const BEFORE_EXPRESSION = new Set(
  "await case delete do else in instanceof new of return throw typeof void yield".split(" "),
);
const BEFORE_CONDITION = new Set(["if", "while", "for", "with"]);

/** @param {string} source @param {number} start the opening quote @returns {number} the closing one, or -1 */
function closingQuote(source, start) {
  for (let at = start + 1; at < source.length && source[at] !== "\n"; at++) {
    if (source[at] === source[start]) return at;
    if (source[at] === "\\") at++;
  }
  return -1;
}

/** @param {string} source @param {number} start the opening slash @returns {number} the closing one, or -1 */
function closingSlash(source, start) {
  let inClass = false;
  for (let at = start + 1; at < source.length && source[at] !== "\n"; at++) {
    const char = source[at];
    if (char === "/" && !inClass) return at;
    if (char === "\\") at++;
    else if (char === "[") inClass = true;
    else if (char === "]") inClass = false;
  }
  return -1;
}

/** @param {string} source @param {number} start the first character of template text
 * @returns {{ end: number, expression: boolean }} the index after the closing backtick or `${` */
function templateText(source, start) {
  for (let at = start; at < source.length; at++) {
    if (source[at] === "`") return { end: at + 1, expression: false };
    if (source.startsWith("${", at)) return { end: at + 2, expression: true };
    if (source[at] === "\\") at++;
  }
  return { end: source.length, expression: false };
}

/** @param {string} source @param {number} at the index after a specifier's closing quote
 * @returns {{ resolutionMode?: Loader }} */
export function resolutionModeAt(source, at) {
  RESOLUTION_MODE.lastIndex = at;
  const mode = /** @type {Loader | undefined} */ (RESOLUTION_MODE.exec(source)?.[3]);
  return mode ? { resolutionMode: mode } : {};
}

/** Finds the modules a JavaScript or TypeScript file names, ignoring comments and quoted text.
 * @param {string} source @returns {ModuleReferences} */
export function moduleReferences(source) {
  /** @type {ModuleReferences} */
  const found = { imports: [], reexports: [], references: [] };
  /** Whether each open parenthesis holds an `if`-like condition. @type {boolean[]} */
  const parens = [];
  /** Whether each open brace belongs to a template's `${`. @type {boolean[]} */
  const braces = [];
  let previous = "";
  let beforePrevious = "";
  let statement = "";
  let afterTypeof = false;
  let regexAllowed = true;
  let at = /^#!.*/.exec(source)?.[0].length ?? 0;

  const token = (/** @type {string} */ value, /** @type {boolean} */ allowsRegex) => {
    beforePrevious = previous;
    previous = value;
    regexAllowed = allowsRegex;
  };
  const template = (/** @type {number} */ start) => {
    const { end, expression } = templateText(source, start);
    at = end;
    if (expression) braces.push(true);
    token(expression ? "${" : "`", expression);
  };

  while (at < source.length) {
    TOKEN.lastIndex = at;
    const value = TOKEN.exec(source)?.[0] ?? "";
    const start = at;
    at += value.length;
    if (/^\s/.test(value)) continue;
    if (value.startsWith("//")) {
      const reference = previous === "" && REFERENCE.exec(value)?.[2];
      if (reference) found.references.push(reference);
    } else if (value === "/" && source[at] === "*") {
      const end = source.indexOf("*/", at + 1);
      at = end === -1 ? source.length : end + 2;
    } else if (value === "/" && regexAllowed) {
      const end = closingSlash(source, start);
      if (end !== -1) at = end + 1;
      token("/", end === -1);
    } else if (value === '"' || value === "'") {
      const end = closingQuote(source, start);
      if (end === -1) continue;
      at = end + 1;
      const id = source.slice(start + 1, end);
      const called = previous === "(" && /^(?:import|require)$/.test(beforePrevious);
      if (id && (called || previous === "from" || previous === "import")) {
        TYPE_MEMBER.lastIndex = at;
        const dynamic = afterTypeof || TYPE_MEMBER.test(source) ? "import type" : "import()";
        const call = beforePrevious === "require" ? "require" : dynamic;
        const syntax = called ? call : "import";
        found.imports.push({ id, syntax, ...resolutionModeAt(source, at) });
        if (previous === "from" && statement === "export") found.reexports.push(id);
      }
      token(value, false);
    } else if (value === "`") {
      template(at);
    } else if (value === "}" && braces.pop()) {
      template(at);
    } else if (/^[\w$\u0080-\uffff]/.test(value)) {
      if (value === "import" || value === "export") statement = value;
      if (value === "import") afterTypeof = previous === "typeof";
      token(value, previous !== "." && BEFORE_EXPRESSION.has(value));
    } else if (value === ")") {
      token(value, parens.pop() ?? false);
    } else {
      if (value === "(") {
        parens.push(beforePrevious !== "." && BEFORE_CONDITION.has(previous));
      }
      if (value === "{") braces.push(false);
      token(value, !["]", "++", "--"].includes(value));
    }
  }
  return found;
}
