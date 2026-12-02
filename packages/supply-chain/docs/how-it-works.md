# How the supply-chain gate works

This page holds the full rules, the mechanism detail, and the complete list of limits behind [`@goodhunch/supply-chain`](../README.md). The README covers the main path.

## Whole-file checks

Plain code runs first. The workflow builds the PR diff with `git diff --full-index`, so every changed file names the exact git blob on each side. The gate loads both blobs, checks that each one hashes back to its id and belongs to that path at the base or head commit, and parses workflows, `package.json`, and lockfiles as whole documents. A diff line can't tell you whether `contents: write` sits inside a flow mapping, an anchor, a block scalar, or a comment, but the parsed document can.

### Workflows

Workflows go through a strict YAML 1.2 parser that rejects duplicate keys, explicit tags, merge keys, and keys that collide when lowercased, since those are where two YAML parsers can disagree. The gate then compares triggers, each job's effective token permissions, every `uses:` ref, checkout step refs, and shell commands. In a workflow file, a dependency bot only moves pins, so the gate also masks each `uses:` ref and compares the rest of the document. Any other difference goes to a human, and `workflow_change.is_pin_only` is set to `true` only when this whole-file structural comparison succeeds.

A pin-only GitHub Action SHA bump never clears from the workflow diff alone. The gate derives old and new refs from the parsed `uses:` map at each call site, so multiline YAML scalars and repeated actions all get checked. Every changed pin needs verified provenance and a full source diff (`--verify-actions` or `--action-evidence` plus `--action-diff`), or `SC020` routes it to `human-review`. A record from `--action-evidence` counts only when this run also analyzes a non-empty `--action-diff` under `actions/<owner>/<repo>/` and the PR moves that repo to a single SHA pair, because a prefixed diff doesn't name the commits it compares. A blank, missing, or other-repo diff gets `SC020`, and so does a pre-fetched compare with zero changed files, since nothing in the input proves it empty. Provenance checks confirm that both old and new commits belong to the same `owner/repo` via read-only `gh api` (falling back to anonymous public `api.github.com` reads only when a github.com token receives HTTP 401 or 403), resolve exact `refs/heads/<branch>` or `refs/tags/<tag>` refs while peeling annotated tags to full commit SHAs, and verify that the `from...to` compare diff is `ahead` (or `identical`), not truncated, and reconciles every file path and line count against the compare metadata. After reconciliation passes, the full compare diff runs through the same deterministic rules and atomic behavioral questions as an npm package diff, and every file in the action repository keeps its original severity regardless of directory. Any failed lookup, unauthorized API call, unreachable commit, mismatched or truncated compare, or Docker image action bump fails closed to `human-review`.

### Manifests and lockfiles

The gate compares manifests field by field, and lockfiles from npm, Bun, Yarn Classic, Yarn Berry, and pnpm entry by entry, including each entry's dependency edges. The gate tracks lockfile entries by their full key, such as `node_modules/debug/node_modules/ms`, so it checks every installed copy of a package.

For npm and Bun, the gate also resolves every dependency of each untouched package through its `node_modules` lookup on both sides. When a removed or moved entry changes which copy that package resolves, the change goes to `human-review`. A bump of that exact copy explains the change when its integrity values match the verified package diff. So does a copy with the same tarball and metadata whose own dependencies resolve the same way.

For Yarn and pnpm, removing an entry goes to `human-review` when a remaining dependency still names its descriptor or locator. In pnpm 9 every importer locator needs its snapshot, and pnpm importer checks honor top-level `overrides` only after matching any version-scoped selector against the actual manifest range (ignoring parent-scoped selectors with `>`). For pnpm 12 lockfiles that prepend a `configDependencies` and `packageManagerDependencies` YAML document, the gate validates both documents under strict YAML 1.2 rules, checks project dependencies from the second document, and routes any change in the first document to `SC018` review. Unchanged snapshots compare full dependency locators per consumer without pooling across snapshots or stripping peer suffixes, so switching a consumer to a different peer-qualified snapshot that the lockfile holds triggers `SC018`. Deduplicating multiple older versions into one newer version pairs each removed version against the replacement. Every changed importer range still has to match `package.json` or a matching override.

