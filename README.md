# GoodHunch

Maintainers built open source because they love making great software, and right now too many of them spend their evenings sorting through AI-generated security reports, unreviewed dependency bumps, and pull requests that left the docs behind. You shouldn't have to absorb that flood bare-handed, and you shouldn't have to pay a SaaS subscription or hand your PR threads over to chatty bots just to keep up.

`GoodHunch` is a set of small, deterministic-first GitHub tools you can run, inspect, and trust, so you can spend your time back on the project itself. Plain code runs every check it can prove on its own. When a call still needs judgment, each tool asks TypeSafe AI's Jev a handful of narrow yes-or-no questions in parallel and gets back probabilities and bounding boxes instead of prose. At $0.042 per million input tokens with free output, running all three checks across 364 real pull requests and security advisories from 12 open source projects cost eleven cents total.

None of these tools posts model-written comments to a GitHub thread. Every run writes structured JSON, fixed Markdown checklists, commit statuses, named check runs with annotations, opt-in deduplicated inline review comments, and annotated screenshots. Everything runs inside GitHub Actions with no GitHub App to install.

## What the three tools handle

| Package | What it takes off your plate | How Jev helps | On unseen open source repos |
| --- | --- | --- | --- |
| [`@goodhunch/docs-drift`](packages/docs-drift) | Pull requests that rename a CLI flag, change a default, or shift a UI button without updating `README.md`, `AGENTS.md`, or embedded screenshots | `noul` checks over matched doc sections plus `box` localization over changed screenshots | Across 200 PRs from Vite, uv, GitHub CLI, FastAPI, Trivy, Biome, Prometheus, and pnpm, 194 drew no Jev flag and 191 drew no flag, review, or deterministic finding, with 0 CLI errors and 0 fail-opens, for $0.0062 total. Live Chrome captures localized button renames, layout shifts, clipped text, and low contrast for $0.0024. |
| [`@goodhunch/sec-triage`](packages/sec-triage) | Security reports that cite files, lines, or functions your repository doesn't have, mixed in with real bugs you can't afford to miss | `noul` questions over small code windows from your source files | Across 42 published advisories from Hono, Fastify, Traefik, Vite, Prometheus, and Trivy, sec-triage bounced 0 genuine advisories, placed 95 of 96 code windows on product code, and fast-tracked a Hono CSRF bug in 144 ms for $0.0084 total. |
| [`@goodhunch/supply-chain`](packages/supply-chain) | Dependabot, Renovate, and GitHub Action bumps that look routine in the PR list but change what installed code does | `noul` questions over filtered package tarball diffs and verified Action source diffs | Stopped all 12 of 12 sanitized historical supply-chain attacks live with 0 auto-merges. Across 122 unseen bot PRs from Vitest, Vite, Biome, Prometheus, and GitHub CLI, Jev cleared 72 of 84 scored PRs for $0.1000 total. |
| [`@goodhunch/core`](packages/core) | The shared runner, two-threshold router, fail-open and fail-closed guards, shadow replay scorer, and leave-one-out hunk ablation | Shared across all three tools | |

