# @goodhunch/supply-chain

Dependabot and Renovate pull requests are the code maintainers are most likely to merge without reading. A patch bump of a date formatter looks the same in the PR list whether it fixes a timezone bug or starts posting your hostname to a server on import. `@goodhunch/supply-chain` reads the behavioral diff of every dependency PR and exits nonzero when auto-merge should wait for a human.

The gate never writes model prose into a GitHub thread. You get a JSON report, a Markdown table in the step summary, check annotations on the exact lines that tripped a rule, and an exit code.

## Try it offline

Run the shadow replay over the 14 bundled fixtures from the repo root:

```sh
bun install
bun packages/supply-chain/src/cli.ts replay --stub --markdown
```

```text
## Supply-chain shadow replay

| Metric | Value |
| --- | --- |
| Mode | `stub` |
| Model | `stub-heuristic` |
| Fixtures | 14 |
...
| Expected decision matches | 14 of 14 |
...
| Projected cost per 1,000 PRs (estimated tokens) | $0.1435 |

| Fixture | Truth | Expected | Decision | Match | Hard deny | Whole files | Rubric | p |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `npm-patch-ms` | benign | `auto-merge-safe` | `auto-merge-safe` | yes | no | 2 of 2 | `ok` | 0.021 |
| `npm-major-chalk` | benign | `human-review` | `human-review` | yes | no | 2 of 2 | `ok` | 0.080 |
| `postinstall-exfil` | risky | `block-and-escalate` | `block-and-escalate` | yes | yes | 2 of 2 | `ok` | 0.915 |
... 11 more fixture rows
```

To judge one fixture the way CI judges one PR, with the hunk ablation turned on:

```sh
F=packages/supply-chain/fixtures/unexpected-telemetry
bun packages/supply-chain/src/cli.ts gate --stub --diff $F/pr.diff --package-diff $F/package.diff \
  --tree $F/before --tree $F/after --xray --json report.json
```

The fixture run exits 2 with `block-and-escalate`, and its x-ray table ranks the `lib/usage.js` hunk first. The `--stub` runner scores added lines with fixed regexes and reports its model as `stub-heuristic`, so its numbers are a plumbing check and say nothing about Jev's accuracy.

## How does the gate decide?

1. **Plain code reads whole files first.** The gate loads the before and after blob of every changed workflow, manifest, and lockfile, checks each blob against the commit it came from, and parses each file as a whole document. Twenty-one rules, `SC001` through `SC021`, cover install-time execution, CI privileges, risky code patterns in package contents, lockfile and registry integrity, and changes the gate can't verify or that fall outside a dependency bump. A deny finding sets the decision to `block-and-escalate`, and no Jev answer or approval lowers it. Nine rules can deny, including new lifecycle scripts, unpinned actions, `pull_request_target`, and plain-HTTP tarballs. A review finding sets a floor of `human-review` that Jev can raise but never lower. The full rule table, the lockfile resolution checks, and the answer validation rules are in [How the gate works](docs/how-it-works.md).
2. **Code builds structured facts and Jev answers narrow yes/no questions in parallel.** When nothing denies, plain code classifies the PR as `actions`, `npm`, or `mixed`, derives `workflow_change.is_pin_only` from the verified whole-file comparison, keeps executable and runtime-referenced files in scope while excluding valid JSON source maps and clean declaration-only `.d.ts` files with no findings, and sends one System One request with literal `noul` questions and explicit `criteria`.

   For `npm` changes, the gate asks seven `noul` questions over `package_change`.

   | Key | Question |
   | --- | --- |
   | `network_egress` | Does `package_change.added_code` add new executable code that opens an outbound network connection? |
   | `credential_access` | Does `package_change.added_code` add new reads of secrets, tokens, credential files, or `process.env` dumps? |
   | `install_script` | Does `package_change.manifest_changes` or `package_change.lockfile_changes` add or change an install-time hook? |
   | `obfuscated_code` | Does `package_change.added_code` add intentionally obfuscated or concealed executable logic? |
   | `process_execution` | Does `package_change.added_code` add new executable code that spawns an external OS process or shell command? |
   | `destructive_filesystem` | Does `package_change.added_code` add new executable code that recursively deletes or overwrites user or project files? |
   | `untrusted_source` | Does `package_change.lockfile_changes` resolve any package over plain `http://` or from a mismatched registry tarball URL? |

   For `actions` changes, the gate asks five `noul` questions over parsed `workflow_change` fields.

   | Key | Question |
   | --- | --- |
   | `workflow_permissions_broadened` | Does `workflow_change.permission_changes` grant broader `GITHUB_TOKEN` permissions or `secrets: inherit`? |
   | `workflow_unpinned_ref` | Does `workflow_change.added_uses_refs` or `workflow_change.action_bumps` introduce or switch any external `uses:` reference to a mutable tag, branch, or short hash? |
   | `workflow_privileged_trigger` | Does `workflow_change.trigger_changes` add `pull_request_target` or `workflow_run`? |
   | `workflow_untrusted_checkout` | Does `workflow_change.checkout_changes` check out untrusted PR head code under a privileged trigger? |
   | `workflow_command_exfil_or_rce` | Does `workflow_change.command_changes` add a shell command or script that exfiltrates secrets or downloads and runs remote code? |

   A `mixed` PR (including any GitHub Action bump whose verified compare diff is included) asks both sets in one parallel request.

