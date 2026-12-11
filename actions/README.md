# Adopt the goodhunch tools in your repository

This guide adds docs-drift, sec-triage, and supply-chain to any open source repository on github.com. You can drop any tool into an existing workflow as a composite GitHub Action, or use the SHA-pinned reusable workflows when you want multi-job secret isolation for public fork pull requests. You don't install a GitHub App and you don't copy tool code, because every workflow calls `onlydole/goodhunch` at a commit you pin.

| Tool | Drop-in GitHub Action | Fork-isolated reusable workflow | Needs the key |
| --- | --- | --- | --- |
| docs-drift | `onlydole/goodhunch` (or `actions/docs-drift-deterministic`) | `reusable-docs-drift-jev.yml` | Optional for stage 1, Yes for Jev |
| sec-triage | `actions/sec-triage` | `reusable-sec-triage.yml` | Yes (fails closed without it) |
| supply-chain | `actions/supply-chain` | `reusable-supply-chain.yml` | Yes (fails closed without it) |

None of these workflows posts model-generated prose. The actions and workflows write commit statuses, named check runs with annotations, job summaries, labels, opt-in deduplicated inline PR review comments that auto-resolve when fixed, and an opt-in sticky pull request comment from fixed templates.

## Before you start

Every target below pins the full 40-character commit SHA for `v1.1.0`, with the release version in a comment. To verify or upgrade to a newer release, look up the commit of the tag you want to run.

```sh
git ls-remote https://github.com/onlydole/goodhunch 'refs/tags/v1.1.0^{}' refs/tags/v1.1.0
```

The line that ends in `^{}` is the commit of an annotated tag. A lightweight tag prints one line, and that line is the commit. Update the SHA in every snippet when you upgrade, and keep the version comment in step with it. A tag or a branch name can move, and a full SHA can't. The reusable workflows check out the tool from the same commit you pin, so one SHA pins both the workflow and the code that runs next to your key.

These are every reference you can pin. The first is the GitHub Marketplace listing, which runs docs-drift with optional Jev checks, commit statuses, named check runs, and inline review comments.

```text
uses: onlydole/goodhunch@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
uses: onlydole/goodhunch/actions/docs-drift-deterministic@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
uses: onlydole/goodhunch/actions/supply-chain@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
uses: onlydole/goodhunch/actions/sec-triage@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
uses: onlydole/goodhunch/.github/workflows/reusable-docs-drift-jev.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
uses: onlydole/goodhunch/.github/workflows/reusable-docs-drift-prune.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
uses: onlydole/goodhunch/.github/workflows/reusable-sec-triage.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
uses: onlydole/goodhunch/.github/workflows/reusable-supply-chain.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
```

The root action (`onlydole/goodhunch`) accepts every input of `actions/docs-drift-deterministic` plus optional `typesafe-api-key`, `fresh-captures`, `commit-status`, `status-context`, `check-run`, `check-name`, `inline-comments`, `sticky-comment`, and `github-token`. `actions/supply-chain` and `actions/sec-triage` let you drop those checks directly into any existing workflow step. On public repositories, `actions/sec-triage` defaults to `step-summary: private` so full maintainer analysis stays on the runner (`summary_path` and `report_path`) and public job summaries show only the lane and a generic handoff. The reusable workflows aren't on the Marketplace, because GitHub lists only actions. Lockfiles and the organization SHA pinning policy don't cover a reusable workflow call either, so the full SHA in its `uses` line is the only pin it gets.

### Feedback attribution without a GitHub App

With `GITHUB_TOKEN`, GitHub always sets the actor of PR comments and check suites to `github-actions[bot]`. GoodHunch works around that cleanly without requiring you to install a GitHub App.

- **Commit status.** Sets a dedicated context (`goodhunch/docs-drift` or `goodhunch/supply-chain`) and a 140-character result summary directly in the pull request merge box, linked to the check run or run summary. Needs `statuses: write`. In `auto` mode, read-only fork tokens skip it cleanly.
- **Named check run.** Publishes `GoodHunch / docs-drift` or `GoodHunch / supply-chain` in the Checks tab with the rich Markdown summary and up to 150 batched annotations. Needs `checks: write`. In `auto` mode, read-only fork tokens skip it cleanly.
- **Inline review comments.** Opt in with `inline-comments: true` on the composite actions or `inline_comments: true` on the reusable workflows. Comments carry a fixed `GoodHunch` header, anchor only to lines inside the PR diff (including 1-click GitHub suggestions when a PR renames a linked file or image), edit in place when scores change, and resolve through GraphQL or mark themselves resolved in place once fixed. Needs `pull-requests: write`.
- **Custom bot token.** Pass `github-token` with a fine-grained token or bot account PAT if you want a custom avatar on comments and statuses.

