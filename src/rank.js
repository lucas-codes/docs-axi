import { stripVTControlCharacters } from "node:util";

/** @import { Snippet } from "./types.d.ts" */
/** @typedef {Omit<Snippet, "startLine" | "endLine"> & { omitted?: number[] }} Document */
/** @typedef {{ word: string, identifier: boolean, pattern: RegExp }} Term */
/** @typedef {{ document: Document, raw: string[], lines: string[], hits: Map<number, Map<Term, number>> }} Page
 * `raw` holds the lines to quote. `lines` are the same lines without control characters, to search. */
/** @typedef {{ page: Page, hit: number, start: number, end: number, best: Map<Term, number>, defines: Set<Term>, weight: number }} Candidate */
/** @typedef {{ document: Document, hit: number, start: number, end: number, term?: string, width?: number }} Pin
 * Zero-based lines to quote ahead of the ranking. `term` is the query word they define, and `width` how
 * much of a long line to keep. */

const STOP_WORDS = new Set(
  "a an and are as by do does for from how in is it of on or the to use using what when with".split(
    " ",
  ),
);
const MAX_LINE = 400;
const LINES_BEFORE = 2;
const LINES_AFTER = 9;
const MAX_CANDIDATES = 500;
/** Snippets scoring below this share of the best one are noise, even when budget remains. */
const RELEVANCE_FLOOR = 0.3;
/** How much a line that defines the query word outweighs one that only mentions it. */
const DEFINITION_WEIGHT = 1.6;
const DECLARATION =
  /^\s*(?:#|export\b|declare\b|function\b|class\b|interface\b|type\b|const\b|-{1,2}\w|(?:readonly\s+)?[\w$]+\s*[?(:<])/;

/** Text that is safe to print. Each control character, except a tab or line ending, becomes `<U+XXXX>`.
 * A `<U+` already in the text is escaped too, so that it cannot pass for one.
 * @param {string} text */
export const printable = (text) =>
  text.replace(
    /(?![\t\n]|\r(?:\n|$))[\p{Cc}\p{Bidi_Control}]|<(?=U\+)/gu,
    (char) => `<U+${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}>`,
  );

/** Cuts a line that takes more than `width` characters to print. @param {string} line @param {number} width */
function clip(line, width) {
  if (printable(line).length <= width) return line;
  let end = width;
  while (printable(line.slice(0, end)).length > width) end--;
  return `${line.slice(0, end)} [line clipped]`;
}

/** @param {string} word */
const literal = (word) => word.replace(/[$.*+?^(){}|[\]\\]/g, "\\$&");

/** An identifier or flag must appear whole. An ordinary word may be part of a longer one.
 * @param {string} query @returns {Term[]} */
export function termsOf(query) {
  const words = [...new Set(query.match(/--?[A-Za-z][\w-]*|[\w$]+/g) ?? [])];
  const useful = words.filter((word) => !STOP_WORDS.has(word.toLowerCase()));
  return (useful.length ? useful : words).map((word) => {
    const identifier = /^-|[a-z\d][A-Z]|[_$]/.test(word);
    const stem = word.length > 3 && /[^s]s$/.test(word) ? word.slice(0, -1) : word;
    const pattern =
      identifier || word.length <= 3
        ? `(?<![\\w$-])${literal(word)}(?![\\w$]|-\\w)`
        : literal(stem);
    return { word, identifier, pattern: new RegExp(pattern, "gi") };
  });
}

/** @param {string} text @param {Term[]} terms @returns {Map<number, Map<Term, number>>} line to term weights */
function findHits(text, terms) {
  /** @type {Map<number, Map<Term, number>>} */
  const hits = new Map();
  for (const term of terms) {
    let line = 0;
    let cursor = 0;
    for (const match of text.matchAll(term.pattern)) {
      for (let next = text.indexOf("\n", cursor); next !== -1 && next < match.index; ) {
        line++;
        cursor = next + 1;
        next = text.indexOf("\n", cursor);
      }
      const end = match.index + match[0].length;
      const whole =
        !/[A-Za-z]/.test(text[match.index - 1] ?? "") &&
        /^(?:e?s)?(?![a-z])/i.test(text.slice(end, end + 3));
      const weights = hits.get(line) ?? new Map();
      weights.set(term, Math.max(weights.get(term) ?? 0, whole ? 1 : 0.4));
      hits.set(line, weights);
    }
  }
  return hits;
}

/** Matches the line that gives a name its meaning. A namespace is left out because it usually only
 * holds the types of a value declared elsewhere. @param {string} word */
const definitionOf = (word) =>
  new RegExp(
    `^\\s*(?:(?:export|default|declare|abstract|async)\\s+)*(?:function\\s*\\*?|class|interface|type|(?:const\\s+)?enum|const|let|var)\\s*(?<![\\w$])${literal(word)}(?![\\w$-])`,
  );

/** @param {Document[]} documents @param {string} query @param {number} tokens @param {Pin[]} [pins]
 * @returns {{ snippets: Snippet[], unmatched: string[] }} */
export function rank(documents, query, tokens, pins = []) {
  const terms = termsOf(query);
  const definition = new Map(terms.map((term) => [term, definitionOf(term.word)]));
  const pageOf = (/** @type {Document} */ document) => {
    const text = stripVTControlCharacters(document.text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
    return {
      document,
      raw: document.text.split("\n"),
      lines: text.split("\n"),
      hits: findHits(text, terms),
    };
  };
  const pages = documents.map(pageOf);
  const totalLines = pages.reduce((sum, page) => sum + page.lines.length, 0);
  /** @type {Map<Term, number>} */
  const frequency = new Map();
  for (const { hits } of pages) {
    for (const weights of hits.values()) {
      for (const term of weights.keys()) frequency.set(term, (frequency.get(term) ?? 0) + 1);
    }
  }
  const defined = new Set(pins.map((pin) => pin.term));
  const unmatched = terms.filter((term) => !frequency.has(term) && !defined.has(term.word));
  const identifiers = terms.filter((term) => term.identifier);
  const words = unmatched.map((term) => term.word);
  if (
    unmatched.length === terms.length ||
    (identifiers.length && identifiers.every((t) => unmatched.includes(t)))
  ) {
    return { snippets: [], unmatched: words };
  }

  const rarity = (/** @type {Term} */ term) =>
    Math.log(1 + totalLines / (frequency.get(term) ?? 1)) * (term.identifier ? 2 : 1);
  const candidates = pages.flatMap((page) => {
    const { document, lines, hits } = page;
    const subpathDocs = document.scope === "package" ? 0.7 : 1;
    const omitted = new Set(document.omitted);
    const weight = (document.kind === "types" ? 1.2 : 1) * subpathDocs;
    return [...hits.keys()]
      .filter((hit) => (lines[hit] ?? "").length <= MAX_LINE)
      .map((hit) => {
        let start = hit;
        while (
          start > 0 &&
          !omitted.has(start - 1) &&
          (hit - start < LINES_BEFORE ||
            (hit - start < 10 && /^\s*(?:\/\*\*|\*|\/\/)/.test(lines[start - 1] ?? "")))
        )
          start--;
        const last = Math.min(lines.length - 1, hit + LINES_AFTER);
        let end = hit;
        while (end < last && !omitted.has(end + 1)) end++;
        /** @type {Map<Term, number>} */
        const best = new Map();
        /** @type {Set<Term>} */
        const defines = new Set();
        for (let line = start; line <= end; line++) {
          const declares = DECLARATION.test(lines[line] ?? "") ? 1.5 : 1;
          for (const [term, found] of hits.get(line) ?? []) {
            if (definition.get(term)?.test(lines[line] ?? "")) defines.add(term);
            best.set(
              term,
              Math.max(best.get(term) ?? 0, found * declares * (line === hit ? 1.1 : 1)),
            );
          }
        }
        return { page, hit, start, end, best, defines, weight };
      });
  });
  const pinned = pins.map((pin) => ({
    ...pin,
    page: pages.find(({ document }) => document === pin.document) ?? pageOf(pin.document),
    terms: terms.filter((term) => term.word === pin.term),
  }));
  return { snippets: select(pinned, candidates, rarity, tokens), unmatched: words };
}

/** Takes the pinned lines, then the best window, then favours windows with terms not yet covered, until
 * the budget is spent.
 * @param {(Pin & { page: Page, terms: Term[] })[]} pinned @param {Candidate[]} candidates
 * @param {(term: Term) => number} rarity @param {number} tokens */
function select(pinned, candidates, rarity, tokens) {
  /** @type {Map<Term, number>} */
  const covered = new Map();
  const score = (
    /** @type {Candidate} */ { best, defines, weight },
    definition = DEFINITION_WEIGHT,
  ) => {
    let total = 0;
    for (const [term, found] of best) {
      const defining = defines.has(term) ? definition : 1;
      total += found * defining * rarity(term) * 0.5 ** (covered.get(term) ?? 0);
    }
    return total * weight;
  };
  // A definition raises its own window, but must not push the other windows below the floor.
  const mentions = candidates.map((candidate) => score(candidate, 1));
  const floor = mentions.reduce((a, b) => Math.max(a, b), 0) * RELEVANCE_FLOOR;
  const scored = candidates
    .filter((_, i) => (mentions[i] ?? 0) >= floor)
    .map((candidate) => ({ candidate, alone: score(candidate) }));
  scored.sort(
    (a, b) =>
      b.alone - a.alone ||
      a.candidate.page.document.path.localeCompare(b.candidate.page.document.path) ||
      a.candidate.hit - b.candidate.hit,
  );
  let pool = scored.slice(0, MAX_CANDIDATES).map(({ candidate }) => candidate);

  /** @type {Snippet[]} */
  const snippets = [];
  /** @type {{ page: Page, start: number, end: number }[]} */
  const taken = [];
  let left = tokens;
  /** @param {{ page: Page, hit: number, start: number, end: number }} span @param {Iterable<Term>} terms
   * @param {number} [width] */
  const take = ({ page, hit, start, end }, terms, width = 0) => {
    const keep = Math.max(printable((page.raw[hit] ?? "").slice(0, width)).length, MAX_LINE);
    const render = () =>
      page.raw
        .slice(start, end + 1)
        .map((line) => clip(line, keep))
        .join("\n");
    const cost = () => Math.ceil((printable(render()).length + page.document.path.length) / 4) + 30;
    while (start < hit && !page.lines[start]?.trim()) start++;
    while (end > hit && !page.lines[end]?.trim()) end--;
    if (snippets.length === 0) {
      while (cost() > left && (end > hit || start < hit)) end > hit ? end-- : start++;
    }
    const text = render();
    if (cost() > left || snippets.some((snippet) => snippet.text === text)) return;
    left -= cost();
    const { omitted: _omitted, ...document } = page.document;
    snippets.push({ ...document, text, startLine: start + 1, endLine: end + 1 });
    taken.push({ page, start, end });
    for (const term of terms) covered.set(term, (covered.get(term) ?? 0) + 1);
  };
  const overlaps = (/** @type {Candidate} */ { page, start, end }) =>
    taken.some((other) => other.page === page && other.start <= end && other.end >= start);

  for (const pin of pinned) {
    const shown = taken.some(
      ({ page, start, end }) => page === pin.page && start <= pin.hit && end >= pin.hit,
    );
    if (!shown) take(pin, pin.terms, pin.width);
  }
  pool = pool.filter((candidate) => !overlaps(candidate));
  while (pool.length) {
    const next = pool.reduce((a, b) => (score(b) > score(a) ? b : a));
    take(next, next.best.keys());
    pool = pool.filter((other) => other !== next && !overlaps(other));
  }
  return snippets;
}
