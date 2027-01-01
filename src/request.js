import fs from "node:fs";
import path from "node:path";
import { failure } from "./outcome.js";
import { termsOf } from "./rank.js";

/** @import { CommandRequest, LookupRequest, PackageRequest } from "./types.d.ts" */

const EXACT = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const SPECIFIER = /^(@[\w~-][\w.~-]*\/[\w~-][\w.~-]*|[\w~-][\w.~-]*)(\/.+)?$/;
const COMMAND = /^[A-Za-z0-9][\w.-]*$/;

/** What Node 24 applies to an `import`, except `node-addons`. */
export const DEFAULT_CONDITIONS = ["import", "node", "module-sync"];

const FIELDS = {
  package: ["kind", "specifier", "query", "from", "version", "conditions", "tokens"],
  command: ["kind", "command", "subcommand", "query", "from", "trust", "tokens"],
};

/** @param {string} message @param {string} [next] */
const invalid = (message, next = "Run `docs-axi --help --json` for the accepted fields.") =>
  failure("invalid_request", message, [next]);

/** @param {string} version */
export const isExact = (version) => EXACT.test(version);

/** @param {string} specifier */
export function splitSpecifier(specifier) {
  const match = SPECIFIER.exec(specifier);
  const rest = match?.[2];
  const unsafe = rest?.split("/").some((part, i) => (i > 0 && part === "") || /^\.\.?$/.test(part));
  if (!match?.[1] || unsafe || specifier.includes("\\")) {
    throw invalid(`"${specifier}" is not a package import specifier, such as zod or zod/v3.`);
  }
  return { name: match[1], subpath: rest ? `.${rest}` : "." };
}

/** @param {string} from @returns {string} the real directory that resolution starts from */
function consumerOf(from) {
  const absolute = path.resolve(from);
  const stat = fs.statSync(absolute, { throwIfNoEntry: false });
  if (!stat)
    throw invalid(`from does not exist: ${absolute}`, "Pass an existing file or directory.");
  const real = fs.realpathSync(absolute);
  return stat.isDirectory() ? real : path.dirname(real);
}

/** @param {unknown} input
 * @returns {(PackageRequest | CommandRequest) & { consumer: string, tokens: number }} */
export function parseRequest(input) {
  const request = /** @type {Record<string, unknown>} */ (input);
  const kind = request?.kind;
  if (kind !== "package" && kind !== "command") {
    throw invalid('kind must be "package" or "command".');
  }
  const unknown = Object.keys(request).filter((key) => !FIELDS[kind].includes(key));
  if (unknown.length) throw invalid(`Unknown field: ${unknown.join(", ")}.`);
  for (const field of ["query", "from", kind === "package" ? "specifier" : "command"]) {
    if (typeof request[field] !== "string" || !request[field]) {
      throw invalid(`${field} must be a non-empty string.`);
    }
  }
  const { version, conditions, tokens = 2000, subcommand, trust } = request;
  if (version !== undefined && !(typeof version === "string" && isExact(version))) {
    throw invalid(
      `version must be exact, such as 4.6.7. Got "${version}".`,
      `Resolve it first: npm view ${request.specifier}@${version} version`,
    );
  }
  if (
    conditions !== undefined &&
    !(
      Array.isArray(conditions) &&
      conditions.length &&
      conditions.every((c) => c && typeof c === "string")
    )
  ) {
    throw invalid("conditions must be a non-empty array of strings.");
  }
  if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 200 || tokens > 20000) {
    throw invalid("tokens must be an integer from 200 to 20000.");
  }
  if (trust !== undefined && typeof trust !== "boolean") throw invalid("trust must be a boolean.");
  for (const word of [request.command, subcommand]) {
    if (word !== undefined && !(typeof word === "string" && COMMAND.test(word))) {
      throw invalid(`"${word}" is not a plain command name. Paths and flags are not accepted.`);
    }
  }
  const valid = /** @type {LookupRequest} */ (input);
  if (termsOf(valid.query).length === 0) throw invalid("query has no searchable words.");
  return { ...valid, tokens, consumer: consumerOf(valid.from) };
}