The reusable workflows read `job.workflow_repository` and `job.workflow_sha`. Those properties exist on github.com with runner 2.334.0 or later, and GitHub Enterprise Server doesn't have them. GitHub-hosted runners work as they are.

## docs-drift

Stage 1 runs on every pull request with no secrets, so it's safe for pull requests from forks. Save this as `.github/workflows/docs-drift.yml`.

```yaml
name: docs-drift
on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
permissions:
  contents: read
jobs:
  docs-drift:
    if: github.event.pull_request.draft == false
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: onlydole/goodhunch/actions/docs-drift-deterministic@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
```

The action writes the checklist to the job summary, prints annotations on the diff, and sets two outputs. `has_errors` is `true` when a deterministic check found an error, and `report_path` is the JSON report on the runner. The action's inputs are `repo`, `base`, `exclude`, `doc-globs`, `asset-parity`, `fail-on`, and `bun-version`, and the defaults fit the workflow above. `doc-globs` takes one glob per line, such as `site/**/*.html`, for docs outside `docs/`. `asset-parity` names a manifest of copied doc assets, which the action reads from a trusted base commit so a pull request can't edit or delete its own rules. On `pull_request` and `merge_group` events that commit is the event's base SHA. Other events have no base commit the pull request can't pick, because a pull request can make `HEAD` a merge commit whose `HEAD^1` it owns, so the action doesn't check parity there. When no trusted manifest is found, the report says parity wasn't checked and the check run is neutral. The reusable stage 2 workflow takes the same two settings as `doc_globs` and `asset_parity`.

Stage 2 adds the Jev checks. Save this as `.github/workflows/docs-drift-jev.yml` on your default branch.

```yaml
name: docs-drift jev
on:
  workflow_run:
    workflows: [docs-drift]
    types: [completed]
permissions: {}
jobs:
  jev:
    if: github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.conclusion == 'success'
    permissions:
      actions: read
      checks: write
      contents: write
      pull-requests: write
    uses: onlydole/goodhunch/.github/workflows/reusable-docs-drift-jev.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
    with:
      workflow_run_id: ${{ github.event.workflow_run.id }}
      head_sha: ${{ github.event.workflow_run.head_sha }}
    secrets:
      TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

The `workflows` list has to match the `name` of your stage 1 workflow. Stage 2 posts a check run named `docs-drift / jev` on the pull request head, with before and after screenshots and focus cards for any screenshot that changed.

The `contents: write` grant lets the keyless `publish` job commit those images to a hidden ref, `refs/goodhunch/runs/<run_id>`, so a public pull request can show them. The `pull-requests: write` grant is for the opt-in sticky comment, which a separate keyless job writes. GitHub checks every job in a reusable workflow against your grant before the run starts, even a job that will skip, so grant both even with the comment off. The `jev` job that holds the key still gets read-only contents.

| Input | Default | What it does |
| --- | --- | --- |
| `workflow_run_id` | required | The stage 1 run. The workflow rejects any ID other than the run that triggered it. |
| `head_sha` | required | The head commit of that run, as a full SHA. |
| `stage1_workflow_path` | `.github/workflows/docs-drift.yml` | The stage 1 file. The workflow skips runs of any other file. |
| `environment` | `docs-drift-jev` | The environment that holds the key. |
| `max_candidates` | `25` | The most docs sent to Jev for one pull request. |
| `low`, `high` | tool defaults | The two routing thresholds, each from 0 to 1. |
| `fail_on` | `never` | When the check run concludes as a failure. The values are `never`, `error`, and `flag`. |
| `exclude` | empty | One repo-relative path to ignore, such as a fixtures directory. |
| `sticky_comment` | `false` | Keeps one comment on the pull request with the same summary as the check run, edited in place on every run. |
| `inline_comments` | `false` | Posts deduplicated, fixed-template inline PR review comments on diff lines and resolves or marks fixed threads resolved. |
| `image_hosting` | `auto` | `auto` hosts screenshots on a run ref in a public repository and uploads a focus card artifact in a private one. `none` turns both off. |

The optional `attach_token` secret lets the sticky comment upload its focus cards as GitHub attachments, which shows them inline in a private repository. The comment then comes from that token's owner. The [docs-drift README](../packages/docs-drift/README.md#what-the-pull-request-shows) explains what the token grants and how to delete old run refs on a schedule.

Screenshot checks need fresh captures from stage 1. The [docs-drift README](../packages/docs-drift/README.md) explains how to upload them.

## sec-triage

Save this as `.github/workflows/sec-triage.yml`. The workflow triages an issue when the issue has the `security-report` label.

```yaml
name: sec-triage
on:
  issues:
    types: [opened, labeled]