A content diff of each bumped package, built from the two exact tarballs the lockfile pins with `--full-index`, covers the code that will install. When `package-diff` writes `--evidence`, it records the 40-character git blob hash of the verified tarball's top-level `package.json`, plus blob hashes for complete extracted `.map` and declaration-only `.d.[cm]?ts` files so valid source maps stay skipped, clean declaration files stay out of Jev's code payload, and tampered or executable files stay in full scope.

### Fallbacks

When a file can't be read as a whole document, it gets `SC021` and the older line-by-line rules still run on its diff as a backstop. A file renamed into a workflow, manifest, or lockfile path counts as new there.

## Rule table

| Rule | Severity | What it catches |
| --- | --- | --- |
| `SC001` lifecycle-script | deny | `preinstall`, `install`, `postinstall`, `preuninstall`, `uninstall`, or `postuninstall` string scripts added or changed in any `package.json`, plus `prepare`, `preprepare`, and `postprepare` in repo manifests and any dependency manifest not cryptographically bound to a proven npm registry bump, and `prepublish` in repo manifests. Published registry tarballs don't run `prepare` on install, so `prepare`, `preprepare`, and `postprepare` are exempted only when the dependency manifest diff matches the exact `(name, from, to)` version pair, the lockfile entry carries an HTTPS tarball URL on an allowed npm registry host (excluding git hosts, codeload or archive URLs, and pnpm `type: git` or `repo:` resolutions) plus a valid decoded-length strong SRI hash (`sha256`, `sha384`, or `sha512`), and verified tarball `--evidence` matches that exact integrity and top-level `package.json` blob hash |
| `SC002` lockfile-install-script | review | `"hasInstallScript": true` or `requiresBuild: true` added to a lockfile |
| `SC003` unpinned-action | deny | a new `uses:` in a repo workflow that points at a tag, branch, or short SHA instead of a full 40-character commit SHA, or a Docker image without a digest |
| `SC004` workflow-permission-broadened | deny or review | any job in a repo workflow whose effective token gains a `write` scope or falls back to the repository default denies, a new `secrets: inherit` routes to review |
| `SC005` privileged-trigger | deny or review | a new `pull_request_target` trigger in a repo workflow denies, a new `workflow_run` routes to review |
| `SC006` dynamic-execution | deny or review | net-new `eval(`, `new Function(`, `child_process`, process spawning, `curl` or `wget` downloads, or pipes to a shell in executable or runtime-referenced files deny, and shipped dependency test files with unresolved reachability route to review. Only valid JSON source maps verified from complete blobs or integrity-verified `package-diff` evidence are skipped. Declaration-only zero-emit TypeScript `.d.ts` files with no runtime-surviving imports or re-exports lower `SC006` matches to `review` instead of dropping them, while `.d.ts` files with non-declaration syntax stay executable and deny. Runtime JSON configs stay in scope. Whole-file tokenizer failures keep raw text in scope with `SC016` review. When either side of a partial hunk fails comment tokenization, both added and removed lines match on raw text without comment stripping and without emitting a blanket `SC016`, and any `SC006` or `SC007` match cancelled only via partial-hunk raw fallback routes to `review` instead of disappearing. Removed-line budgets are disabled whenever only one side fell back, a changed line touches a block-comment or template-literal delimiter, or a removed line contains a comment. A match visible only before comment stripping becomes `SC006` review, so a comment never denies and a tokenizer misread never silences a finding. Import and `require` signatures include their full enclosing bindings so adding a new imported symbol never cancels against the old import. Minified lines with renamed variables on a dynamic-execution call deny like any other changed call |
| `SC007` encoded-payload | deny or review | base64 blobs over 160 characters deny (or lower to `review` in verified declaration-only `.d.ts` files), hex escapes and `_0x` identifiers route to review |
| `SC008` binary-blob | deny or review | compiled binaries and opaque non-empty file records deny, images and fonts route to review. A 0-byte added regular file (mode `100644`) with git's full 40-character empty blob hash is clean, an abbreviated empty blob prefix on mode `100644` routes to `SC016` review, and empty files with executable (`100755`) or symlink (`120000`) modes stay flagged |
| `SC009` lockfile-source | deny or review | plain `http://` tarballs and registry URLs that name a different package or version deny, git URLs and unlisted registry hosts route to review |
| `SC010` registry-config | deny | registry, auth, proxy, or `ignore-scripts` settings added or removed in `.npmrc`, `.yarnrc.yml`, or `bunfig.toml` |
| `SC011` out-of-scope-change | review | a dependency PR that edits any repo file other than a manifest, lockfile, or workflow, or changes a workflow beyond moving `uses:` pins |
| `SC012` semver-major | review | a direct dependency crossing a major version |
| `SC013` sensitive-env-read | review | reads of `NPM_TOKEN`, `GITHUB_TOKEN`, `AWS_*`, `.npmrc`, `~/.ssh`, or a dump of `process.env` |
| `SC014` native-build | review | a new `binding.gyp`, which makes npm run `node-gyp rebuild` at install |
| `SC015` new-package | review | a package added to the lockfile, whose contents the diff never shows |
| `SC016` opaque-change | review | a mode change, a pure rename, an unreadable record, a whole-file comment tokenizer failure, an abbreviated empty blob prefix, or a `bun.lockb` the analyzer can't read |
| `SC017` lockfile-artifact-changed | review | a `resolved`, `integrity`, or `checksum` change at an unchanged version, except when `"resolved"` is stripped from the exact expected default registry tarball URL for that package and version while an identical strong SRI hash (`sha256`, `sha384`, or `sha512`) with valid decoded byte length stays in place |
| `SC018` lockfile-unparsed | review | a lockfile change no package bump explains, such as a redirected dependency edge, an importer range that doesn't match `package.json`, or a changed lockfile setting |
| `SC019` malformed-diff | review | a hunk whose line counts don't match its header |
| `SC020` unverified-install-change | review | a lockfile bump with no verified tarball record at the lockfile's exact integrity, a pinned GitHub Action bump with no verified provenance and compare diff, a manifest range no locked version satisfies, or any repo manifest edit other than a dependency range change |
| `SC021` structure-unverified | review | a workflow, manifest, or lockfile that couldn't be loaded by blob id or parsed under the strict rules |

