/** @import { ErrorCode, Identity, LookupError, Missing, MissingReason } from "./types.d.ts" */

/** Carries an expected failure up to `lookup`, which returns it. Anything else thrown is a bug. */
export class Stop extends Error {
  /** @param {Missing | LookupError} result */
  constructor(result) {
    super(result.message);
    this.result = result;
  }
}

/** @param {MissingReason} reason @param {string} message
 * @param {{ tried?: string[], next: string[], identity?: Identity }} details */
export const missing = (reason, message, { tried = [], next, identity }) =>
  new Stop({
    schemaVersion: 1,
    status: "missing",
    reason,
    message,
    tried,
    next,
    ...(identity && { identity }),
  });

/** @param {ErrorCode} code @param {string} message @param {string[]} next */
export const failure = (code, message, next) =>
  new Stop({ schemaVersion: 1, status: "error", code, message, next });

/** Runs a parser on external data, turning whatever it throws into an expected failure.
 * @template T @param {string} source @param {ErrorCode} code @param {string} next @param {() => T} parse */
export function parsing(source, code, next, parse) {
  try {
    return parse();
  } catch (error) {
    const { message } = /** @type {Error} */ (error);
    throw failure(code, `Cannot parse ${source}: ${message}`, [next]);
  }
}

/** Asserts that parsed data is an object whose `strings` fields, where present, are strings.
 * @param {unknown} value @param {string[]} [strings] @returns {Record<string, any>} */
export function record(value, strings = []) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    const actual = value === null ? "null" : Array.isArray(value) ? "an array" : typeof value;
    throw new TypeError(`expected an object, got ${actual}`);
  }
  const fields = /** @type {Record<string, unknown>} */ (value);
  const wrong = strings.find((key) => fields[key] != null && typeof fields[key] !== "string");
  if (wrong) throw new TypeError(`${wrong} is not a string`);
  return fields;
}

/** @param {string} value */
export const quote = (value) =>
  /^[\w@./:=,+-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