permissions: {}
jobs:
  triage:
    if: >-
      (github.event.action == 'opened' && contains(github.event.issue.labels.*.name, 'security-report')) ||
      (github.event.action == 'labeled' && github.event.label.name == 'security-report')
    permissions:
      contents: read
      issues: write
    uses: onlydole/goodhunch/.github/workflows/reusable-sec-triage.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
    secrets:
      TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

The workflow adds one `sec-triage:<lane>` label and writes a maintainer summary to the job summary, with the lane, each cited code window and its scores, and next steps. That summary never goes to the issue. Triage fails closed. When the tool errors, times out, or has no key, the issue gets `sec-triage:escalate-deep-review` and the run fails, so a person looks at the report.

| Input | Default | What it does |
| --- | --- | --- |
| `environment` | `sec-triage` | The environment that holds the key. |
| `issue_number` | the event's issue | The issue to triage. Pass it from a `workflow_dispatch` input to triage on demand. |
| `report_path` | empty | A Markdown or JSON report tracked in your repository, which the workflow triages instead of an issue. |
| `post_comment` | `false` | Posts the fixed reproduction-request template when the lane is `request-repro-template`. |

Leave `post_comment` off until you trust the lanes. The template text is fixed, and the model never writes the comment.

## supply-chain

Save this as `.github/workflows/supply-chain.yml`. The workflow gates pull requests from Dependabot and Renovate on what the bump changes.