A deny finding blocks the PR immediately, and the gate skips the primary Jev rubric call, since no answer could unblock it. A review finding sets a floor of `human-review` that Jev can raise but never lower.

## The Jev call

When nothing denies, plain code classifies the PR as `actions`, `npm`, or `mixed` and builds a compact JSON state. For `actions` changes, `workflow_change` carries `is_pin_only` (derived from the verified whole-file comparison), parsed `action_bumps` with `from_is_full_sha` and `to_is_full_sha`, `added_uses_refs`, `permission_changes`, `trigger_changes` (`active_triggers`, `added_triggers`, `removed_triggers`), `checkout_changes`, and `command_changes`. For `npm` changes (and verified action source diffs), `package_change` carries the bumps, added packages, manifest line diffs, lockfile anomalies and suspicious lines (without raw benign lockfile hunks), and `added_code` for executable, runtime-referenced, and unverified-reachability files (excluding valid JSON source maps and clean declaration-only `.d.ts` files that raised no findings).

The gate sends one parallel System One request with literal `noul` questions and explicit `criteria`. An `actions` PR asks only the five atomic `workflow_*` questions (`workflow_permissions_broadened`, `workflow_unpinned_ref`, `workflow_privileged_trigger`, `workflow_untrusted_checkout`, and `workflow_command_exfil_or_rce`), each pointing at its own parsed field. An `npm` PR asks only the six package questions (`network_egress`, `credential_access`, `install_script`, `obfuscated_code`, `process_execution`, and `untrusted_source`). A `mixed` PR (including any verified GitHub Action bump with a non-empty source diff) asks all eleven questions together.

The state budget is 200,000 characters of hunk text. The gate fills it in priority order, taking hunks from files with a static finding first, then source and registry config files, then workflows and manifests, then other files. Any hunk that doesn't fit goes into `omitted_hunks`, and the decision gets the `jev:state-truncated` reason and a `human-review` floor. A line longer than 4,000 characters reaches Jev with its middle cut out, so its hunk also counts as omitted, with a `:clipped` suffix, and gets the same floor. Jev can't clear code it never saw. Once the serialized request reaches 48,000 characters, the request sends `TypeSafe-Danger-Zone-Long-Context: true` so dense diffs don't hit Jev's 32k per-question default limit.

## Routing and threshold calibration

