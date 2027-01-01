import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { Ajv2020 } from "ajv/dist/2020.js";
import { lookup } from "../src/index.js";

export const repo = fileURLToPath(new URL("..", import.meta.url));
export const bin = path.join(repo, "bin/docs-axi.js");

const schema = JSON.parse(fs.readFileSync(path.join(repo, "schema.json"), "utf8"));
const ajv = new Ajv2020({ allErrors: true }).addSchema(schema, "docs-axi");

/** @param {string} definition @param {unknown} value */
export function schemaErrors(definition, value) {
  const validate = ajv.getSchema(`docs-axi#/$defs/${definition}`);
  if (!validate) throw new Error(`no schema definition ${definition}`);
  return validate(value) ? [] : (validate.errors ?? []);
}

/** @param {unknown} result */
export function assertContract(result) {
  const errors = schemaErrors("result", result);
  if (errors.length) throw new Error(`result breaks schema.json: ${JSON.stringify(errors)}`);
}

/** @type {string[]} */
const created = [];
after(() => {
  for (const dir of created) fs.rmSync(dir, { recursive: true, force: true });
});

/** @typedef {Record<string, string | object>} Tree */

/** A string is file content, `{ link }` a symlink, any other object JSON. @param {Tree} files */
export function tree(files) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "docs-axi-")));
  created.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (typeof content === "string") fs.writeFileSync(file, content);
    else if ("link" in content) fs.symlinkSync(String(content.link), file);
    else fs.writeFileSync(file, JSON.stringify(content));
  }
  return root;
}

/** @param {string} prefix @param {Tree} files @returns {Tree} */
export const under = (prefix, files) =>
  Object.fromEntries(
    Object.entries(files).map(([name, content]) => [`${prefix}/${name}`, content]),
  );

/** Mirrors zod's layout: two APIs behind two subpaths of one package. @param {string} version @returns {Tree} */
export const zod = (version) => ({
  "package.json": {
    name: "zod",
    version,
    main: "./index.cjs",
    exports: {
      "./package.json": "./package.json",
      ".": {
        "@zod/source": "./src/index.ts",
        types: "./index.d.cts",
        import: "./index.js",
        require: "./index.cjs",
      },
      "./v3": { types: "./v3/index.d.cts", import: "./v3/index.js", require: "./v3/index.cjs" },
      "./internal/*": null,
    },
  },
  "README.md": `# Zod\n\nVersion ${version} parses with safeParse.\n`,
  "index.d.cts": 'export * from "./classic.cjs";\n',
  "classic.d.cts": `/** marker-${version} */\nexport declare function safeParse(data: unknown): { issues: string[] };\n`,
  "index.js": 'export * from "./classic.js";\n',
  "classic.js": "export function safeParse(data) { return { issues: [] }; }\n",
  "index.cjs": "exports.safeParse = () => ({ issues: [] });\n",
  "v3/index.d.cts": 'export * from "./types.cjs";\n',
  "v3/types.d.cts":
    "export declare function safeParse(data: unknown): { errors: string[]; legacyFlatten(): void };\n",
  "v3/index.js": 'export * from "./types.js";\n',
  "v3/types.js": "export function safeParse(data) { return { errors: [] }; }\n",
  "v3/index.cjs": "exports.safeParse = () => ({ errors: [] });\n",
});

/** @param {Buffer} data */
export const sri = (data) => `sha512-${createHash("sha512").update(data).digest("base64")}`;

/** @param {Tree} files */
export function tarball(files) {
  const blocks = Object.entries(files).flatMap(([name, content]) => {
    const body = Buffer.from(typeof content === "string" ? content : JSON.stringify(content));
    const header = Buffer.alloc(512);
    header.write(`package/${name}`, 0);
    header.write("0000644\0", 100);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\x0000", 257);
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

/** Sets environment variables for one test. @param {import("node:test").TestContext} t @param {Record<string, string>} values */
export function setEnv(t, values) {
  const before = Object.keys(values).map((key) => /** @type {const} */ ([key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

/** A registry holding exactly `packages`, which records every URL requested. @param {Tree[]} packages */
export function registry(...packages) {
  /** @type {Map<string, Buffer>} */
  const routes = new Map();
  for (const files of packages) {
    const { name, version } = /** @type {{ name: string, version: string }} */ (
      files["package.json"]
    );
    const body = tarball(files);
    const url = `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
    const dist = { tarball: url, integrity: sri(body) };
    routes.set(url, body);
    routes.set(
      `https://registry.npmjs.org/${name.replace("/", "%2f")}/${version}`,
      Buffer.from(JSON.stringify({ name, version, dist })),
    );
  }
  /** @type {string[]} */
  const requests = [];
  /** @type {typeof globalThis.fetch} */
  const fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    const body = routes.get(url);
    return body ? new Response(new Uint8Array(body)) : new Response("{}", { status: 404 });
  };
  return { fetch, requests, routes };
}

/** @typedef {import("../src/types.d.ts").LookupResult} LookupResult */

/** Looks up a package and checks the result against the published schema.
 * @param {string} specifier @param {string} from @param {string} query
 * @param {Partial<import("../src/types.d.ts").PackageRequest>} [extra]
 * @param {import("../src/types.d.ts").LookupOptions} [options] */
export async function ask(specifier, from, query, extra, options) {
  const result = await lookup(
    { kind: "package", specifier, from, query, ...extra },
    { cacheDir: tree({}), fetch: registry().fetch, ...options },
  );
  assertContract(result);
  return result;
}

/** @template {LookupResult["status"]} S @param {LookupResult} result @param {S} status
 * @returns {Extract<LookupResult, { status: S }>} */
export function expect(result, status) {
  if (result.status !== status) {
    throw new Error(`expected ${status}, got ${JSON.stringify(result, null, 2)}`);
  }
  return /** @type {Extract<LookupResult, { status: S }>} */ (result);
}

/** @param {Extract<LookupResult, { status: "evidence" }>} result */
export const text = (result) => result.snippets.map((snippet) => snippet.text).join("\n");

/** @param {string} file @param {string[]} args @param {import("node:child_process").ExecFileOptions} [options]
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>} */
export const run = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, args, { ...options, encoding: "utf8" }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: Number(error?.code ?? 0), stdout: `${stdout}`, stderr: `${stderr}` });
    });
  });
