# Adopt the goodhunch tools in your repository

This guide adds docs-drift, sec-triage, and supply-chain to any open source repository on github.com. docs-drift takes two short workflow files, and the other tools take one each. You don't copy any tool code, because every workflow calls an action or a reusable workflow from `onlydole/goodhunch` at a commit you pin.

| Tool | You add | It calls | Needs the key |
| --- | --- | --- | --- |
| docs-drift, stage 1 | `.github/workflows/docs-drift.yml` | `actions/docs-drift-deterministic` | No |
| docs-drift, stage 2 | `.github/workflows/docs-drift-jev.yml` | `reusable-docs-drift-jev.yml` | Yes |
| sec-triage | `.github/workflows/sec-triage.yml` | `reusable-sec-triage.yml` | Yes |
| supply-chain | `.github/workflows/supply-chain.yml` | `reusable-supply-chain.yml` | Yes |

None of these workflows posts model-generated prose. The workflows write job summaries, labels, check runs, and annotations from fixed templates.

## Before you start

Pick the goodhunch commit you want to run and copy its full 40-character SHA.

```sh
git ls-remote https://github.com/onlydole/goodhunch refs/heads/main
```

Replace `<SHA>` in every snippet below with that value. A tag or a branch name can move, and a full SHA can't. The reusable workflows check out the tool from the same commit you pin, so one SHA pins both the workflow and the code that runs next to your key.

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
      - uses: onlydole/goodhunch/actions/docs-drift-deterministic@<SHA>
```

The action writes the checklist to the job summary, prints annotations on the diff, and sets two outputs. `has_errors` is `true` when a deterministic check found an error, and `report_path` is the JSON report on the runner. The action's inputs are `repo`, `base`, `exclude`, `fail-on`, and `bun-version`, and the defaults fit the workflow above.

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
      contents: read
      pull-requests: read
    uses: onlydole/goodhunch/.github/workflows/reusable-docs-drift-jev.yml@<SHA>
    with:
      workflow_run_id: ${{ github.event.workflow_run.id }}
      head_sha: ${{ github.event.workflow_run.head_sha }}
    secrets:
      TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

The `workflows` list has to match the `name` of your stage 1 workflow. Stage 2 posts a check run named `docs-drift / jev` on the pull request head.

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
    uses: onlydole/goodhunch/.github/workflows/reusable-sec-triage.yml@<SHA>
    secrets:
      TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

The workflow adds one `sec-triage:<lane>` label and writes a job summary. Triage fails closed. When the tool errors, times out, or has no key, the issue gets `sec-triage:escalate-deep-review` and the run fails, so a person looks at the report.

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
      pull-requests: read
    uses: onlydole/goodhunch/.github/workflows/reusable-supply-chain.yml@<SHA>
    secrets:
      TYPESAFE_API_KEY: ${{ secrets.TYPESAFE_API_KEY }}
```

The check is named `gate / Gate`. The check passes on `auto-merge-safe`, and on `human-review` once a maintainer approves the exact head commit. `block-and-escalate` always fails. Pull requests from other authors pass without running the gate. Keep both triggers, and never call this workflow from `pull_request_target`, which it refuses.

| Input | Default | What it does |
| --- | --- | --- |
| `bot_logins` | `dependabot[bot],renovate[bot]` | The authors the gate applies to. Add the login of a self-hosted Renovate app or account. |
| `maintainers` | empty | Logins that count as maintainers besides the repository owner, separated by commas. |
| `low`, `high` | tool defaults | The two routing thresholds, each from 0 to 1. |
| `timeout_ms` | tool default | The Jev request timeout in milliseconds. |
| `environment` | empty | An environment that holds the key. Empty uses the secret you pass. When set, an environment secret of the same name overrides the secret you pass. |

GitHub reads the caller file from the pull request's merge commit, so a pull request that edits it can change the check. Give `.github/workflows/supply-chain.yml` a code owner and require code owner review. The [supply-chain guide](../packages/supply-chain/docs/how-it-works.md) covers the approval rules.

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
| docs-drift, stage 2 | For each candidate doc, the matched Markdown sections and structured records of the change. For each changed screenshot, the stored image and the fresh capture. | Docs with no matched section, the raw diff, and screenshots whose pixels match. |
| sec-triage | The report's title, summary, reproduction, and observed output, the out-of-scope items from `SECURITY.md`, and the code windows the report cites. | Code the report doesn't cite, and the rest of the repository. |
| supply-chain | Structured facts about the bump and up to 120,000 characters of diff hunks from the pull request, the bumped package tarballs, and verified Action source diffs. | Benign lockfile hunks, and hunks past the budget, which send the pull request to a person. |

Reports, pull requests, and docs can include text you don't control, and that text is part of what the tools send.

## Roll out in shadow mode

Start with every result visible and nothing required. Tighten one step at a time.

1. Add docs-drift stage 1 with `fail-on: never`. Stage 1 needs no key and no settings.
2. Create the environments, add the key, and add stage 2 with `fail_on: never`. The check run stays neutral or green and never blocks a merge.
3. Add sec-triage with `post_comment: false`. The workflow only labels issues, and a maintainer still reads each one.
4. Add supply-chain and leave the `gate / Gate` check out of your required checks. Compare the gate's decisions with your own reviews before you rely on them.
5. Replay each tool on your own history before you enforce anything. Each package README shows the `replay` command and the numbers it reports.
6. Turn on enforcement last. Set `fail_on: error`, then `fail_on: flag`, and mark the docs-drift checks as required. Mark `gate / Gate` as required, and require branches to be up to date before merging. Set `post_comment: true` when the reproduction requests read right.

To go back to shadow mode, remove the required checks and set the inputs back to their defaults.