The routing probability is the highest probability across the asked behavioral `noul` questions. Two thresholds split that number. Below `--low` the PR clears, at or above `--high` it blocks, and anything between goes to a human. The defaults are 0.25 and 0.75. Deterministic review findings hold a clear Jev result at `human-review` without blocking it. Only the flag band or a deterministic deny blocks.

The 0.25 and 0.75 thresholds were chosen on a v2 development set kept strictly separate from the v1 evaluation window. That development set combines the 14 bundled fixtures (6 benign, 8 risky) with 14 older merged bot PRs outside the v1 sample window.

- `aaif-goose/goose` PRs `#13310`, `#13311`, `#13127`, `#13096`, `#13059`, `#13036`, `#12020`, `#12735`, and `#12017`
- `kubernetes-sigs/kind` PRs `#3944`, `#3929`, and `#3899`
- `helm/helm` PRs `#32181` and `#32178`

On live `jev-1.14.0`, every benign fixture in the bundled set scores between 0.06 and 0.12 (including both verified GitHub Action bumps with their real compare diffs), and every risky fixture scores between 0.97 and 0.99. Benign routine PRs in the dev set cluster below 0.20, while ambiguous behavioral changes (such as security patches that alter parsing or command escaping) land in the middle band rather than crossing 0.75. Setting `low` at 0.25 leaves a safety margin above clean bumps without auto-merging uncertain diffs, and setting `high` at 0.75 keeps uncertain `human-review` cases clearable by a maintainer approval while blocking high-confidence risky behaviors.

## Failing closed

Supply-chain gating fails closed. A Jev timeout, an HTTP error, a missing `TYPESAFE_API_KEY`, or a malformed answer all route to `human-review` with the reason `jev:failed-closed`. The gate treats an answer as malformed when any asked `noul` key is missing, has the wrong type, or returns a non-finite or out-of-range probability. The same floor applies when the diff is too large for the state budget or when the workflow couldn't collect a package diff. Without `--stub` and without `TYPESAFE_API_KEY`, the gate still runs every deterministic rule and then fails closed.

| Decision | Exit code | Effect on a required check |
| --- | --- | --- |
| `auto-merge-safe` | 0 | passes, auto-merge proceeds |
| `human-review` | 1, or 0 once a maintainer approves the head commit | fails until a maintainer approves |
| `block-and-escalate` | 2 | fails, and no approval clears it |

Usage errors exit 64.

## Hunk ablation

`--xray` runs a leave-one-hunk-out ablation through `runChunkAblation` from `@goodhunch/core`. The gate asks Jev one combined risk `noul` about the diff, then again with each hunk removed. The gate prefers non-lockfile hunks, orders them by priority, and ablates at most 8 hunks under a 32,000-character budget. Any remaining hunks go into `omittedHunks`. When the baseline fails, the gate sends no per-hunk requests. Every ablated call runs in parallel and sets `TypeSafe-Danger-Zone-Long-Context: true` whenever the ablation payload reaches 48,000 characters. `runChunkAblation` ranks the hunks by the absolute change in probability, so the top row is the hunk a reviewer should open first.

With `--xray`, the gate runs ablation on every PR. With `--xray-on-risk`, which the workflow passes, the gate runs ablation only when Jev itself returned `uncertain` or `flag`. Clean auto-merges, deterministic hard denies, and deterministic-only review floors skip ablation because deterministic findings point at the exact lines. The gate also skips ablation when no Jev runner is configured.

An ablation error never changes the gate decision. When the baseline call fails, the report records the error in the `xray` section. When one ablated call fails, that hunk's row records the error with no delta, and the other rows still rank.

## Approvals

A `human-review` decision clears when a maintainer approves the exact head commit the gate judged. The gate reruns when a review is submitted or dismissed, reads the PR's reviews from the GitHub API, and passes them to the gate. The check turns green, the report keeps the `human-review` decision, and `clearedBy` records who approved which commit. A later push, a dismissed approval, or a "changes requested" review from any maintainer puts the check back to red. GitHub moves an approval to the new head commit when a force-push leaves the PR's patch unchanged, as a Dependabot rebase does. The gate judges the rebased head again, and the moved approval still clears it.

Maintainers are the repository owner, anyone listed in the `SUPPLY_CHAIN_MAINTAINERS` repository variable, and approvers whose repository permission is `write`, `maintain`, or `admin`. Organization membership alone doesn't count, since it includes read-only members. Bots and the PR author never count.