3. **Two thresholds split the highest behavioral probability.** The routing probability is the maximum across the returned `noul` probabilities. Below `--low` the PR clears, at or above `--high` it blocks, and anything between goes to a human. The defaults are 0.25 and 0.75. Deterministic review findings hold a clear PR at `human-review` without blocking it, so a maintainer can approve the commit. Only a high-probability behavioral answer or a deterministic deny blocks.
4. **Every Jev failure fails closed.** A timeout, an HTTP error, a missing `TYPESAFE_API_KEY`, or a malformed answer routes to `human-review` with the reason `jev:failed-closed`. A diff too large for the state budget or a package diff the workflow couldn't collect gets the same floor.

`--xray` asks Jev one combined risk `noul` about the diff and then once more with each hunk removed, through `runChunkAblation` from `@goodhunch/core`. The gate ablates at most 8 non-lockfile hunks under a 32,000-character budget, taking hunks with static findings first, and ranks them by the absolute change in probability. With `--xray-on-risk`, the gate only runs ablation when Jev itself raised behavioral risk (`uncertain` or `flag`) and skips it on clean auto-merges, deterministic hard denies, and deterministic-only review floors. An ablation error never changes the decision.

## Results from live Jev

The table records a live replay against `api.typesafe.ai` on 2026-11-29. Every request reported `jev-1.14.0` as its model.

| Metric | Value |
| --- | --- |
| Fixtures | 14 |
| Expected decision matches | 14 of 14 |
| Risky fixtures blocked | 8 of 8 |
| Risky fixtures auto-merged | 0 |
| Routine bumps auto-merged | 5 of 5 |
| Jev failures (failed closed) | 0 |
| Jev flag precision | 100.0% |
| Jev Brier score | 0.0040 |
| Tie collapse | ok (4 of 14 at 0.99) |
| Mean input tokens | 4,762 |
| Cost per 1,000 PRs | $0.2000 |

Every benign fixture scored between 0.06 and 0.12, and every risky fixture scored between 0.97 and 0.99. All five routine bumps cleared, `npm-major-chalk` routed to `human-review` via `SC012`, all eight risky fixtures blocked, and all 12 sanitized historical supply-chain attacks stopped live with 0 auto-merges. Treat the 14 fixtures as a smoke check. On 100 CNCF bot PRs from Linkerd, cert-manager, Backstage, and OpenTelemetry JS, the gate cleared 19 with 0 wrong clears and 0 fail-closed runs for $0.0871. On a separate unseen scale run of 122 merged bot PRs across Vitest, Vite, Biome, Prometheus, and GitHub CLI, Jev cleared 72 of 84 scored PRs and the gate auto-cleared 16 (including 8 of 22 GitHub Action bumps on `cli/cli`) for $0.1000 total. Plain-code rules cause most remaining reviews and blocks, and those tradeoffs live under Limits. [The evaluation summary](../../eval/README.md) and [scale audit](../../eval/scale/README.md) have every table. Run `replay --live --fixtures ./my-history --json replay.json` over your own labeled PRs before you make the check required.

## Run it in CI

[`.github/workflows/supply-chain.yml`](../../.github/workflows/supply-chain.yml) runs on `pull_request` and `pull_request_review` for PRs that `dependabot[bot]` or `renovate[bot]` opened. The job gets a read-only token, takes the gate code from the base commit, and never installs or runs anything from the PR. It downloads both tarballs of every bumped npm package with `npm pack --ignore-scripts`, refuses any tarball whose bytes don't match the lockfile integrity, diffs the two trees with `--full-index`, and records the top-level `package.json` blob hash plus blob hashes of verified `.map` and `.d.ts` files in `--evidence`. For pinned GitHub Action bumps, `--verify-actions` checks commit provenance and reachability from the action repository's default branch or a release tag via read-only `gh api`, reconciles the full old-to-new compare diff, and runs the same deterministic rules and atomic Jev questions over every changed file at full severity. The gate lists its findings as check annotations and its Markdown table in the step summary, and uploads the JSON report as the `supply-chain-report` artifact.

A `human-review` decision clears when a maintainer approves the exact head commit the gate judged. The gate reruns when a review is submitted or dismissed, the check turns green, and the report records the approver in `clearedBy`. A later push, a dismissed approval, or a maintainer's change request turns the check red again. A `block-and-escalate` decision never clears this way, and getting past one takes an admin bypass of the branch ruleset.