```yaml
name: supply-chain
on:
  pull_request:
    types: [opened, synchronize, reopened]
  pull_request_review:
    types: [submitted, dismissed]
permissions: {}
concurrency:
  group: supply-chain-${{ github.event.pull_request.number }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' }}
jobs:
  gate:
    permissions:
      contents: read
      pull-requests: write
    uses: onlydole/goodhunch/.github/workflows/reusable-supply-chain.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
    secrets:
      TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

The check is named `gate / Gate`. The check passes on `auto-merge-safe`, and on `human-review` once a maintainer approves the exact head commit. `block-and-escalate` always fails. Pull requests from other authors pass without running the gate. Keep both triggers, and never call this workflow from `pull_request_target`, which it refuses.

The job summary shows the decision, the rules that fired with links to the lines at the head commit, the files that changed inside each package, and what to do next. The `gate` job keeps a read-only token. The `pull-requests: write` grant is for the opt-in `comment` job, which holds no key, and GitHub checks that grant before the run even when the comment is off.

| Input | Default | What it does |
| --- | --- | --- |
| `bot_logins` | `dependabot[bot],renovate[bot]` | The authors the gate applies to. Add the login of a self-hosted Renovate app or account. |
| `maintainers` | empty | Logins that count as maintainers besides the repository owner, separated by commas. |
| `low`, `high` | tool defaults | The two routing thresholds, each from 0 to 1. |
| `timeout_ms` | tool default | The Jev request timeout in milliseconds. |
| `environment` | empty | An environment that holds the key. Empty uses the secret you pass. When set, an environment secret of the same name overrides the secret you pass. |
| `sticky_comment` | `false` | Keeps one comment on the pull request with the gate's summary, edited in place on every run. |
| `inline_comments` | `false` | Posts deduplicated, fixed-template inline PR review comments on flagged diff lines and resolves or marks fixed threads resolved. |

GitHub reads the caller file from the pull request's merge commit, so a pull request that edits it can change the check. Give `.github/workflows/supply-chain.yml` a code owner and require code owner review. The [supply-chain guide](../packages/supply-chain/docs/how-it-works.md) covers the approval rules.

A pull request from a person passes `gate / Gate` as `not-gated`, even when it edits a lockfile, a manifest, or a workflow. The job summary says so on every such run. Give `package.json`, your lockfiles, and `.github/workflows/` a code owner and require code owner review, so a person reviews those changes.

The reusable workflow never merges anything. Any automerge you add, whether GitHub auto-merge, Dependabot, or Renovate, needs a required review rule for bumps that change package code. A passing gate on such a bump rests on a low Jev score, and only a person should merge on that. The code owner rule above covers it, because every npm bump edits a lockfile. This repository's own `automerge` job goes further and only turns on auto-merge when the deterministic checks clear the bump with no help from Jev.

## Where the key lives

Every caller passes `TYPESAFE_API_KEY` by name. GitHub gives a reusable workflow only the secrets its caller passes, even when the secret lives in an environment, so keep that line in each snippet. Don't use `secrets: inherit`, which hands the called workflow every secret your repository has.

### docs-drift and sec-triage

For these two tools, a protected environment in your repository is the only source of the key.

1. Create an environment named `docs-drift-jev`, and another named `sec-triage`.
2. Limit the deployment branches of each environment to your default branch.
3. Save `TYPESAFE_API_KEY` as a secret of each environment.
4. Delete any repository-level or organization-level copy of the key.

The job that calls Jev names the environment, so the name you pass resolves to the environment's secret. An environment secret wins over a repository or organization secret of the same name. With no copy outside the environment, an environment that lacks the secret leaves the job with no key, and nothing falls back to a repository secret. Only that job names the environment, so only that job can read the key. A branch in your repository can edit a `pull_request` workflow and read repository secrets from it. The same branch can't read a secret in an environment that only deploys from the default branch.

Both reusable workflows set `deployment: false` on that job, so runs don't add deployment records to the environment. Wait timers, required reviewers, and deployment branch policies still apply. Custom deployment protection rules from a GitHub App need a deployment, so GitHub fails the job at once when the environment has one. Protect these environments with deployment branch policies or required reviewers instead.

### supply-chain

supply-chain runs on `pull_request`, so a default-branch environment can't serve it. Its key comes from the secret the caller passes. Dependabot runs only receive Dependabot secrets, so save the key as a Dependabot secret for Dependabot pull requests, and as an Actions secret for Renovate and for the review runs a person starts. Anyone with write access can read those secrets, so use a key with a low spending limit.

Setting the `environment` input changes which value wins. An environment secret named `TYPESAFE_API_KEY` overrides the secret the caller passes, and the passed secret applies only when the environment has none. Leave `environment` empty unless you mean to read the key from that environment.

### Without a key

Without a key, docs-drift logs a notice and keeps the stage 1 result. sec-triage and supply-chain fail closed and send the item to a person.

## What the tools send to api.typesafe.ai

Stage 1 of docs-drift sends nothing. The other jobs call `api.typesafe.ai` with structured requests. No tool sends your whole repository.

| Tool | Sent | Stays on the runner |
| --- | --- | --- |
| docs-drift, stage 2 | For each candidate doc, the matched Markdown sections and structured records of the change. For up to 25 changed screenshots, the stored image and the fresh capture. | Docs with no matched section, the raw diff, screenshots whose pixels match, and screenshots past the first 25 changed ones or past the 400 million pixel comparison budget, which the report lists as `over-limit`. |
| sec-triage | The report's title, summary, reproduction, and observed output, the out-of-scope items from `SECURITY.md`, and the code windows the report cites. | Code the report doesn't cite, and the rest of the repository. |
| supply-chain | Structured facts about the bump and up to 120,000 characters of diff hunks from the pull request, the bumped package tarballs, and verified Action source diffs. | Benign lockfile hunks, and hunks past the budget, which send the pull request to a person. |

Reports, pull requests, and docs can include text you don't control, and that text is part of what the tools send.

## Protect the required checks

A required check matches by name. A pull request that adds or edits a workflow can run a job named `docs-drift / jev` or `gate / Gate`, or post a check run with that name, and GitHub counts the result toward the rule. Close that gap in one of two ways.

- Run the callers as organization ruleset required workflows. The workflow then comes from a central repository that no pull request can edit. Required workflows don't run on `pull_request_review`, so the supply-chain approval path needs its own setup there.
- Post the check with a GitHub App token, and set the required check's expected source to that app in the ruleset. A job token in a pull request can't post as the app.

Either way, give `.github/workflows/` a code owner and require code owner review, so a pull request that adds or changes a workflow waits for a person.

Each job that holds the key waits in one queue per repository, and up to 100 runs can wait at once. GitHub cancels or rejects a run that arrives while the queue is full. That run's check reports as cancelled or never reports at all, so a required check on that pull request stays pending or fails, and the pull request can't merge. Nothing retries it. Once the queue has room, rerun the cancelled workflow run from the Actions tab or with `gh run rerun <run-id>`, or push a new commit to the pull request.

## Roll out in shadow mode

Start with every result visible and nothing required. Tighten one step at a time.

1. Add docs-drift stage 1 with `fail-on: never`. Stage 1 needs no key and no settings.
2. Create the environments, add the key, and add stage 2 with `fail_on: never`. The check run stays neutral or green and never blocks a merge.
3. Add sec-triage with `post_comment: false`. The workflow only labels issues, and a maintainer still reads each one.
4. Add supply-chain and leave the `gate / Gate` check out of your required checks. Compare the gate's decisions with your own reviews before you rely on them.
5. Replay each tool on your own history before you enforce anything. Each package README shows the `replay` command and the numbers it reports.
6. Turn on enforcement last. Set `fail_on: error`, then `fail_on: flag`, and mark the docs-drift checks as required. Mark `gate / Gate` as required, and require branches to be up to date before merging. Set `post_comment: true` when the reproduction requests read right.

To go back to shadow mode, remove the required checks and set the inputs back to their defaults.
