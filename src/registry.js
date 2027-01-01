import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { buildCorpus, isCorpusFile, memoryFiles, parseManifest } from "./corpus.js";
import { failure, parsing, record } from "./outcome.js";

/** @import { Corpus, Manifest } from "./corpus.js" */
/** @import { LookupOptions } from "./types.d.ts" */
/** @typedef {{ corpus: Corpus, url: string, integrity: string, fetchedAt: string }} Release */
/** @typedef {{ name: string, version: string, subpath: string, conditions: string[],
 *   typescript: string | undefined }} ReleaseKey `typescript` as in `PackageFiles` */
/** @typedef {{ status: "found", release: Release, cache: "hit" | "miss", notes: string[] }
 *   | { status: "unpublished", url: string }
 *   | { status: "unexported", manifest: Manifest }} ReleaseResult */

export const REGISTRY = "https://registry.npmjs.org/";

/** Bump when corpus extraction or release checks change, so older extractions are never reused. */
const CACHE_FORMAT = "16";
const MAX_DOWNLOAD = 200_000_000;
const MAX_UNPACKED = 1_000_000_000;
const TIMEOUT_MS = 60_000;

/** @param {LookupOptions} options */
const cacheRoot = ({ cacheDir }) =>
  cacheDir ??
  process.env.DOCS_AXI_CACHE_DIR ??
  path.join(process.env.XDG_CACHE_HOME ?? path.join(os.homedir(), ".cache"), "docs-axi");

/** @param {string} value */
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

/** @param {string} root @param {ReleaseKey} key */
function cacheFile(root, { name, version, subpath, conditions, typescript }) {
  const variant = sha256(
    JSON.stringify([name, version, subpath, [...conditions].sort(), typescript]),
  );
  return path.join(
    root,
    `v${CACHE_FORMAT}`,
    "npm",
    encodeURIComponent(name),
    version,
    `${variant}.json`,
  );
}

/** The first line is the digest of the rest, so a damaged entry reads as absent.
 * @param {string} file @returns {Release | undefined} */
function readCache(file) {
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined;
  const content = fs.readFileSync(file, "utf8");
  const split = content.indexOf("\n");
  const body = content.slice(split + 1);
  return content.slice(0, split) === sha256(body) ? JSON.parse(body) : undefined;
}

/** @param {string} file @param {Release} release @returns {string[]} notes */
function writeCache(file, release) {
  const body = JSON.stringify(release);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(temporary, `${sha256(body)}\n${body}`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    return [];
  } catch (error) {
    if (fs.existsSync(temporary)) fs.rmSync(temporary);
    return [`The cache was not written: ${/** @type {Error} */ (error).message}`];
  }
}

/** @param {string} url @param {typeof globalThis.fetch} fetch @returns {Promise<Buffer | undefined>} */
async function download(url, fetch) {
  /** @param {string} why */
  const unavailable = (why) =>
    failure("registry_unavailable", `${url}: ${why}`, [
      "Retry with network access, or omit --version to read the installed package.",
    ]);
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw unavailable(`HTTP ${response.status}`);
    if (Number(response.headers.get("content-length")) > MAX_DOWNLOAD)
      throw unavailable("too large");
    return Buffer.from(await response.arrayBuffer());
  } catch (error) {
    if (error instanceof TypeError || error instanceof DOMException)
      throw unavailable(error.message);
    throw error;
  }
}

/** @param {Buffer} data @param {string} integrity an SRI string; its strongest hash decides */
function verify(data, integrity) {
  const hashes = integrity.trim().split(/\s+/);
  for (const algorithm of ["sha512", "sha384", "sha256", "sha1"]) {
    const expected = hashes.filter((hash) => hash.startsWith(`${algorithm}-`));
    if (expected.length === 0) continue;
    const actual = `${algorithm}-${createHash(algorithm).update(data).digest("base64")}`;
    return expected.some((hash) => hash.split("?")[0] === actual);
  }
  return false;
}

/** Reads an npm tarball in memory, so no packed path or script touches the disk. Files that hold no
 * evidence keep only their name, because Node may still pick one of them.
 * @param {Buffer} archive @returns {Map<string, string>} */