Open [`docs/index.html`](docs/index.html) (or visit [onlydole.dev/goodhunch](https://onlydole.dev/goodhunch/)) for the interactive UI drift comparison, supply-chain X-ray diff, security triage walkthrough, and 364-item measured cost receipt. Read [`eval/README.md`](eval/README.md) and [`eval/scale/README.md`](eval/scale/README.md) for the raw numbers, the catches, and every edge case we hit along the way.

## Visual drift in action

Running `@goodhunch/docs-drift` live on `jev-1.14.0` against headless Chrome captures of a dashboard catches a renamed primary button (`p = 0.99`), a layout shift (`p = 1.00`), clipped button text (`p = 0.98`), and low-contrast labels (`p = 0.97`). The unchanged control screen matches by byte hash and skips Jev at $0.00.

| Renamed button (`p = 0.99`) | Clipped button and contrast regression (`p = 0.98`, `p = 0.97`) |
| --- | --- |
| ![Live Jev overlay on renamed settings buttons](docs/assets/docs__img__cluster-settings.annotated.png) | ![Live Jev overlay on clipped button and low-contrast labels](docs/assets/docs__img__deploy-form.annotated.png) |

## How every tool makes a decision

```mermaid
flowchart LR
  A[PR, report, or bump] --> B[Deterministic checks]
  B -->|certain answer| E[Decision]
  B --> C[One Jev call with typed questions]
  C --> D{Two-threshold router}
  D -->|below low| E1[clear]
  D -->|between| E2[a person reviews]
  D -->|at or above high| E3[flag]
  C -->|error or timeout| F[fail closed or fail open, by domain]
```

1. **Plain code runs first.** File existence, symbol lookup, line bounds, lockfile integrity, workflow YAML parsing, and pixel diffs all run before any network call. When plain code proves the outcome, the tool skips Jev completely.
2. **Jev answers small typed questions in one parallel call.** Instead of asking a language model for an essay, each tool sends structured JSON and asks observable yes-or-no questions, such as whether a patch adds an outbound network call or whether a doc section still recommends a removed flag.
3. **Two thresholds split every score three ways.** Scores below `low` clear, scores at or above `high` flag, and anything in the middle goes straight to a human.
4. **Every domain picks an explicit failure mode.** Security triage and dependency gating fail closed, so a timeout, HTTP error, or missing key always sends the item to a person. Docs drift is advisory, so a model error fails open and logs the reason.
5. **Shadow replay comes before enforcement.** Every tool replays labeled history offline or live and reports precision, recall, Brier score, tie collapse, and cost, so you can tune thresholds before any check blocks a merge.

## Try it locally in a minute

You need [Bun](https://bun.sh). CI pins Bun 1.4.4.

```sh
bun install
bun run typecheck
bun test
bun run demo
```

`bun run demo` runs all three tools end to end in offline stub mode and saves annotated UI overlays, deterministic checklists, and leave-one-out X-ray output to `demo/out/`. Pass `--live` or run `bun run demo:live` with `TYPESAFE_API_KEY` set to run the exact same checks against `api.typesafe.ai`. Every demo case clears old output first, checks that the new JSON agrees with the tool's exit code, and exits nonzero with stderr if a tool crashes, fails closed, or fails open in live mode.

Each tool also ships its own labeled fixtures so you can run full replays with no API key.

```sh
bun packages/docs-drift/src/cli.ts replay --stub
bun packages/sec-triage/src/cli.ts replay --stub --format summary
bun packages/supply-chain/src/cli.ts replay --stub --markdown
bun packages/supply-chain/src/cli.ts replay --stub --fixtures packages/supply-chain/fixtures/historical --markdown
```

The first command replays 13 fixture pull requests through text and screenshot checks. The second triages 12 fixture security reports against a sample server. The third runs 14 dependency pull requests through the behavioral gate, and the fourth replays 12 sanitized historical supply-chain incidents covering `event-stream`, `ua-parser-js`, `coa`/`rc`, `node-ipc`, `lottie-player`, `xrpl`, `tj-actions`, and `reviewdog`. Stub mode swaps Jev for plain-code heuristics and labels every result with a stub model name, so treat stub scores as a plumbing check.

Set `TYPESAFE_API_KEY` and drop `--stub`, or pass `--live` to `supply-chain`, to run those exact replays against live Jev. Live commands exit with an error when the key is missing and never fall back to stub answers.

## Use it

GoodHunch ships as one repository with one GitHub Marketplace action, three sub-path composite actions, and four reusable workflows. Pin each by a full commit SHA with the version in a comment. Every target below pins the `v1.1.0` release commit.

| What | Runs | Needs the key | `uses` line |
| --- | --- | --- | --- |
| [GoodHunch docs-drift check](https://github.com/marketplace/actions/goodhunch-docs-drift-check), the Marketplace listing | docs-drift as a step, with optional Jev, commit status, check run, and inline review comments | Optional | `onlydole/goodhunch@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0` |
| docs-drift deterministic, a sub-path action | Strict secretless stage 1 check as a step | No | `onlydole/goodhunch/actions/docs-drift-deterministic@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0` |
| supply-chain, a sub-path action | Behavioral dependency gate as a step, with commit status, check run, and opt-in inline review comments | Optional (fails closed without it) | `onlydole/goodhunch/actions/supply-chain@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0` |
| sec-triage, a sub-path action | Security report triage and labeling as a step | Optional (fails closed without it) | `onlydole/goodhunch/actions/sec-triage@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0` |
| docs-drift stage 2, a reusable workflow | Fork-isolated Jev text and screenshot checks as a job | Yes | `onlydole/goodhunch/.github/workflows/reusable-docs-drift-jev.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0` |
| docs-drift prune, a reusable workflow | Deletes old screenshot run refs as a job | No | `onlydole/goodhunch/.github/workflows/reusable-docs-drift-prune.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0` |
| sec-triage, a reusable workflow | Fork-isolated security report triage as a job | Yes | `onlydole/goodhunch/.github/workflows/reusable-sec-triage.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0` |
| supply-chain, a reusable workflow | Fork-isolated dependency bot gate as a job | Yes | `onlydole/goodhunch/.github/workflows/reusable-supply-chain.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0` |

Use the composite actions when you want a single workflow file with commit statuses (`goodhunch/docs-drift`, `goodhunch/supply-chain`), named check runs (`GoodHunch / docs-drift`, `GoodHunch / supply-chain`), and opt-in inline PR review comments that deduplicate and mark fixed threads resolved. Use the reusable workflows on public repositories that accept untrusted fork pull requests and need a protected default-branch environment to hold `TYPESAFE_API_KEY`. The calling job has to grant every permission a reusable workflow's jobs ask for, even for a job that skips, or the run ends in `startup_failure`. docs-drift stage 2 needs `actions: read`, `checks: write`, `contents: write`, and `pull-requests: write`. sec-triage needs `contents: read` and `issues: write`. supply-chain needs `contents: read` and `pull-requests: write`. The prune workflow needs `contents: write`.

No GitHub App is required. With `GITHUB_TOKEN`, GitHub always stamps `github-actions[bot]` as the comment author, so GoodHunch identifies itself through its commit status context, named check run, and fixed `GoodHunch` comment header. Teams that want a custom avatar can pass a bot token via `github-token`.

The smallest setup runs the Marketplace action on every pull request with no key. Add `checks: write` and `statuses: write` to publish named check runs and commit statuses, and `pull-requests: write` for inline review comments or a sticky summary comment.

```yaml
name: docs-drift
on:
  pull_request:
permissions:
  contents: read
jobs:
  docs-drift:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: onlydole/goodhunch@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
```

## Drop the checks into your own repository

You can add any of the three checks to `.github/workflows/` using the composite actions and reusable workflows in [`actions/README.md`](actions/README.md). Each reusable workflow checks out tool code at the immutable commit SHA you pin via `job.workflow_repository` and `job.workflow_sha`, avoids `secrets: inherit`, isolates PR-controlled code from API secrets, and passes `zizmor` and `shellcheck` with zero findings.

## Why you can trust the numbers

Offline tests run against deterministic stubs and real fixture sets, and CI runs the full suite plus all three stub replays on every pull request. Live API tests skip automatically when `TYPESAFE_API_KEY` is unset. Each package also includes a `smoke` command that sends real requests to `api.typesafe.ai` and prints the model, request ID, latency, and token usage the API returned.

The docs-drift and sec-triage workflows read `TYPESAFE_API_KEY` from GitHub environments restricted to the default branch, so a pull request that edits a workflow file can't touch the key.

`@typesafe-ai/sdk` 0.7.0 fails every response on Bun with `TypeError: Body already used`. `@goodhunch/core` buffers each response body once before handing it to the SDK, and `packages/core/test/live-runner.test.ts` covers that workaround against a local HTTP server. The upstream issue is [typesafe-ai/typesafe-sdk-js#20](https://github.com/typesafe-ai/typesafe-sdk-js/issues/20).

## Repository layout

```text
packages/core          shared Jev runner, two-threshold routing, replay scoring, and xray ablation
packages/docs-drift    docs and screenshot drift checks for pull requests
packages/sec-triage    security report triage
packages/supply-chain  behavioral dependency gate and 12-case historical incident suite
action.yml             the GitHub Marketplace action, which runs the secretless docs-drift check
actions/               composite actions and the GitHub Actions adoption guide
demo/                  local demo runner and headless Chrome screenshot generator
docs/                  interactive web page and annotated UI overlays
eval/                  live Jev evaluation results and unseen-repo scale runners
.github/workflows      CI, repo checks, and reusable workflow_call workflows
```

## License

MIT
