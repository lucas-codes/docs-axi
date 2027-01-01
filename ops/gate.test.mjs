import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const GATE = fileURLToPath(new URL("./gate.mjs", import.meta.url));
const BUILDER = "claude-opus-5-6";
const REVIEWER = "gpt-reviewer";
const REAL_GIT = execFileSync("/bin/sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const PASSING = "import { test } from 'node:test';\ntest('passes', () => {});\n";
const FAILING =
  "import { test } from 'node:test';\ntest('fails', () => { throw new Error('boom'); });\n";

function fixture(t, name = "repo") {
  const root = mkdtempSync(join(tmpdir(), "gate-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, name);
  const env = { PATH: process.env.PATH, HOME: root, TMPDIR: root };
  const git = (...args) =>
    execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  const write = (files) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, name)), { recursive: true });
      if (text === null) rmSync(join(repo, name));
      else writeFileSync(join(repo, name), text);
    }
  };
  const commit = (files) => {
    write(files);
    git("add", "-A");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  const candidate = (files, from = "main") => {
    git("switch", "-q", "--detach", from);
    const sha = commit(files);
    git("switch", "-q", "--detach", "main");
    return sha;
  };
  const gate = (args, extraEnv = {}) =>
    new Promise((resolve, reject) => {
      execFile(
        process.execPath,
        [GATE, ...args, "--repo", repo],
        { env: { ...process.env, ...env, ...extraEnv } },
        (error, stdout, stderr) => {
          try {
            resolve({ exit: error?.code ?? 0, ...JSON.parse(stdout) });
          } catch {
            reject(new Error(`gate did not print JSON: ${stdout}${stderr}`));
          }
        },
      );
    });
  const submit = (sha) => gate(["submit", "--sha", sha, "--builder", BUILDER]);
  const review = (sha, verdict = "approve", base = git("rev-parse", "main"), reviewer = REVIEWER) =>
    gate(["review", "--sha", sha, "--base", base, "--reviewer", reviewer, "--verdict", verdict]);
  const land = (sha, extraEnv) => gate(["land", "--sha", sha], extraEnv);
  const approved = async (files, from) => {
    const sha = candidate(files, from);
    assert.equal((await submit(sha)).ok, true);
    assert.equal((await review(sha)).ok, true);
    return sha;
  };
  const main = () => git("rev-parse", "main");
  const fakeGit = (script) => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\n${script}\nexec '${REAL_GIT}' "$@"\n`);
    chmodSync(join(bin, "git"), 0o755);
    return { PATH: bin + delimiter + process.env.PATH };
  };

  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  commit({
    "package.json": JSON.stringify({
      name: "f",
      version: "1.0.0",
      scripts: { check: "node --test app.test.mjs" },
    }),
    "package-lock.json": JSON.stringify({
      name: "f",
      version: "1.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: { "": { name: "f", version: "1.0.0" } },
    }),
    "app.test.mjs": PASSING,
  });
  git("switch", "-q", "--detach");
  return {
    root,
    repo,
    git,
    write,
    commit,
    candidate,
    gate,
    submit,
    review,
    land,
    approved,
    main,
    fakeGit,
  };
}

const refused = (result, code) => {
  assert.equal(result.code, code, JSON.stringify(result));
  assert.equal(result.ok, false);
  assert.equal(result.exit, 1);
};

describe("gate", { concurrency: 4 }, () => {
  it("lands an approved commit without changing the checkout, and never pushes", async (t) => {
    const f = fixture(t);
    const remote = join(f.root, "remote.git");
    f.git("init", "-q", "--bare", remote);
    f.git("remote", "add", "origin", remote);
    f.git("push", "-q", "-u", "origin", "main");
    const base = f.main();
    const sha = f.candidate({ "new.txt": "hi" });

    await f.submit(sha);
    assert.deepEqual(
      (await f.gate(["list"])).candidates.map((c) => [c.sha, c.state]),
      [[sha, "UNREVIEWED"]],
    );
    await f.review(sha);
    f.write({ "stray.txt": "mine" });
    const landed = await f.land(sha);

    assert.equal(landed.ok, true, JSON.stringify(landed));
    assert.equal(landed.main, sha);
    assert.ok(existsSync(landed.log));
    assert.equal(f.main(), sha);
    assert.equal(f.git("rev-parse", "HEAD"), base);
    assert.equal(f.git("rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    assert.equal(f.git("status", "--porcelain"), "?? stray.txt");
    assert.equal(existsSync(join(f.repo, "new.txt")), false);
    assert.equal(f.git("--git-dir", remote, "rev-parse", "main"), base);
    assert.deepEqual((await f.gate(["list"])).candidates, []);
    assert.equal((await f.land(sha)).ok, true, "a retry converges");
  });

  it("refuses commits without an independent approval of that exact SHA", async (t) => {
    const f = fixture(t);
    const base = f.main();
    const first = await f.approved({ "a.txt": "1" });
    const amended = f.candidate({ "b.txt": "2" }, first);
    refused(await f.land(amended), "NOT_SUBMITTED");
    await f.submit(amended);
    refused(await f.land(amended), "UNREVIEWED");
    refused(await f.review(amended, "approve", base, ` ${BUILDER.toUpperCase()} `), "SAME_MODEL");
    refused(await f.gate(["submit", "--sha", amended, "--builder", REVIEWER]), "BUILDER_MISMATCH");
    refused(await f.submit("main"), "BAD_REQUEST");
    refused(await f.submit(amended.slice(0, 12)), "BAD_REQUEST");
    assert.equal(f.main(), base);
  });

  it("makes a rejection final for its SHA", async (t) => {
    const f = fixture(t);
    const sha = await f.approved({ "a.txt": "1" });
    assert.equal((await f.review(sha, "reject")).ok, true);
    refused(await f.land(sha), "REJECTED");
    refused(await f.review(sha), "REJECTED");
  });

  it("refuses a stale base", async (t) => {
    const f = fixture(t);
    const sibling = await f.approved({ "sibling.txt": "1" });
    const first = f.candidate({ "a.txt": "1" });
    const stacked = await f.approved({ "b.txt": "1" }, first);
    const oldBase = f.main();
    f.git("update-ref", "refs/heads/main", first);

    refused(await f.land(sibling), "STALE_BASE");
    refused(await f.land(stacked), "STALE_APPROVAL");
    refused(await f.review(stacked, "approve", oldBase), "STALE_BASE");
    await f.review(stacked);
    assert.equal((await f.land(stacked)).ok, true);
  });

  it("refuses a candidate whose checkout is dirty", async (t) => {
    const f = fixture(t);
    const sha = f.candidate({ "a.txt": "1" });
    f.git("switch", "-q", "--detach", sha);
    f.write({ "stray.txt": "x" });
    refused(await f.submit(sha), "DIRTY");
  });

  // On a case-insensitive disk, LOCAL.txt and the ignored local.txt are the same file.
  for (const tracked of ["local.txt", "LOCAL.txt"]) {
    it(`keeps an ignored local.txt when the commit adds ${tracked}`, async (t) => {
      const f = fixture(t);
      f.git("switch", "-q", "main");
      f.commit({ ".gitignore": "local.txt\n" });
      const base = f.main();
      const sha = await f.approved({ ".gitignore": "", [tracked]: "tracked" });
      const local = () => readFileSync(join(f.repo, "local.txt"), "utf8");
      f.write({ "local.txt": "mine" });

      f.git("switch", "-q", "main");
      const result = await f.land(sha);
      assert.equal(local(), "mine");
      refused(result, "MAIN_CHECKED_OUT");
      assert.equal(f.main(), base);

      f.git("switch", "-q", "--detach");
      assert.equal((await f.land(sha)).ok, true);
      assert.equal(f.main(), sha);
      assert.equal(local(), "mine");
    });
  }

  it("refuses when main is checked out during verification", async (t) => {
    const f = fixture(t);
    const base = f.main();
    const sha = await f.approved({
      "new.txt": "hi",
      "app.test.mjs": `import { execFileSync } from 'node:child_process';
execFileSync('git', ['-C', ${JSON.stringify(f.repo)}, 'switch', '-q', 'main']);\n`,
    });
    refused(await f.land(sha), "MAIN_CHECKED_OUT");
    assert.equal(f.main(), base);
    assert.equal(f.git("status", "--porcelain"), "");
    assert.equal(existsSync(join(f.repo, "new.txt")), false);
  });

  it("reads a checkout path that contains newlines and a trailing space", async (t) => {
    const f = fixture(t, "repo\nbranch refs/heads/x\n\ntail ");
    const sha = await f.approved({ "a.txt": "1" });
    f.git("switch", "-q", "main");
    refused(await f.land(sha), "MAIN_CHECKED_OUT");
    f.git("switch", "-q", "--detach");
    assert.equal((await f.land(sha)).ok, true);
  });

  it("refuses when main is an alias of a checked-out branch", async (t) => {
    const f = fixture(t);
    const base = f.main();
    const sha = await f.approved({ "a.txt": "1" });
    f.git("switch", "-q", "-c", "trunk", "main");
    f.git("symbolic-ref", "refs/heads/main", "refs/heads/trunk");
    refused(await f.land(sha), "MAIN_IS_ALIAS");
    assert.equal(f.git("rev-parse", "trunk"), base);
  });

  for (const [name, fields, code] of [
    ["a linked worktree has main", ["branch refs/heads/main"], "MAIN_CHECKED_OUT"],
    [
      "a missing worktree has main",
      ["branch refs/heads/main", "prunable gitdir file points to non-existent location"],
      "MAIN_CHECKED_OUT",
    ],
    ["a worktree's HEAD can't be read", [], "BAD_WORKTREE"],
  ]) {
    it(`refuses when ${name}`, async (t) => {
      const f = fixture(t);
      const base = f.main();
      const sha = await f.approved({ "a.txt": "1" });
      const records = [
        [`worktree ${f.repo}`, `HEAD ${base}`, "detached"],
        ["worktree /elsewhere\nbranch refs/heads/x\n\ntail ", `HEAD ${base}`, ...fields],
      ];
      const listing = join(f.root, "listing");
      writeFileSync(listing, records.map((r) => `${r.join("\0")}\0\0`).join(""));
      const env = f.fakeGit(`case "$*" in "worktree list"*) exec cat '${listing}';; esac`);
      refused(await f.land(sha, env), code);
      assert.equal(f.main(), base);
    });
  }

  for (const [name, files, code] of [
    ["a failing test", { "app.test.mjs": FAILING }, "CHECK_FAILED"],
    ["a missing check script", { "package.json": '{"name":"f","version":"1.0.0"}' }, "NO_CHECK"],
    ["a missing lockfile", { "package-lock.json": null }, "NO_CHECK"],
    ["no tests outside ops", { "app.test.mjs": null, "ops/gate.test.mjs": PASSING }, "NO_TESTS"],
    [
      "a check that rewrites tracked files",
      {
        "app.test.mjs":
          "import { writeFileSync } from 'node:fs';\nwriteFileSync('package-lock.json', '{}');\n",
      },
      "CHECK_DIRTIED_TREE",
    ],
  ]) {
    it(`refuses ${name}`, async (t) => {
      const f = fixture(t);
      const base = f.main();
      const sha = await f.approved(files);
      refused(await f.land(sha), code);
      assert.equal(f.main(), base);
      assert.equal(f.git("status", "--porcelain"), "");
    });
  }

  it("refuses when main moves during verification", async (t) => {
    const f = fixture(t);
    const other = f.candidate({ "other.txt": "1" });
    const sha = await f.approved({
      "app.test.mjs": `import { execFileSync } from 'node:child_process';