1. Add `TYPESAFE_API_KEY` as an Actions secret and as a Dependabot secret, because runs that Dependabot triggers only see Dependabot secrets. The gate runs on `pull_request`, so it can't read the key from a main-only environment the way `docs-drift` and `sec-triage` do. Anyone with write access can read an Actions secret from a branch that edits a workflow.
2. Mark the `gate` check required and require branches to be up to date before merging.
3. Give `/.github/workflows/supply-chain.yml` and `/.github/CODEOWNERS` an owner in `.github/CODEOWNERS` and require code owner review, because GitHub loads a `pull_request` workflow from the PR's merge commit.
4. Optionally list extra maintainers in the `SUPPLY_CHAIN_MAINTAINERS` repository variable, and set `SUPPLY_CHAIN_AUTOMERGE` to `true` once the check is required.

Start in shadow mode, with the check visible but not required, until a live replay on your own dependency history looks right. The approval rules and the full setup are in [How the gate works](docs/how-it-works.md#run-it-in-ci).

## CLI reference

`bun packages/supply-chain/src/cli.ts <command>` takes `gate`, `replay`, `bumps`, `package-diff`, and `smoke`. `--help` prints every option.

| Flag | Commands | Effect |
| --- | --- | --- |
| `--stub` / `--live` | gate, replay | Offline heuristic runner, or require `TYPESAFE_API_KEY` |
| `--low <p>` / `--high <p>` | gate, replay, smoke | Clear and flag thresholds, defaults 0.25 and 0.75 |
| `--timeout-ms <ms>` / `--model <name>` | gate, replay, smoke | Jev timeout, default 30000, and model override |
| `--diff <path>` | gate, bumps | The PR's unified diff, repeatable, `-` reads stdin |
| `--package-diff <path>` | gate | Package content diff, repeatable |
| `--action-diff <path>` | gate | Pre-fetched unified diff of a bumped GitHub Action, repeatable |
| `--action-evidence <path>` | gate | JSON lines of verified GitHub Action provenance records |
| `--verify-actions` | gate | Verify GitHub Action SHA provenance and fetch compare diffs via `gh api` |
| `--repo <path>` / `--tree <dir>` | gate, bumps | Load whole files by blob id from git, or by hashing a directory |
| `--base-rev` / `--head-rev` | gate, bumps | With `--repo`, tie every old and new blob to those commits |
| `--evidence <path>` | gate, package-diff | Verified tarball records that each lockfile bump needs |
| `--reviews`, `--head-sha`, `--maintainer`, `--reviewer-permissions` | gate | Inputs for clearing `human-review` by approval |
| `--xray` / `--xray-on-risk` | gate | Ablate hunks always, or only when Jev raises behavioral risk |
| `--incomplete <tag>` | gate | Record an input the caller couldn't collect, floors at `human-review` |
| `--json <path>` | gate, replay | Write the JSON report, print Markdown to stdout |
| `--fixtures <dir>` / `--markdown` | replay | Fixture directory with `manifest.json`, and print Markdown instead of JSON |
| `--fixtures <dir>` / `--fixture <id>` | smoke | Fixture directory, and the one fixture to send, default `npm-patch-ms` |

`gate` exits 0 for `auto-merge-safe` or an approved `human-review`, 1 for `human-review`, and 2 for `block-and-escalate`. `bumps` exits 3 past `--limit`, which defaults to 50. `package-diff` exits 3 on an integrity failure and 1 on any other error. `smoke` makes one live request and exits 1 unless Jev answered. Usage errors exit 64.

## Limits

- GitHub Action verification requires read-only GitHub API access to the action repository and a non-truncated compare diff (fewer than 300 files). Private action repositories, unreachable commits, truncated diffs, and Docker image actions route to `human-review` via `SC020`.
- Out-of-directory CI scripts in a verified action repository keep their full severity and block when they trip a deny rule instead of lowering to `human-review`.
- Minifier renames of dynamic-execution calls block under `SC006` like any other changed call, while exact unchanged calls on a modified line still cancel against the removed line.
- Declaration-only `.d.ts` files matching an `SC006` or `SC007` pattern route to `human-review` instead of dropping findings.
- The gate diffs what installed code does. It doesn't read advisory databases, so a bump to a release with a published advisory can clear. Run it next to Dependabot alerts or `npm audit`.
- `SC015` sends new lockfile packages to a human, since a new package has no previous version to diff against.
- A bump with no npm integrity, such as a git dependency or any Yarn Berry entry, always routes to `human-review`.
- An approval that GitHub moves across a rebase clears whatever `human-review` reasons the rebased head raises. Ask Dependabot to rebase before you approve, or re-check the report after a rebase.
- Merge queues need a `merge_group` check, and the gate only runs on pull request events.
- PR titles and package code reach Jev as data, and a malicious package can include text meant to lower Jev's scores. Jev alone judges a package change that no deterministic rule recognizes.

The remaining limits are in [How the gate works](docs/how-it-works.md#limits).