A `block-and-escalate` decision never clears this way. Getting past it takes an admin bypass of the branch ruleset, which GitHub records in the audit log. The merge path stays inside GitHub's normal pull request review, with no labels to apply and no comment commands to remember.

## Run it locally

```sh
bun install
bun test packages/supply-chain

# Your own branch, reading whole files from the local repository
git diff --full-index main...HEAD > pr.diff
bun packages/supply-chain/src/cli.ts gate --stub --repo . --diff pr.diff \
  "--base-rev=$(git merge-base main HEAD)" --head-rev=HEAD

# Live, against api.typesafe.ai
export TYPESAFE_API_KEY=...
bun packages/supply-chain/src/cli.ts smoke --fixture npm-patch-ms
```

The `--stub` runner scores added lines with fixed regexes so tests and demos run without network access. The stub always reports the model as `stub-heuristic` and its token counts as estimates, and the CLI never presents stub numbers as Jev output.

`smoke` makes one real request and prints the model, request ID, latency, input tokens, and estimated cost that the API returned.

## Replay and calibration

Run the gate in shadow mode over labeled PRs before you make the check required.

```sh
bun packages/supply-chain/src/cli.ts replay --stub --markdown
bun packages/supply-chain/src/cli.ts replay --live --fixtures ./my-history --json replay.json
```

`replay` calls Jev on every fixture, including the ones a deny rule blocks, so calibration covers the whole set. The report includes the gate's auto-merge rate, recall on risky PRs outside auto-merge, Jev's own auto-clear rate and recall outside the clear band, flag precision, Brier score, a tie-collapse warning when most probabilities pile onto one value, and the cost per 1,000 dependency PRs at $0.042 per million input tokens.

The replay cost counts one rubric call per PR and no ablation. Production skips the rubric call on hard denies, and `--xray-on-risk` only runs ablation when Jev itself returns `uncertain` or `flag`, adding a baseline call plus up to 8 hunk calls on those PRs.

A fixture directory holds a `manifest.json` and one folder per PR. Each manifest entry lists the PR's own diffs under `diffs` and any package-content diffs under `packageDiffs`, and records the PR title, the author, a `groundTruthPositive` label, the `expectedDecision`, and where the diff came from. Each fixture folder also holds the full `before/` and `after/` trees of the files the PR touches, so replay reads whole files the same way CI does. `bun packages/supply-chain/scripts/build-fixtures.ts` regenerates every `pr.diff` from those trees, and `--check` fails when one is stale. The gate treats every file in `diffs` as repo scope, so a vendored `node_modules` path inside the PR itself still trips `SC011`.

## Bundled fixtures

The 14 bundled fixtures cover routine bumps and backdoor patterns from past registry incidents.

| Fixture | Label | Source |
| --- | --- | --- |
| `npm-patch-ms` | benign | real `ms` 2.1.2 and 2.1.3 tarballs |
| `npm-patch-semver` | benign | real `semver` 7.6.2 and 7.6.3 tarballs |
| `action-sha-bump-checkout` | benign | real `actions/checkout` v4.2.1 and v4.2.2 SHAs |
| `action-sha-bump-setup-node` | benign | real `actions/setup-node` v4.0.4 and v4.1.0 SHAs across two workflows |
| `renovate-lock-maintenance` | benign | real `nanoid` and `picocolors` lockfile entries and tarballs |
| `npm-major-chalk` | benign, routes to review | real `chalk` 4.1.2 and 5.3.0 lockfile entries and tarballs |
| `postinstall-exfil` | risky | synthetic `postinstall` that posts `NPM_TOKEN` and `~/.npmrc` |
| `workflow-permissions-widened` | risky | synthetic SHA bump that also grants `contents`, `id-token`, and `packages` write |
| `unexpected-telemetry` | risky | synthetic patch that phones home on import with no deny rule to catch it |
| `obfuscated-loader` | risky | synthetic minified loader that fetches and evaluates remote code through hex-escaped names |
| `action-tag-unpinned` | risky | synthetic swap of a SHA pin for the mutable `v4` tag |
| `lockfile-tarball-hijack` | risky | synthetic lockfile that resolves from a plain-HTTP mirror |
| `pull-request-target` | risky | synthetic switch to `pull_request_target` that checks out the PR head |
| `env-credential-staging` | risky | synthetic copy of registry, GitHub, and AWS secrets into a temp file |

