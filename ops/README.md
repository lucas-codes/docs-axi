# Landing gate

One coordinator agent lands commits on local `main`. Builders and reviewers never write to it.
`gate.mjs` decides whether an exact commit may land. Landing only moves `refs/heads/main`, by
compare-and-swap. It never pushes, and never changes a checkout's files, index or `HEAD`.

Each command prints one JSON object. Exit 0 means `ok: true`. Exit 1 means `ok: false` with a `code`
and a `message`.

Requires Node 24, npm and git. docs-axi must be the root of its own repository, with a `main` branch.

## Set up the coordinator

The gate refuses to land while any checkout has `main`.

1. List the checkouts. In each one that shows `[main]`, detach `HEAD`. This changes no files.

   ```sh
   git worktree list
   git switch --detach
   ```

2. Copy the gate out of a commit you have reviewed, to a directory outside the repository. A
   candidate then can't supply its own gate, and no checkout has to follow `main`.

   ```sh
   export GATE_DIR="$HOME/.local/share/docs-axi-gate"
   mkdir -p "$GATE_DIR"
   git show <reviewed-sha>:ops/gate.mjs > "$GATE_DIR/gate.mjs"
   ```

   To land the commit that introduces this gate, use that commit's SHA. Don't use an
   earlier gate, which contains `read-tree`: it writes to the checkout of `main` and can destroy
   ignored files.

Repeat step 2 only when you have reviewed a new gate.

The coordinator's checkout stays at its old commit after a landing. That is expected: read `main` with
`git show main:<path>` or `git log main`. If you need its files, make a new clone. On a
case-insensitive disk, switching an existing checkout to `main` can overwrite ignored files.

## One cycle

Run these from the coordinator's detached checkout, or pass `--repo <path>`.

1. Call `orchestrator_capabilities` once. Choose a builder model and a different reviewer model.
2. Start the builder with `delegate_task` and `isolation: "worktree"`. Ask it to commit and return
   the full SHA. T3 worktrees share this repository's objects, so no fetch is needed.
3. Submit the commit. The output contains the `base` to review from.

   ```sh
   node "$GATE_DIR/gate.mjs" submit --sha <sha> --builder <builder-model>
   ```

4. Start the reviewer with a new `delegate_task`. Give it the task, `git diff <base> <sha>` and the
   questions under Review. Record its verdict for the SHA and base it names.

   ```sh
   node "$GATE_DIR/gate.mjs" review --sha <sha> --base <base> --reviewer <reviewer-model> --verdict approve --notes "<evidence>"
   ```

5. Land the commit. The gate clones it into a temporary directory, runs `npm ci --ignore-scripts`
   and `npm run check`, checks again that no checkout has `main`, then moves the ref.

   ```sh
   node "$GATE_DIR/gate.mjs" land --sha <sha>
   ```

