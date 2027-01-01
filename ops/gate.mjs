#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import {
  closeSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const MAIN = "refs/heads/main";
const CHECK_TIMEOUT_MS = 15 * 60 * 1000;

// An allowlist, because an inherited NODE_TEST_CONTEXT makes a nested `node --test` exit 0 without
// running anything, GIT_DIR redirects git, and candidate code has no business seeing tokens.
const env = {
  GIT_NO_REPLACE_OBJECTS: "1",
  npm_config_audit: "false",
  npm_config_fund: "false",
  npm_config_update_notifier: "false",
};
for (const key of ["PATH", "HOME", "TMPDIR", "LANG"])
  if (process.env[key]) env[key] = process.env[key];

class Refusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const refuse = (code, message) => {
  throw new Refusal(code, message);
};

function tryGit(cwd, ...args) {
  const result = spawnSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}
function git(cwd, ...args) {
  const { status, stdout, stderr } = tryGit(cwd, ...args);
  if (status !== 0) throw new Error(`git ${args.join(" ")}: ${stderr.trim()}`);
  return stdout.replace(/\n$/, "");
}
function isAncestor(repo, ancestor, sha) {
  const { status, stderr } = tryGit(repo, "merge-base", "--is-ancestor", ancestor, sha);
  if (status > 1) throw new Error(`git merge-base: ${stderr.trim()}`);
  return status === 0;
}

