import { lookupCommand } from "./command.js";
import { Stop } from "./outcome.js";
import { lookupPackage } from "./package.js";
import { parseRequest } from "./request.js";

/** @type {typeof import("./types.d.ts").lookup} */
export async function lookup(request, options = {}) {
  try {
    const parsed = parseRequest(request);
    return parsed.kind === "package"
      ? await lookupPackage(parsed, options)
      : await lookupCommand(parsed);
  } catch (error) {
    if (error instanceof Stop) return error.result;
    throw error;
  }
}