6. Check the landed SHA as described in [After landing](#after-landing).

7. List what is left. `next` is the first approved commit, or `null`.

   ```sh
   node "$GATE_DIR/gate.mjs" list
   ```

## When the gate refuses

| Code                                                           | Next step                                                                                                                                          |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STALE_BASE`                                                   | Have the builder rebase onto `main`, then submit the new SHA. If the commit already descends from `main`, review it again from the current `main`. |
| `STALE_APPROVAL`                                               | `main` moved after the approval. Review again from the current `main`.                                                                             |
| `UNREVIEWED`, `SAME_MODEL`                                     | Get a verdict from a different model.                                                                                                              |
| `REJECTED`                                                     | Final for that SHA. Send the notes to a builder and submit a new commit.                                                                           |
| `NO_CHECK`, `NO_TESTS`, `CHECK_FAILED`, `CHECK_DIRTIED_TREE`   | Send the message and the log to a builder.                                                                                                         |
| `DIRTY`                                                        | The candidate's checkout has changes. Find out who owns them. Don't discard them.                                                                  |
| `MAIN_MOVED`                                                   | Something else wrote to `main`. Stop and find it.                                                                                                  |
| `LOCKED`                                                       | Retry. Delete the lock only if the process it names is dead.                                                                                       |
| `MAIN_CHECKED_OUT`                                             | Run `git switch --detach` in the named checkout, then land again. If its directory is gone, run `git worktree prune`.                              |
| `MAIN_IS_ALIAS`                                                | `main` is a symbolic ref to another branch. Make it an ordinary branch.                                                                            |
| `BAD_WORKTREE`                                                 | Git can't say what a checkout has. Repair or remove the one in the message.                                                                        |
| `INTERNAL`, `NOT_SUBMITTED`, `BUILDER_MISMATCH`, `BAD_REQUEST` | Read the message.                                                                                                                                  |

Stop the cycle after two refusals for the same cause and report it.

## Review

The gate runs the checks. The reviewer judges what they can't:

- Does the change do what the task asked, and nothing else?
- Would the tests fail without the change? Did it delete or weaken any?
- Does `npm run check` still run every test?

Record `reject` when the reviewer can demonstrate one of these. Put the reproduction in `--notes`:

- **Wrong evidence**: the wrong package, version or entry point, a misquoted snippet, or evidence for a
  symbol that isn't there.
- **A privacy leak**: a private name, query, path or credential leaves the machine or enters the shared
  cache. A documented limitation does not excuse a demonstrated leak.
- **An unsafe repository operation**: a write to a consumer or a checkout, lost work, or a package
  script that runs.

Also reject deleted or weakened tests, and a check that no longer runs them all. If the only
finding is a documented unsupported case that returns no evidence, approve and record the gap
in `--notes` as a follow-up for the coordinator.

The reviewer judges the exact SHA independently. Don't pass it the builder's conclusions as findings.

## After landing

After each landing, compare docs-axi with a compiler in a real consumer repository. This check doesn't
change the gate or block a landing that already happened.

`dogfood.mjs` uses the consumer's own TypeScript and Node's ESM resolver as the reference. It reads the
consumer and type-checks proposed examples in memory. It never runs them.

Keep the cases, answers and reports outside this repository. They contain the consumer's paths and
names. Never commit them or paste them into review notes.

### Run it

1. Pack the landed SHA from a new clone. Don't use the coordinator's checkout, because it stays at an
   older commit. `npm ci` and `npm install` can use the network.

   ```sh
   export WORK="$(mktemp -d)"
   git clone --no-checkout <docs-axi-repo> "$WORK/src"
   git -C "$WORK/src" checkout --detach <landed-sha>
   mkdir "$WORK/app"
   (cd "$WORK/src" && npm ci --ignore-scripts && npm pack --pack-destination "$WORK/app")
   (cd "$WORK/app" && echo '{"private":true}' > package.json && npm install --ignore-scripts ./lucaslim-docs-axi-*.tgz)
   ```

2. Write the cases file, or reuse one. `from` is relative to the consumer root and names a real file
   that does the importing. Include near misses, such as a symbol that only another subpath exports.

   ```json
   [{ "id": 1, "from": "src/example.ts", "specifier": "example/sub", "query": "exampleSymbol" }]
   ```

3. Compare with the compiler.

   ```sh
   node "$WORK/src/ops/dogfood.mjs" --consumer <repo> --docs-axi "$WORK/app/node_modules/@lucaslim/docs-axi" \
     --cases <cases.json> > "$WORK/report.json"
   ```

4. Dogfood the evidence. Run the landed package's CLI for each case and give a new agent only that
   output. Ask it for an array with one answer per case, then repeat step 3 with `--answers <file>`.
   Use `insufficient` with an empty `code` when the evidence doesn't support an answer.

   ```json
   [{ "id": 1, "kind": "value", "code": "import { exampleSymbol } from \"example/sub\";", "evidence": "..." }]
   ```

   `kind` is `value`, `type`, `method` or `insufficient`.

5. Record the landed SHA, the consumer's commit and the `counts` with the report.

### Read the report

Exit 0 means the comparison finished, not that it passed. Read `counts`, then each case that isn't clean.

| Result                                                                                                            | Meaning              |
| ----------------------------------------------------------------------------------------------------------------- | -------------------- |
| `identity.cli` or `identity.api` names a different package or version, or `cliMatchesApi` is `false`              | Wrong                |
| `identity.cli` or `identity.api` names a different entry                                                          | Suspect              |
| `rank.misquoted` isn't empty                                                                                      | Wrong                |
| `rank.outcome` is `false_positive` and `rank.status` is `evidence`                                                | Suspect              |
| `no identity`, or an entry that docs-axi reports as `undefined`                                                   | Missing              |
| `rank.outcome` is `runtime_definition_only`, `usage_only` or `nothing_found`, or a declaration isn't ranked first | Missing              |
| `rank.outcome` is `false_positive` and `rank.status` is `missing` or `error`                                      | Missing: no evidence |
| `rank.outcome` is `correct_negative`, or `declaration_found` with the declaration ranked first                    | Correct              |

- **Wrong**: stop landing. Reproduce it against the consumer's compiler, then send it to a builder as a
  fix or a revert. It goes through the gate as a new SHA.
- **Suspect**: check the case by hand before you call it wrong. The reference has limits:
  - It finds members only on classes and interfaces that the entry point exports. A real member of a
    type alias or an unexported type reads as `absent`, so correct evidence becomes `false_positive`.
  - It resolves types in bundler mode. docs-axi approximates NodeNext, so the type entries can differ.
  - `oracle.unresolvedExport` means that it couldn't resolve the export.
- **Missing**: record a follow-up and continue.

The answer check matches declarations by file and line. When several symbols share a line, verify
that the example uses the requested symbol before counting a pass.

An answer verdict grades the agent and the evidence together. `pass` and `correct_abstention` are clean,
and `abstained` is missing coverage. For any other failing verdict, read the snippets before you blame
docs-axi: the agent can misuse correct evidence. The answer verdict `missing` only means that the file
has no answer for that case. `evidence` strings aren't checked. Examples compile with the consumer's
`tsconfig.json` plus `strict`, so a setting such as `verbatimModuleSyntax` can cause `compile_fail`.

### Inputs that are unavailable or stale

- **Unavailable**: if a caller file, the install or the consumer's TypeScript is missing, or the consumer
  can't resolve a specifier's types or runtime code, the harness throws and prints no report. That is
  not a verdict on docs-axi. Restore the input, or remove that case and record it as not checked.
  A package that has only types or only runtime code can't be checked.
- **TypeScript**: the consumer's version must have the JavaScript compiler API. The TypeScript 7 that
  docs-axi installs doesn't.
- **Stale answers**: answers are valid only for the docs-axi SHA and consumer install whose output the
  agent read. The harness can't detect stale ones: it grades old code against the current compiler. Ask
  a new agent after either changes. A `pass` on old answers says nothing about the landed evidence.
- **Network**: the harness blocks `fetch` for API calls but not for the CLI process. Use only packages
  that the consumer has installed.

## What the gate trusts

- The coordinator supplies the model names. The gate only compares the two strings, so
  it can't detect an alias or a false name. Pass the model that `delegate_task` launched, not the name
  a child reports.
- An approval covers every commit in `base..sha`, including one that was rejected on its own.
- State is in `.git/docs-axi-gate/`. Any process with your user account can edit it or move `main`.
- The temporary clone isolates files, not privileges. `npm run check` runs candidate code as your
  user, with only `PATH`, `HOME`, `TMPDIR` and `LANG` passed through. Review a commit before you land it.

- Git can't lock `HEAD` in every checkout. If someone checks out `main` between the last check and the
  ref update, the landing succeeds and that checkout shows the landed changes in reverse. No files
  are lost. Don't commit there.
- A paused rebase or bisect of `main` is reported as detached, so the gate doesn't refuse it.
  If `main` lands during a rebase, git refuses the rebase's final ref update and `main` keeps the
  landed commit.

## Roll back

Stop landing first: tell the coordinator to stop, and delete `$GATE_DIR/gate.mjs`. Then revert the
commit that introduced the change. Don't go back to a gate that writes to checkouts.

## Test the gate and the harness

```sh
node --test ops/*.test.mjs
```

The gate tests build their own small repositories, so `npm run check` can include them without recursion.
The harness test covers only its arguments, because the comparison needs a real consumer.

Tested only on macOS with git 2.98 and npm 11.19. Linux is untested. Windows needs changes: the gate
starts `npm` without a shell and disables hooks through `/dev/null`, and the tests use `/bin/sh`.
