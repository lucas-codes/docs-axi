# Releasing

Merging the release PR is the only step that publishes. Every push to `main` runs
`.github/workflows/release.yml`, where release-please opens or updates one PR with the next version
and changelog. Merging that PR tags `vX.Y.Z`, creates the GitHub release and publishes
`@lucaslim/docs-axi` to npm through trusted publishing (OIDC). No npm token is stored in GitHub.

PRs are squash-merged with the PR title as the commit message, so titles must be conventional
(`feat:`, `fix:`, `docs:`). `feat:` and `fix:` lead to a release.

## First release

Do these steps once, in order.

### 1. Create the repository

1. Create the public repository `lucas-codes/docs-axi` without pushing. This directory is its root.
2. Let the workflow open PRs, and allow only squash merges:

   ```sh
   gh api -X PUT repos/lucas-codes/docs-axi/actions/permissions/workflow \
     -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true
   gh api -X PATCH repos/lucas-codes/docs-axi \
     -F allow_merge_commit=false -F allow_rebase_merge=false \
     -f squash_merge_commit_title=PR_TITLE -f squash_merge_commit_message=PR_BODY
   ```

3. Push a clean history to `main`. At least one commit must be releasable, such as
   `feat: initial public release`. Otherwise release-please opens no PR.
4. Install the CodeRabbit and Renovate GitHub apps on the repository.
5. Protect `main` with the same rules as `jira-axi`: require a PR, squash merges, linear history and the
   `ci`, `pr-title` and `CodeRabbit` checks. Block updates and deletions of `v*` tags.

release-please then opens a PR for 0.1.0. The version comes from `initial-version` in
`release-please-config.json`. In `.release-please-manifest.json`, `0.0.0` means that nothing is
released yet. Don't change it to `0.1.0`, or the first release becomes 0.2.0. The PR also creates
`CHANGELOG.md`.

Don't merge it yet.

### 2. Create the npm package

npm accepts a trusted publisher only for a package that exists. Publish an empty placeholder from
outside this repository, as the npm user `lucaslim`:

```sh
cd "$(mktemp -d)"
cat > package.json <<'JSON'
{
  "name": "@lucaslim/docs-axi",
  "version": "0.0.0-stage",
  "description": "Temporary package placeholder for trusted publishing",
  "license": "MIT",
  "repository": { "type": "git", "url": "git+https://github.com/lucas-codes/docs-axi.git" }
}
JSON
npm publish --access public --tag stage
```

Don't publish 0.1.0 by hand. The workflow would skip it, and it would have no provenance.

### 3. Add the trusted publisher

Do this when the release PR is ready to merge. A new trusted publisher expires unless it publishes
within 2 days.

```sh
npm trust github @lucaslim/docs-axi --file release.yml --repo lucas-codes/docs-axi --allow-publish
```

This needs npm 11.15.0 or later. On npmjs.com, the same form is in the package's settings under
Trusted Publisher:

| Field                | Value               |
| -------------------- | ------------------- |
| Organization or user | `lucas-codes`       |
| Repository           | `docs-axi`          |
| Workflow filename    | `release.yml`       |
| Environment name     | Leave empty         |
| Allowed actions      | Allow `npm publish` |

npm doesn't check these values when you save them. A mistake appears only when the workflow publishes.

### 4. Merge the release PR

If the required checks haven't started on the PR, close and reopen it. GitHub may not run workflows for
a PR that `GITHUB_TOKEN` opened or updated. Merge the PR when they pass, then check the result:

```sh
npm view @lucaslim/docs-axi dist-tags dist.attestations.provenance
```

`latest` must be `0.1.0`, with provenance. Then clean up:

```sh
npm dist-tag rm @lucaslim/docs-axi stage
npm deprecate @lucaslim/docs-axi@0.0.0-stage "Placeholder. Use 0.1.0 or later."
```

In the package's settings, under Publishing access, select "Require two-factor authentication and
disallow tokens".

## Later releases

Review the open release PR, close and reopen it if the required checks haven't started, and merge it
when they pass. Before 1.0.0, a breaking change bumps the minor version.

## When a release goes wrong

- **The publish job fails**: fix the npm settings, then use "Re-run failed jobs". Don't use "Re-run all
  jobs": release-please then reports no new release and the publish job is skipped.
- **The check fails in the publish job**: the tag already exists, so merge a fix and release the next
  version.

## Package scripts

`npm publish` runs `prepublishOnly`, which is the full `npm run check`. `test/cli.test.js` runs
`npm pack`, which doesn't trigger `prepublishOnly`. Don't move the check to `prepack` or `prepare`:
`npm pack` runs both, so the check would start itself again.