execFileSync('git', ['-C', ${JSON.stringify(f.repo)}, 'update-ref', 'refs/heads/main', '${other}']);\n`,
    });
    refused(await f.land(sha), "STALE_BASE");
    assert.equal(f.main(), other);
  });

  it("refuses when main moves at the instant of the ref update", async (t) => {
    const f = fixture(t);
    const other = f.candidate({ "other.txt": "1" });
    const sha = await f.approved({ "a.txt": "1" });
    const env = f.fakeGit(
      `case "$*" in *"update-ref refs/heads/main"*) '${REAL_GIT}' -C '${f.repo}' update-ref refs/heads/main ${other};; esac`,
    );
    refused(await f.land(sha, env), "MAIN_MOVED");
    assert.equal(f.main(), other);
  });

  it("lands only one of two concurrent siblings", async (t) => {
    const f = fixture(t);
    const shas = [await f.approved({ "a.txt": "1" }), await f.approved({ "b.txt": "1" })];
    const results = await Promise.all(shas.map((sha) => f.land(sha)));
    assert.equal(results.filter((r) => r.ok).length, 1, JSON.stringify(results));
    assert.equal(f.main(), shas[results.findIndex((r) => r.ok)]);
    assert.equal(f.git("status", "--porcelain"), "");
  });

  it("fails closed on a held lock and on corrupt state", async (t) => {
    const f = fixture(t);
    const sha = await f.approved({ "a.txt": "1" });
    const state = join(f.repo, ".git", "docs-axi-gate");
    writeFileSync(join(state, "lock"), "1");
    refused(await f.review(sha, "reject"), "LOCKED");
    rmSync(join(state, "lock"));
    writeFileSync(join(state, "state.json"), "{");
    refused(await f.land(sha), "INTERNAL");
  });
});
