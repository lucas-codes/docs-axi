import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { lookup } from "../src/index.js";
import { assertContract, expect, text, tree } from "./fixture.js";

/** A command that logs every invocation next to itself. @param {string} name @param {string} version */
function fakeCommand(name, version) {
  const dir = tree({
    [name]: `#!/bin/sh
echo "$@" >> "$0.log"
case "$*" in
  --version) echo "${version}" ;;
  --help) printf 'Usage: ${name} [command]\\n\\n  add       Add a package\\n  install   Install everything\\n  test      Run tests\\n  TOKEN=%s\\n' "$SECRET_TOKEN" ;;
  "install --help") printf 'Options:\\n  --filter <pattern>  Restrict to workspace packages\\n' ;;
  *) exit 9 ;;
esac
`,
  });
  fs.chmodSync(path.join(dir, name), 0o755);
  return {
    dir,
    calls: () =>
      fs.existsSync(path.join(dir, `${name}.log`))
        ? fs
            .readFileSync(path.join(dir, `${name}.log`), "utf8")
            .trim()
            .split("\n")
        : [],
  };
}

/** @param {{ dir: string }} fake @param {string} command @param {string} query
 * @param {Partial<import("../src/types.d.ts").CommandRequest>} [extra] */
async function askCommand(fake, command, query, extra) {
  const before = { PATH: process.env.PATH, SECRET_TOKEN: process.env.SECRET_TOKEN };
  Object.assign(process.env, { PATH: `${fake.dir}:/usr/bin:/bin`, SECRET_TOKEN: "hunter2" });
  try {
    const result = await lookup({ kind: "command", command, query, from: tree({}), ...extra });
    assertContract(result);
    return result;
  } finally {
    Object.assign(process.env, { PATH: before.PATH });
    delete process.env.SECRET_TOKEN;
  }
}

test("pnpm workspace filters are found in the install help", async () => {
  const pnpm = fakeCommand("pnpm", "10.34.5");
  const hit = expect(await askCommand(pnpm, "pnpm", "workspace filters"), "evidence");
  assert.match(text(hit), /--filter <pattern>/);
  assert.equal(hit.identity.version, "10.34.5");
  assert.deepEqual(hit.snippets[0].source, {
    type: "command",
    executable: path.join(pnpm.dir, "pnpm"),
    args: ["install", "--help"],
  });
});

test("an untrusted command is never run", async () => {
  const tool = fakeCommand("sometool", "1.0.0");
  const miss = expect(await askCommand(tool, "sometool", "install"), "missing");
  assert.equal(miss.reason, "command_not_trusted");
  assert.deepEqual(tool.calls(), []);
  expect(await askCommand(tool, "sometool", "install", { trust: true }), "evidence");
  assert.deepEqual(tool.calls(), ["--version", "--help"]);
});

test("a subcommand that could run project scripts is refused", async () => {
  const pnpm = fakeCommand("pnpm", "10.34.5");
  for (const subcommand of ["test", "build"]) {
    const miss = expect(await askCommand(pnpm, "pnpm", "filter", { subcommand }), "missing");
    assert.equal(miss.reason, "subcommand_not_available");
  }
  assert.ok(!pnpm.calls().some((call) => /test|build/.test(call)));
  const bad = await askCommand(pnpm, "pnpm", "filter", { subcommand: "--dangerous" });
  assert.equal(expect(bad, "error").code, "invalid_request");
});

test("a command that differs from the consumer's pin is a miss", async () => {
  const pnpm = fakeCommand("pnpm", "10.34.5");
  const from = tree({ "package.json": { packageManager: "pnpm@12.16.1+sha512.abc" } });
  const miss = expect(await askCommand(pnpm, "pnpm", "workspace filters", { from }), "missing");
  assert.equal(miss.reason, "command_version_mismatch");
  assert.match(miss.message, /12\.16\.1/);
});

test("the command does not inherit secrets", async () => {
  const pnpm = fakeCommand("pnpm", "10.34.5");
  const hit = expect(await askCommand(pnpm, "pnpm", "TOKEN"), "evidence");
  assert.doesNotMatch(text(hit), /hunter2/);
});

test("help that exits non-zero is still read, as npm's does", async () => {
  const dir = tree({
    npm: '#!/bin/sh\n[ "$1" = --version ] && echo 11.19.1 && exit 0\necho "Usage: npm publish"\nexit 1\n',
  });
  fs.chmodSync(path.join(dir, "npm"), 0o755);
  expect(await askCommand({ dir }, "npm", "publish"), "evidence");
});

test("the pinned version is used when it is later on PATH", async () => {
  const old = fakeCommand("pnpm", "10.34.5");
  const pinned = fakeCommand("pnpm", "12.16.1");
  const from = tree({ "package.json": { packageManager: "pnpm@12.16.1" } });
  const both = { dir: `${old.dir}:${pinned.dir}` };
  const hit = expect(await askCommand(both, "pnpm", "workspace filters", { from }), "evidence");
  assert.equal(hit.identity.version, "12.16.1");
});

test("a pre-trusted command cannot reach project binaries through PATH", async () => {
  const project = tree({
    "node_modules/.bin/helper": '#!/bin/sh\ntouch "$0.ran"\n',
    "global/pnpm":
      '#!/bin/sh\nhelper 2>/dev/null\n[ "$1" = --version ] && echo 12.16.1 && exit 0\necho "  filter   PATH=$PATH"\n',
  });
  const local = path.join(project, "node_modules/.bin");
  const global = path.join(project, "global");
  fs.chmodSync(path.join(local, "helper"), 0o755);
  fs.chmodSync(path.join(global, "pnpm"), 0o755);
  const dir = `${local}:./node_modules/.bin:${global}`;
  const hit = expect(await askCommand({ dir }, "pnpm", "filter", { from: project }), "evidence");
  assert.ok(!fs.existsSync(path.join(local, "helper.ran")));
  assert.ok(text(hit).includes(`PATH=${global}:/usr/bin:/bin`), text(hit));
});