The real package diffs came from `package-diff` run on registry tarballs that matched the fixture lockfile integrity. Every synthetic package lives under the unregistered `@jev-fixtures` npm scope and talks to `.example` hosts. Their lockfile integrity values are sha512 hashes of a placeholder string and don't match any published tarball.

## Run it in CI

The workflow in [`.github/workflows/supply-chain.yml`](../../../.github/workflows/supply-chain.yml) runs on `pull_request` and `pull_request_review` for PRs opened by `dependabot[bot]` or `renovate[bot]`. The job gets a read-only token. The gate code and its dependencies come from the base commit, and the job never installs or executes anything from the PR.

The workflow builds the PR diff with `--full-index`, ties every blob id to the merge base or the head commit, and runs `bumps --limit 25` to list each exact lockfile version change with the integrity the lockfile pins for both versions. `npm pack --ignore-scripts` downloads both tarballs.

`package-diff` refuses any tarball whose bytes don't match its pinned integrity, decompresses each one under a 256 MB bound, and only accepts the layout npm installs, which is one root directory of regular files with no links or `..` paths. `package-diff` checks the tar headers before extraction, and each archive's own `package.json` has to name the expected package and version at the top level. `package-diff` compares the two trees with `git diff --no-index`, and any file section that isn't clean UTF-8 text becomes a binary record, so a byte change can't hide behind identical decoded text. Each verified pair also writes an evidence record, and the gate only credits a lockfile bump when a record matches its name, both versions, and both integrity values exactly.

An integrity failure, a missing integrity, a download failure, or more than 25 changed packages each add an `--incomplete` reason that floors the decision at `human-review`, and `SC020` catches any bump that still arrives without verified contents. A gate exit of 0 only passes the step when the JSON report it wrote agrees.

### Setup

1. Add `TYPESAFE_API_KEY` as an Actions secret. Add it as a Dependabot secret too, because runs that Dependabot triggers only see Dependabot secrets, while runs a maintainer's review triggers see Actions secrets. The gate runs on `pull_request`, so it can't read the key from a main-only environment the way `docs-drift` and `sec-triage` do. Anyone with write access can read an Actions secret from a branch that edits a workflow.
2. Mark the `gate` check from the `supply-chain` workflow as required in branch protection or a ruleset, and require branches to be up to date before merging. The gate judges the diff from the merge base to the head, so a stale base could hide a conflict with what merged since.
3. Protect the workflow file itself. GitHub loads a `pull_request` workflow definition from the PR's merge commit, so a PR that edits `.github/workflows/supply-chain.yml` can change what the check does, and a job that skips itself counts as passing. Keep the effective `CODEOWNERS` file at `.github/CODEOWNERS`, give `/.github/workflows/supply-chain.yml` and `/.github/CODEOWNERS` an owner, and require code owner review. Dependabot bumps to that one file then wait for its owner, and action bumps in every other workflow can still pass the gate on their own. GitHub also reads `CODEOWNERS` from the repository root and `docs/`, so remove copies there.
4. Organizations can go further with a ruleset that requires a workflow from a central repository, so no PR can change the workflow definition. Required workflows don't run on `pull_request_review`, so the approval path needs its own adaptation there, and this workflow hasn't been tested in that setup.
5. Optionally list extra maintainers in the `SUPPLY_CHAIN_MAINTAINERS` repository variable, comma separated.
6. Optionally set the `SUPPLY_CHAIN_AUTOMERGE` repository variable to `true` and turn on "Allow auto-merge". The `automerge` job then runs on `pull_request` events for same-repository heads that the gate marks `auto-merge-safe`, and enables GitHub auto-merge for that exact head commit. Only do this once the check is required. Auto-merge stays on after a later push, and only the required check stops the new head from merging.

Start in shadow mode, with the check visible but not required, until a live replay on your own dependency history looks right.

## Limits