export function unpack(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: MAX_UNPACKED });
  /** @type {Map<string, string>} */
  const files = new Map();
  const field = (/** @type {number} */ at, /** @type {number} */ length) =>
    tar.toString("utf8", at, at + length).replace(/\0.*$/s, "");
  let longName = "";
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0; ) {
    const size = Number.parseInt(field(at + 124, 12).trim() || "0", 8);
    const type = field(at + 156, 1);
    const prefix = field(at + 257, 5) === "ustar" ? field(at + 345, 155) : "";
    const body = at + 512;
    if (type === "x") {
      // A pax record is "<byte length> path=<value>\n", and the length covers the whole record.
      for (let record = body; record < body + size; ) {
        const length = Number.parseInt(tar.toString("utf8", record, record + 20), 10);
        if (!(length > 0)) break;
        const entry = tar.toString("utf8", record, record + length - 1);
        longName = /^\d+ path=(.*)$/s.exec(entry)?.[1] ?? longName;
        record += length;
      }
    } else if (type === "L") {
      longName = field(body, size);
    } else {
      const name = longName || (prefix ? `${prefix}/` : "") + field(at, 100);
      const file = name.split("/").slice(1).join("/");
      if (type === "0" || type === "") {
        files.set(file, isCorpusFile(file) ? tar.toString("utf8", body, body + size) : "");
      }
      longName = "";
    }
    at = body + Math.ceil(size / 512) * 512;
  }
  return files;
}

/** npm publishes `v1.0.0` and `1.0.0+build` as `1.0.0` but leaves the packed manifest unchanged.
 * @param {string | undefined} version */
const publishedVersion = (version) => version?.trim().replace(/^[=v]+|\+.*$/g, "");

/** @param {ReleaseKey} key @param {string | undefined} lockedIntegrity @param {LookupOptions} options
 * @returns {Promise<ReleaseResult>} */
export async function readRelease(key, lockedIntegrity, options) {
  const { name, version, subpath, conditions, typescript } = key;
  const file = cacheFile(cacheRoot(options), key);
  const cached = readCache(file);
  if (cached && (!lockedIntegrity || lockedIntegrity === cached.integrity)) {
    return { status: "found", release: cached, cache: "hit", notes: [] };
  }

  const fetch = options.fetch ?? globalThis.fetch;
  const metadataUrl = `${REGISTRY}${name.replace("/", "%2f")}/${version}`;
  const metadata = await download(metadataUrl, fetch);
  if (!metadata) return { status: "unpublished", url: metadataUrl };
  const { dist, published } = parsing(
    metadataUrl,
    "registry_unavailable",
    "Check for a proxy or sign-in page in front of the registry, then retry.",
    () => {
      const body = record(JSON.parse(metadata.toString("utf8")));
      return {
        dist: body.dist == null ? undefined : record(body.dist, ["integrity", "tarball"]),
        published: body.version,
      };
    },
  );
  const mismatch = (/** @type {string} */ why) =>
    failure("integrity_mismatch", `${name}@${version}: ${why}`, [
      "Do not use this release as evidence. Compare the lockfile's integrity with the registry's.",
    ]);
  if (published !== version || !dist?.integrity || !dist.tarball?.startsWith(REGISTRY)) {
    throw mismatch("the registry's metadata does not identify a verifiable tarball.");
  }
  const archive = await download(dist.tarball, fetch);
  if (!archive) return { status: "unpublished", url: dist.tarball };
  if (!verify(archive, dist.integrity))
    throw mismatch("the tarball does not match the registry's hash.");
  if (lockedIntegrity && !verify(archive, lockedIntegrity)) {
    throw mismatch("the published tarball does not match the lockfile's hash.");
  }

  const next = "This release cannot be read. Try another version.";
  const contents = parsing(dist.tarball, "invalid_package", next, () => unpack(archive));
  const source = `package.json in ${dist.tarball}`;
  const manifest = parseManifest(contents.get("package.json") ?? "{}", source, next);
  if (manifest.name !== name || publishedVersion(manifest.version) !== publishedVersion(version)) {
    throw mismatch(`the tarball holds ${manifest.name}@${manifest.version}.`);
  }
  const corpus = buildCorpus(memoryFiles(contents, manifest, typescript), subpath, conditions);
  if (!corpus) return { status: "unexported", manifest };
  const release = {
    corpus,
    url: dist.tarball,
    integrity: lockedIntegrity ?? dist.integrity,
    fetchedAt: new Date().toISOString(),
  };
  return { status: "found", release, cache: "miss", notes: writeCache(file, release) };
}