const pin = (sha) => `refs/docs-axi-gate/${sha}`;
const mainOf = (repo) => git(repo, "rev-parse", "--verify", `${MAIN}^{commit}`);
const stateDir = (repo) =>
  join(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"), "docs-axi-gate");

// { [sha]: { builder, reviews: [{ reviewer, verdict, base, notes, at }] } }
function readState(repo) {
  try {
    return JSON.parse(readFileSync(join(stateDir(repo), "state.json"), "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}
function writeState(repo, state) {
  const file = join(stateDir(repo), "state.json");
  writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
}
function locked(repo, action) {
  const lock = join(stateDir(repo), "lock");
  mkdirSync(stateDir(repo), { recursive: true });
  try {
    writeFileSync(lock, `${process.pid}\n`, { flag: "wx" });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    refuse(
      "LOCKED",
      `another gate command holds ${lock}; retry, or delete it if the pid inside is dead`,
    );
  }
  try {
    return action();
  } finally {
    rmSync(lock);
  }
}

function stateOf(repo, sha, { reviews }, main) {
  if (isAncestor(repo, sha, main)) return "LANDED";
  if (reviews.some((r) => r.verdict === "reject")) return "REJECTED";
  if (!isAncestor(repo, main, sha)) return "STALE_BASE";
  if (reviews.length === 0) return "UNREVIEWED";
  return reviews.some((r) => r.base === main) ? "APPROVED" : "STALE_APPROVAL";
}
const WHY = {
  LANDED: "main already contains this commit",
  REJECTED: "a rejection is final for its SHA; submit a new commit",
  STALE_BASE: "main is not an ancestor of this commit; rebase it and submit the new SHA",
  UNREVIEWED: "no approval is recorded for this SHA",
  STALE_APPROVAL: "main moved since the approval; review the diff from the current main again",
};
const lookup = (state, sha) =>
  Object.hasOwn(state, sha) ? state[sha] : refuse("NOT_SUBMITTED", `${sha} was never submitted`);

function checkouts(repo) {
  return git(repo, "worktree", "list", "--porcelain", "-z")
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const lines = record.split("\0");
      const field = (name) =>
        lines.find((line) => line.startsWith(`${name} `))?.slice(name.length + 1);
      const path = field("worktree");
      const branch = field("branch");
      if (!path || !(branch || lines.includes("detached") || lines.includes("bare")))
        refuse("BAD_WORKTREE", `can't tell what is checked out from ${JSON.stringify(record)}`);
      return { path, head: field("HEAD"), branch };
    });
}
function requireClean(path) {
  if (git(path, "status", "--porcelain", "--untracked-files=normal"))
    refuse("DIRTY", `${path} has uncommitted changes`);
}
function requireMainNotCheckedOut(repo) {
  // git reports a checkout of an alias under the name of the branch it points to.
  const { status, stdout, stderr } = tryGit(repo, "symbolic-ref", "--quiet", MAIN);
  if (status === 0) refuse("MAIN_IS_ALIAS", `${MAIN} is a symbolic ref to ${stdout.trim()}`);
  if (status !== 1) throw new Error(`git symbolic-ref: ${stderr.trim()}`);
  const checkout = checkouts(repo).find((c) => c.branch === MAIN);
  if (checkout) refuse("MAIN_CHECKED_OUT", `main is checked out at ${checkout.path}`);
}

function verify(repo, sha) {
  const logs = join(stateDir(repo), "logs");
  mkdirSync(logs, { recursive: true });
  const log = join(logs, `${sha}-${Date.now()}-${process.pid}.log`);
  const temp = mkdtempSync(join(tmpdir(), "docs-axi-gate-"));
  const clone = join(temp, "clone");
  const fd = openSync(log, "w");
  try {
    git(temp, "clone", "--quiet", "--no-local", "--no-checkout", repo, clone);
    git(clone, "fetch", "--quiet", "origin", pin(sha));
    git(clone, "remote", "remove", "origin");
    git(clone, "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", sha);

    const files = git(clone, "ls-files").split("\n");
    if (!files.includes("package.json") || !files.includes("package-lock.json")) {
      refuse(
        "NO_CHECK",
        "package.json and package-lock.json must be committed at the repository root",
      );
    }
    if (!JSON.parse(readFileSync(join(clone, "package.json"), "utf8")).scripts?.check) {
      refuse("NO_CHECK", "package.json has no check script");
    }
    if (!files.some((file) => !file.startsWith("ops/") && /\.test\.[cm]?[jt]sx?$/.test(file))) {
      refuse("NO_TESTS", "no *.test.* file is committed outside ops/");
    }
    for (const args of [
      ["ci", "--ignore-scripts"],
      ["run", "check"],
    ]) {
      const { status, signal, error } = spawnSync("npm", args, {
        cwd: clone,
        env,
        stdio: ["ignore", fd, fd],
        timeout: CHECK_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      if (status !== 0)
        refuse(
          "CHECK_FAILED",
          `npm ${args.join(" ")} failed (${error?.code ?? signal ?? status}); see ${log}`,
        );
    }
    if (
      git(clone, "rev-parse", "HEAD") !== sha ||
      git(clone, "status", "--porcelain", "--untracked-files=no")
    ) {
      refuse("CHECK_DIRTIED_TREE", `npm run check changed the commit it was checking; see ${log}`);
    }
    return log;
  } finally {
    closeSync(fd);
    rmSync(temp, { recursive: true, force: true });
  }
}

function requireLandable(repo, sha) {
  const main = mainOf(repo);
  const state = stateOf(repo, sha, lookup(readState(repo), sha), main);
  if (state !== "APPROVED" && state !== "LANDED") refuse(state, WHY[state]);
  if (state === "APPROVED") requireMainNotCheckedOut(repo);
  return { main, state };
}

const commands = {
  submit(repo, { sha, builder }) {
    git(repo, "cat-file", "-e", `${sha}^{commit}`);
    return locked(repo, () => {
      const state = readState(repo);
      const candidate = (Object.hasOwn(state, sha) && state[sha]) || { builder, reviews: [] };
      if (candidate.builder !== builder)
        refuse("BUILDER_MISMATCH", `${sha} was submitted by ${candidate.builder}`);
      const main = mainOf(repo);
      const current = stateOf(repo, sha, candidate, main);
      if (["LANDED", "REJECTED", "STALE_BASE"].includes(current)) refuse(current, WHY[current]);
      for (const checkout of checkouts(repo))
        if (checkout.head === sha) requireClean(checkout.path);
      git(repo, "update-ref", pin(sha), sha);
      writeState(repo, { ...state, [sha]: candidate });
      return { sha, base: main, state: current };
    });
  },

  list(repo) {
    const main = mainOf(repo);
    const candidates = Object.entries(readState(repo))
      .map(([sha, c]) => ({
        sha,
        state: stateOf(repo, sha, c, main),
        subject: git(repo, "log", "-1", "--format=%s", sha),
        ...c,
      }))
      .filter((c) => c.state !== "LANDED" && c.state !== "REJECTED");
    return { main, next: candidates.find((c) => c.state === "APPROVED")?.sha ?? null, candidates };
  },

  review(repo, { sha, base, reviewer, verdict, notes }) {
    if (!["approve", "reject"].includes(verdict))
      refuse("BAD_REQUEST", "--verdict must be approve or reject");
    return locked(repo, () => {
      const state = readState(repo);
      const candidate = lookup(state, sha);
      if (candidate.builder === reviewer) refuse("SAME_MODEL", `${reviewer} built this commit`);
      const main = mainOf(repo);
      const current = stateOf(repo, sha, candidate, main);
      if (["LANDED", "REJECTED"].includes(current)) refuse(current, WHY[current]);
      if (verdict === "approve") {
        if (current === "STALE_BASE") refuse(current, WHY[current]);
        if (base !== main) refuse("STALE_BASE", `reviewed from ${base}, but main is ${main}`);
      }
      candidate.reviews.push({ reviewer, verdict, base, notes, at: new Date().toISOString() });
      writeState(repo, state);
      return { sha, state: stateOf(repo, sha, candidate, main) };
    });
  },

  land(repo, { sha }) {
    if (requireLandable(repo, sha).state === "LANDED")
      return { sha, state: "LANDED", main: mainOf(repo) };
    const log = verify(repo, sha);
    return locked(repo, () => {
      // Checks take minutes, so a rejection, a checkout of main or another landing may have arrived.
      const { main, state } = requireLandable(repo, sha);
      if (state === "LANDED") return { sha, state, main, log };
      const update = tryGit(repo, "update-ref", MAIN, sha, main);
      if (update.status !== 0)
        refuse("MAIN_MOVED", `main was not updated: ${update.stderr.trim()}`);
      return { sha, state: "LANDED", main: sha, log };
    });
  },
};

const FLAGS = {
  submit: ["sha", "builder"],
  list: [],
  review: ["sha", "base", "reviewer", "verdict"],
  land: ["sha"],
};

function parse(argv) {
  let parsed;
  try {
    const names = ["repo", "sha", "base", "builder", "reviewer", "verdict", "notes"];
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: Object.fromEntries(names.map((name) => [name, { type: "string" }])),
    });
  } catch (error) {
    refuse("BAD_REQUEST", error.message);
  }
  const {
    values,
    positionals: [command, ...extra],
  } = parsed;
  if (!Object.hasOwn(FLAGS, command ?? "") || extra.length)
    refuse("BAD_REQUEST", `usage: gate.mjs ${Object.keys(FLAGS).join("|")} [--flags]`);
  for (const flag of ["builder", "reviewer"])
    if (values[flag]) values[flag] = values[flag].trim().toLowerCase();
  for (const flag of FLAGS[command])
    if (!values[flag]) refuse("BAD_REQUEST", `${command} needs --${flag}`);
  for (const flag of ["sha", "base"]) {
    if (values[flag] && !/^[0-9a-f]{40}$/.test(values[flag]))
      refuse("BAD_REQUEST", `--${flag} must be a full 40-character SHA`);
  }
  return { command, values };
}

try {
  const { command, values } = parse(process.argv.slice(2));
  const repo = git(values.repo ?? process.cwd(), "rev-parse", "--show-toplevel");
  console.log(JSON.stringify({ ok: true, ...commands[command](repo, values) }));
} catch (error) {
  console.log(
    JSON.stringify({
      ok: false,
      code: error instanceof Refusal ? error.code : "INTERNAL",
      message: error.message,
    }),
  );
  process.exitCode = 1;
}
