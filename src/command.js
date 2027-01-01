import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ancestors, readManifest } from "./consumer.js";
import { failure, missing, quote } from "./outcome.js";
import { rank } from "./rank.js";

/** @import { CommandIdentity, CommandRequest, Evidence } from "./types.d.ts" */

/** Commands safe to run without `trust`, and a subcommand whose help completes the top-level one. */
const PRE_TRUSTED = new Map([
  ["npm", "install"],
  ["pnpm", "install"],
]);

/** These hand their arguments, `--help` included, to project or downloaded code. */
const RUNS_OTHER_CODE = new Set(
  "create dlx exec init node restart run run-script start stop t test tst x".split(" "),
);

const TIMEOUT_MS = 15_000;

/** @param {string} command @param {string} consumer @param {boolean} trusted */
function findExecutables(command, consumer, trusted) {
  const searchPath = (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute);
  // A checkout can ship its own node_modules/.bin/pnpm, so pre-trust covers the user's PATH only.
  const dirs = trusted
    ? [...ancestors(consumer).map((dir) => path.join(dir, "node_modules/.bin")), ...searchPath]
    : searchPath.filter((dir) => !dir.split(path.sep).includes("node_modules"));
  const files = dirs
    .map((dir) => path.join(dir, command))
    .filter((candidate) => {
      const stat = fs.statSync(candidate, { throwIfNoEntry: false });
      return stat?.isFile() && (stat.mode & 0o111) !== 0;
    });
  const childPath = trusted ? process.env.PATH : dirs.join(path.delimiter);
  return { files: [...new Set(files)], dirs, childPath };
}

/** @param {string} executable @param {string[]} args @param {{ cwd: string, childPath: string | undefined }} context
 * @returns {Promise<string>} */
function capture(executable, args, { cwd, childPath }) {
  const { HOME, LANG, TMPDIR } = process.env;
  const env = {
    PATH: childPath,
    HOME,
    LANG,
    TMPDIR,
    TERM: "dumb",
    NO_COLOR: "1",
    PAGER: "cat",
    MANPAGER: "cat",
    // Without these, `pnpm --version` downloads the pinned release. pnpm 10 reads the first, 11+ the second.
    npm_config_manage_package_manager_versions: "false",
    pnpm_config_pm_on_fail: "ignore",
    COREPACK_ENABLE_NETWORK: "0",
  };
  const options = { cwd, env, timeout: TIMEOUT_MS, maxBuffer: 4_000_000 };
  return new Promise((resolve, reject) => {
    const child = execFile(executable, args, options, (error, stdout, stderr) => {
      // npm prints its help to stdout and exits 1.
      const isHelp = args.at(-1) === "--help" && error?.code === 1 && stdout.trim();
      if (!error || isHelp) return resolve(stdout.trim() ? stdout : stderr);
      const line = [executable, ...args].join(" ");
      reject(
        failure("command_failed", `${line}: ${error.killed ? "timed out" : error.message}`, [
          `Run it yourself to see why: ${line}`,
        ]),
      );
    });
    child.stdin?.end();
  });
}

/** @param {string} executable @param {Parameters<typeof capture>[2]} context */
async function versionOf(executable, context) {
  const reported = await capture(executable, ["--version"], context);
  const version = /\d+\.\d+(?:\.\d+)?(?:-[\w.-]+)?/.exec(reported)?.[0];
  if (version) return version;
  throw failure("command_failed", `${executable} --version printed no version.`, [
    `Check it yourself: ${executable} --version`,
  ]);
}

/** @param {string} help @param {string} subcommand */
const lists = (help, subcommand) =>
  help
    .split("\n")
    .some((line) => new RegExp(`^\\s{1,8}(?:[\\w-]+,\\s*)*${subcommand}(?=,|\\s|$)`).test(line));

/** @param {string} consumer @param {string} command */
function pinnedVersion(consumer, command) {
  for (const dir of ancestors(consumer)) {
    const pin = readManifest(path.join(dir, "package.json"))?.packageManager;
    if (typeof pin !== "string") continue;
    const [, name, version] = /^(\w+)@([^+]+)/.exec(pin) ?? [];
    return name === command ? version : undefined;
  }
  return undefined;
}

/** @param {CommandRequest & { consumer: string, tokens: number }} request @returns {Promise<Evidence>} */
export async function lookupCommand({
  command,
  subcommand,
  query,
  consumer,
  trust = false,
  tokens,
}) {
  if (!trust && !PRE_TRUSTED.has(command)) {
    throw missing("command_not_trusted", `${command} was not run because it is not trusted.`, {
      next: [
        `If running \`${command} --help\` is safe: docs-axi cli ${command} --trust --query ${quote(query)}`,
      ],
    });
  }
  const { files, dirs, childPath } = findExecutables(command, consumer, trust);
  const context = { cwd: consumer, childPath };
  const [first] = files;
  if (!first) {
    throw missing("command_not_found", `${command} is not on the consumer's path.`, {
      tried: dirs,
      next: [
        `Install ${command}, or look up its npm package with docs-axi <package> --version <exact>.`,
      ],
    });
  }

  const pinned = pinnedVersion(consumer, command);
  let executable = first;
  let version = await versionOf(first, context);
  for (const file of pinned ? files.slice(1) : []) {
    if (version === pinned) break;
    const other = await versionOf(file, context);
    if (other === pinned) [executable, version] = [file, other];
  }
  /** @type {CommandIdentity} */
  const identity = {
    kind: "command",
    command,
    version,
    executable,
    consumer,
    ...(pinned && { pinnedVersion: pinned }),
  };
  if (pinned && pinned !== version) {
    throw missing(
      "command_version_mismatch",
      `The consumer pins ${command}@${pinned}, but ${executable} is ${version}.`,
      {
        identity,
        next: [
          `Put ${command}@${pinned} first on PATH, then retry.`,
          `Read the pinned release instead: docs-axi ${command} --version ${pinned} --query ${quote(query)}`,
        ],
      },
    );
  }

  const help = await capture(executable, ["--help"], context);
  const pages = [{ args: ["--help"], text: help }];
  const extra = subcommand ?? PRE_TRUSTED.get(command);
  const available = extra && !RUNS_OTHER_CODE.has(extra) && lists(help, extra);
  if (subcommand && !available) {
    throw missing(
      "subcommand_not_available",
      `${command} ${subcommand} is absent from \`${command} --help\`, or could run project code.`,
      { identity, next: [`docs-axi cli ${command} --query ${quote(query)}`] },
    );
  }
  if (extra && available) {
    const args = [extra, "--help"];
    const page = { args, text: await capture(executable, args, context) };
    if (subcommand) pages.splice(0, 1, page);
    else pages.push(page);
  }

  const { snippets, unmatched } = rank(
    pages.map(({ args, text }) => ({
      text,
      path: [command, ...args].join(" "),
      subject: { name: command, version },
      kind: "help",
      scope: "command",
      source: { type: "command", executable, args },
    })),
    query,
    tokens,
  );
  const [best, ...rest] = snippets;
  if (!best) {
    throw missing(
      "no_match",
      `${command}@${version} help does not mention: ${unmatched.join(", ")}.`,
      {
        identity,
        tried: pages.map(({ args }) => [command, ...args].join(" ")),
        next: [`Name a subcommand: docs-axi cli ${command} <subcommand> --query ${quote(query)}`],
      },
    );
  }
  return {
    schemaVersion: 1,
    status: "evidence",
    identity,
    freshness: { observedAt: new Date().toISOString(), immutable: false, cache: "bypass" },
    snippets: [best, ...rest],
    unmatched,
    notes: [],
  };
}