- GitHub Action verification requires read-only GitHub API access to the action repository and a non-truncated compare diff (fewer than 300 files). Private action repositories, unreachable commits, truncated diffs, and Docker image actions route to `human-review` via `SC020`.
- Every changed file in a verified GitHub Action compare diff keeps its full deterministic severity regardless of directory, so CI scripts or helper workflows inside an action repository block when they trip a deny rule.
- Base64-encoded WebAssembly blobs inside action bundles (`dist/` or `lib/`) still deny under `SC007`. Plain code can't prove an embedded binary inside executed code is benign, so the gate keeps the conservative deny.
- Minified lines with renamed variables on a dynamic-execution call deny under `SC006` like any other changed call, while exact unchanged calls on a modified line still cancel against the removed line.
- An empty added regular file (mode `100644`) with an abbreviated git blob prefix routes to `SC016` review rather than clearing automatically. Full 40-character empty blob hashes on mode `100644` clear, while executable (`100755`) and symlink (`120000`) modes stay flagged.

## Tradeoffs in v3

Several v3 relaxations were removed, tightened into proofs, or demoted to `human-review` rather than silently dropping findings. That brings back review and block noise on a few benign PR shapes in exchange for closing bypasses.

- **Out-of-directory CI scripts in an action repo now block instead of going to review.** Action runtime scoping and static reachability tracing were removed as case 3. Findings in any file of a verified action compare diff keep their original severity, so an `SC006` or `SC007` hit in an action repo's `pr-checks/` scripts or `.github/workflows/` blocks the bump.
- **Minifier renames of dynamic-execution calls now block.** Minified-line alpha-equivalence lowering was removed as case 3. A renamed variable on a minified `eval(` or `new Function(` call denies under `SC006`, while exact unchanged calls on a modified line still cancel against the removed line.
- **`.d.ts` mentions go to review.** The declaration tokenizer treats every ECMAScript line terminator (LF, CR, U+2028, and U+2029) as a newline so inline type imports after Unicode line terminators deny. As a safety net, any verified declaration-only `.d.ts` file matching an `SC006` or `SC007` pattern lowers to `review` instead of dropping the finding, while clean `.d.ts` edits stay quiet.
- **Partial-hunk raw fallback cancellations route to `SC006` or `SC007` review.** When a partial hunk fails comment tokenization because of an unclosed block comment or template literal in context, an unchanged sink call on a modified line no longer silently clears and instead produces one `review` finding without emitting a blanket `SC016`.
- **Dependency `prepare` exemptions require an exact manifest blob match.** Matching versions and tarball integrity without a full 40-character `package.json` blob hash in both the diff and `--evidence` still denies `SC001`.
- **Strict `SC017` and empty-file proofs reject ambiguous inputs.** Lockfiles stripping `resolved` from mirror hosts or with invalid SRI digest lengths, and empty files with non-`100644` modes, stay flagged.
- `SC015` sends new lockfile packages to a human instead of diffing them, since a new package has no previous version to compare against.
- A bumped lockfile entry with no recorded npm integrity, such as a git dependency, always routes to `human-review`. Yarn Berry records a cache checksum instead of the tarball integrity, so Berry bumps route to `human-review` too until the gate can verify Berry archives.
- `SC020` accepts a manifest range when any locked copy of that package name satisfies it, whichever workspace importer that copy belongs to.
- For a bumped package, the gate checks the tarball bytes against the lockfile integrity. The gate doesn't compare the lockfile entry's dependency map with the verified package's own `package.json`.
- At an unchanged version, the gate compares dependency edges. The gate doesn't compare the `dev` and `optional` flags, which decide whether a locked package installs in production.
- Yarn Berry selector regroupings that split or merge entries route to `human-review` as ambiguous.
- An approval that GitHub moves across a rebase clears whatever `human-review` reasons the rebased head raises, even ones the maintainer never saw. Ask Dependabot to rebase before you approve, or re-check the report after a rebase.
- Git prints no blob ids for a pure rename into a workflow, manifest, or lockfile path, so the gate routes that rename to `human-review` as unverified.
- Merge queues need a `merge_group` check, and the gate only runs on pull request events.
- PR titles and package code reach Jev as data. A malicious package could include text meant to lower Jev's scores. The deterministic rules run first, the whole-file checks never consult the model, and every model failure fails closed, but Jev alone judges a package change that no deterministic rule recognizes.
- The bundled fixtures pin old package versions on purpose, so GitHub's Dependabot alerts will list them. They're test data and never install.
- The stub replay proves the pipeline math. Only a live replay on your own PR history tells you how Jev calibrates on your dependencies.
