# How docs-drift works

This page holds the full rules behind [`@goodhunch/docs-drift`](../README.md). The README covers the main path.

## Which docs it reads

docs-drift watches READMEs, `AGENTS.md`, `CONTRIBUTING.md`, and Markdown under `docs/`, skipping test fixture directories (`testdata/` and `__tests__/`). It keeps nested source directories named `build` (such as Go's `pkg/build/`), and only skips a top-level `build/` directory when it has no source or Markdown files directly inside. It builds the diff one of two ways. `--diff <file>` reads a unified diff from a file, or from stdin with `-`. `--base <ref>` runs `git diff --no-ext-diff --no-textconv --find-renames <ref>...HEAD` inside `--repo`.

`--exclude <path>` ignores files under a repo-relative path, and you can repeat it. With `--base`, git leaves the path out before it pairs renames. With `--diff`, docs-drift drops the excluded entries itself, and a rename across the boundary keeps its in-scope side as a plain add or delete.

## What the deterministic pass proves

| Finding | Severity | Example |
| --- | --- | --- |
| `removed-identifier-documented` | error, or notice for a removed constant | The PR removes `--out-dir` from every code file, and `README.md:14` still shows `quarry build --out-dir public`. |
| `missing-image` | error | `docs/ui.md:5` embeds `img/old-dashboard.png`, which the PR renamed to `docs/assets/dashboard.png`. |
| `missing-link-target` | error | A line the PR added to a doc links to a relative file that doesn't exist at the PR head. |
| `new-identifier-undocumented` | notice | The PR adds `--log-format` in a CLI definition and no doc mentions it. |

A doc with at least one error-severity finding skips Jev, because plain code has proved the drift. Notices don't stop a doc from reaching Jev.

Link and image checks share one candidate resolver (`targetCandidatePaths`) between head-file lookups and PR deletion or rename matching. Both paths resolve targets against the repo and common static-site roots (`docs/`, `documentation/`, `site/content/`, `site/static/`, `public/`, `static/`), with `.md`, `.mdx`, `/index.md`, `/index.mdx`, `/_index.md`, and `/README.md` fallback for extensionless routes and site-root aliases. Unresolved root-relative site routes like `/docs/setup` or `/clients/cli` don't raise errors unless the PR deleted or renamed a matching file. Relative links are only reported when the PR added that line in the doc or deleted or renamed the target, so pre-existing broken links stay out of unrelated PRs. Put `<!-- docs-drift-ignore -->` on a line, or on the line above it, to silence a mention you want to keep, such as an upgrade note that names a removed flag on purpose.

### What counts as a new or removed identifier

New flags only count when they come from a real CLI flag definition in non-test code, covering Commander and yargs `.option`, `.requiredOption`, `.addOption(new Option(...))`, and `.flag`, Node `parseArgs`, Python `add_argument` and `click.option`, Go `flag`, `pflag`, cobra, and lexically scoped `FlagSet` receivers (`f *flag.FlagSet`, `f := flag.NewFlagSet(...)`, `fs := cmd.Flags()`), Rust clap `long`, manual argv checks, and shell `case` arms and `[ "$1" = "--flag" ]` tests. Go extraction tokenizes each line in a single pass, parses arguments from each matched call's own offset, resolves each receiver within its own lexical scope separately on each side of the diff, and counts a call only when the receiver is provably `*flag.FlagSet`, `*pflag.FlagSet`, an unshadowed `flag` or `pflag` import, or a Cobra `Flags()` call. It matches only real registration methods (such as `String`, `Int`, `Bool`, `Duration`, and `*Var` or `*P` variants) and ignores helpers like `NewFlagSet`, `Lookup`, and `Parse`. `src/registry.ts` also follows statically resolvable array or object literal registries in the same package when an option-registration loop (such as `for (const name of NAMES)` or `Object.entries(...)`) derives static flag templates like `` `--${name}` `` from their entries. Flag declarations are compared from reconstructed before and after files (capturing multiline calls up to 24 lines) and keyed by their enclosing command chain (Commander, Cobra, and Click or Typer). For Go source files, both deterministic removal errors and Jev doc lookups carry parser-specific spellings. The stdlib `flag` package matches both `--name` and `-name` (including short flags like `-q`), while `pflag` and Cobra match `--name` plus any declared single-letter `-x` shorthand (never single-dash long spellings like `-output-file`). Spellings are compared per command and binary, surviving aliases stay scoped to the same CLI, and changing a shorthand emits a removal for the old spelling. For newly added Commander options, declared single-letter short flags (such as `-F` for `--fixed-strings`) count as documented in `new-identifier-undocumented` and `flag_added` while ignoring unrelated tool invocations like `npm install -g` and never feeding removal errors. CSS custom properties inside stylesheets or code template strings (`--na: #6b7280`, `var(--na)`), subprocess flags passed to tools like `rg` or `docker`, outbound child-process environment writes (such as `.env("VAR", "1")` and `process.env.VAR = "1"`), and built-in CI, OS, proxy, and runtime env vars like `GITHUB_OUTPUT` are ignored. Scripts that parse options other ways, such as with `getopt` long-option strings, aren't recognized. docs-drift reads a script one line at a time with ordinary quoting and escapes, and it doesn't follow every corner of the shell grammar.

### Which docs become Jev candidates

`src/surface.ts` extracts concrete changed records from the diff, covering added, removed, and renamed flags and env vars, default value changes, flag argument parser or validation changes, runtime version changes, package-scoped `package.json` script changes, nested YAML and TOML config keys, public exports and complete normalized multiline signatures (parsing balanced return types and windowing truncated Jev request text around the first differing span), UI or usage string changes, and dedicated CLI subcommand behavior hunks. It matches each change to the specific heading sections of each doc that mention the changed item, its command, or its sibling flags (including sibling command files in the same `commands/` directory so external CLI guides like `docs/clients/cli.mdx` match alongside package READMEs). For added flags with a known subcommand, coverage checks are scoped to the sections and logical backslash-continued invocations documenting that command (preserving shell spacing when joining) so mentioning the same flag under another subcommand doesn't suppress an omission, and command usage lines with explicit option placeholders like `[options]` or `[flags]` also become candidates when the first flag is added.

When a file has no distinct subcommands and splits flag registration across multiple helper functions (such as Go `addCacheFlags` and `addOIDCFlags`), sibling flags stay scoped to the enclosing helper function even when that helper has zero pre-existing siblings, bare-binary command fallback stays off for those helper-scoped flags, and a single distinctive sibling sharing the same flag prefix (such as `--cache-enabled` for `--cache-max-clientsets`) can match a section. Env var additions reconcile across shipped files in the same PR so cross-file moves suppress `env_added` and `env_removed` (emitting `default_changed` when non-trivial defaults differ) and reads of env vars already read in another non-test code file don't emit `env_added`. When an added env var has fewer than two same-file siblings in a doc, `env_added` scans active lines once per section (preserving ignore markers across heading boundaries) and falls back to matching at least two distinct active env vars that share a distinctive two-segment prefix (such as `SECURITY_PROMPT_`) or a distinctive one-segment prefix inside a dedicated environment-variable doc or heading (including plural headings like `Environment variables`).

Several extraction rules keep internal or unrelated edits from drowning out real drift.

- **Cross-file export moves and entry points.** Direct `package.json` `exports`, `main`, and `module` targets resolve to exact paths, and deleting or renaming away a manifest entry point target emits a removal fact. Exports deleted in one file and added in another file of the same PR are suppressed only on a one-to-one match with the same public name, a compatible complete normalized signature, and the exact same complete public route (identical package, subpath, and export conditions on both diff sides). Any JS or TS move where `exports`, `main`, or `module` changed in the diff, where conditions or subpaths differ, or where either file sits outside explicit manifest routes keeps its removal fact. A Rust move reconciles only when both files map to the same module path, so `src/wire.rs` and `src/wire/mod.rs` match but `src/legacy.rs` and `src/modern.rs` don't. Moves in Python, in a directory with no manifest, or outside any package never reconcile.
- **Explicit package exports and priority demotion.** Explicit `package.json` `exports`, `main`, and `module` entries override internal path guesses. Unexported paths matching internal patterns (`internal/`, `*-internal/`, `private/`, `commands/`, `hack/`, `scripts/`), internal-named symbols (`*Internal*` or leading `_`), and generic names (`new`, `parse`, `run`, `validate`) lower the candidate's priority and weight instead of dropping the fact, while indented Rust `impl` methods stay excluded. Only registered CLI `.command(...)` and MCP `.tool(...)` additions emit `export_changed` with `change_type: "added"`, while public code exports still emit `removed`, `renamed`, and `signature_changed`.
- **Target-scoped scripts, locale catalogs, and config tags.** `package.json` scripts skip example, template, demo, and hidden dot-directory paths, and UI string extraction skips `i18n/`, `locales/`, and `translations/` catalogs. For every script mention in a doc, docs-drift parses inline code spans and backslash-continued fenced shell lines, splits chained or piped commands (`&&`, `||`, `;`, `|`), locates the `npm`, `pnpm`, `yarn`, or `bun` invocation, reads its targeting options before `--` (`--prefix`, `--dir`, `--cwd`, `-C`, `-w`, `--workspace`, `--filter`, `-F`, `yarn workspace`, plus preceding `cd` targets in the same line or code fence), and falls back to the nearest `package.json` manifest. Added scripts also require script-runner invocations plus matching colon namespaces. Config key extraction skips static site and data catalog directories (`microsite/`, `website/`, `site/`, `docs/`, `documentation/`, `data/`), drops Go `koanf` tags and Go struct tags already defined as CLI flags in the same file, restricts Go `json:"..."` struct tags to config files and config structs (excluding `Req`, `Response`, `Result`, and `Payload` DTOs), and filters generic top-level keys and dotted leaves like `args`, `command`, `title`, and `description`.

### Tradeoffs in v3

- **Unproven cross-file export moves stay as removals.** Requiring a one-to-one match with an unchanged manifest, identical complete public route (including export conditions and subpath), and a compatible complete signature prevents hiding broken imports when a symbol changes packages, conditions, manifest targets, or signatures. Direct manifest targets (such as `./src/index.js`) also resolve exactly and emit removal facts when the target file is deleted or renamed away. This brings back Jev checks on docs when a symbol moves across crates (such as `goose#13575` and `goose#13639`) or between Rust modules without a provable re-export, moves between two unexported JS or TS helper files, moves in a PR that also edits `package.json` `exports`, `main`, or `module`, or uses a custom loader to remap direct `.js` targets under `src/` to `.ts`.
- **CLI-scoped Go shorthand removals stay conservative on unnamed docs.** Scoping surviving aliases to the same CLI binary prevents an unrelated binary's `-o` flag from hiding a removed or changed shorthand, at the cost of flagging a generic doc line that names `-o` without naming either binary.
- **Internal path and generic export removals lower weight instead of disappearing.** Keeping removed generic names (such as `parse`) and unexported internal paths as low-priority candidates prevents hiding real public API removals, at the cost of bringing back low-weight Jev candidates when removed internal helpers are named in doc code blocks.
- **Function-scoped Go `FlagSet` siblings.** Scoping siblings to the enclosing registration helper keeps cache or telemetry flag additions from hitting unrelated OIDC and TLS docs, at the cost of missing cross-topic docs when a flag (like `-session-ttl`) lives in a general helper (`addGeneralFlags`) while its main documentation sits in a topic guide (`oidc.md`).
- **No `added` facts for plain code exports.** Restricting `export_changed` additions to registered commands and tools eliminates noise from newly added TypeScript helper functions and option interfaces, at the cost of not flagging reference tables that omit a newly exported library function.

Docs with no matched change never reach Jev, generic basenames like `server.ts` or `package.json` don't trigger path matches, and `i18n/` translations rank below primary docs. `--max-candidates` caps how many docs reach Jev, 25 by default, highest weight first.

## Text drift questions

Each candidate doc gets one `jev-1.14.0` request containing only its matched Markdown sections (up to 8 per doc, windowed to 4,000 characters with budget reserved for matched lines before surrounding context) and the structured JSON change records. Whole raw diffs are never sent. Each matched change produces one or two narrow `noul` questions with explicit `true` and `false` criteria pointing at backticked JSON paths inside `items.<id>`. Each individual `noul` answer is a probability, while plain code combines conjunctive pairs (such as `same_surface` and `lists_options_without_new_flag`) with `Math.min` and takes the highest combined value across the doc's matched checks as the doc's routing score against the thresholds (0.30 and 0.75 by default). Those combined numbers are routing scores (they aren't calibrated document probabilities).

`--concurrency` caps how many docs get text checks at once, 8 by default. Screenshot checks run at the same time with half that, at least 1.

### Section ablation with `--xray`

`--xray` reruns the winning change's primary `noul` question on docs that aren't clear, once with every section present and once per section with that section removed, wrapping the remaining text in the same structured `items.<id>` state referenced by the question and its criteria. The report then lists the sections whose removal moved the score most, so you can see which paragraph Jev reacted to. A doc with n sections costs n + 1 extra calls, and each doc's ablation calls run in parallel. When a doc has more than 12 sections, the tool merges neighbors pairwise until it has 12 or fewer.

## Screenshot drift

Docs embed screenshots with normal Markdown or `<img>` tags. Give `check` a `--fresh <dir>` that mirrors the repo layout, so a fresh capture of `docs/img/settings.png` lives at `<dir>/docs/img/settings.png`. Any capture tool works. Playwright is a common pick.

docs-drift hashes and pixel-diffs each stored screenshot against its fresh capture. A byte-identical capture never reaches Jev. A same-size PNG pair with 0.05% of pixels changed or fewer never reaches Jev either. For each pair that's left, one request sends both images to `jev-preview` through `withAssets` with the `TypeSafe-Danger-Zone-Images: true` header and asks four `noul` questions.

| Key | Question |
| --- | --- |
| `layout_shift` | Did panels, sections, or controls move, resize, appear, or disappear? |
| `changed_label` | Does a button, menu item, or label read differently? |
| `truncated_text` | Is text cut off where the stored screenshot shows it in full? |
| `contrast_regression` | Did text or controls lose contrast against their background? |

### Box localization

Checks that don't route to `clear` get a second request with `box` questions over the fresh capture alone. That request includes the pixel-diff regions as a hint. Boxes come back as fractions of image width and height.

`layout_shift` and `changed_label` compare two images, so they get a box only when the pixel diff found regions. The pixel diff produces regions only for two decodable PNGs with the same dimensions. A size change yields one full-frame region, which says nothing about location, so docs-drift doesn't count it. Without regions, those two checks keep their scores but get no box, because Jev would have nothing to compare against in the fresh image alone. `truncated_text` and `contrast_regression` describe things visible in the fresh capture, so they get a box either way.

`box` returns one region per question. When a check matches several places, the overlay shows the one Jev picked, and the amber pixel-diff boxes show the rest.

### Overlays and annotated PNGs

`--overlays <dir>` writes an SVG per changed screenshot. Each SVG embeds the fresh capture, draws red boxes with the check name and probability, traces pixel-diff regions in amber, and adds a footer with the overall band. Add `--png` to burn the same boxes into a PNG copy. docs-drift writes the annotated PNG only when the fresh capture is a PNG, so a JPEG capture gets the SVG alone. Both renderers live in `src/overlay.ts` and use no dependencies beyond `node:zlib`.

```sh
bun packages/docs-drift/src/cli.ts replay --stub --overlays out/overlays --png
open out/overlays/lantern-settings-label__docs__img__settings.overlay.svg
```

### Image formats

The pixel diff and PNG annotation decode 8-bit, non-interlaced PNGs. JPEG screenshots still go to Jev and get SVG overlays, but they skip the pixel diff. docs-drift skips screenshots over 20 MB, and marks a PNG invalid before decoding it when it's over 40 million pixels, its image data is shorter than the header promises, or it inflates past the largest size its dimensions allow. A file that isn't a readable PNG or JPEG becomes an `invalid-image` result and routes to `uncertain` without a Jev call.

## Failure handling

Docs drift is advisory, so every Jev call fails open. A timeout, an HTTP error, or a probability outside `[0, 1]` routes that doc to `clear`, records the error on the result, writes a line to the run log, and shows up under **Failed open** in the Markdown report. A failed `box` call keeps the `noul` results and marks each missing box with the error. A failed xray run leaves the main result untouched, and each failed section ablation gets its own log line and a count in the Markdown report. When an overlay or annotated PNG fails to render, the CLI logs a line, skips that file, and still writes the reports.

## Shadow replay

`replay` runs every case under `fixtures/cases` through the full pipeline and scores the results against hand labels with `evaluateShadowReplay` from `@goodhunch/core`. `replay --fixtures <dir>` points it at a different set of cases. The fixture set covers four fictional open source projects. Quarry is a static site generator, Beacon is a Go uptime monitor, Lantern is a deploy dashboard, and Tidepool is a rate limiter. Each case holds a real `git diff`, the repo at the PR head, labels, and fresh captures where the case needs them. `src/fixture-screens.ts` renders the sample screenshots, and a test checks the committed PNGs against it pixel for pixel.

Run `replay` without `--stub` and with `TYPESAFE_API_KEY` set to measure the real model. Reported cost then comes from the token usage each response returns. The xray line shows ablation calls and their cost separately, because `runChunkAblation` reports only a total. The projected line always uses a chars/4 estimate at $0.042 per million input tokens and covers text requests only.

## Stub mode

`--stub` swaps Jev for deterministic heuristics so tests and demos run offline. Text answers come from the deterministic signals in the request. Screenshot answers come from pixel statistics inside each diff region. Every stub response reports the model as `stub-heuristic` and null token usage, and the report prints that model name, so nobody mistakes a stub run for a Jev run. We wrote the heuristics in `src/stub.ts` alongside the fixtures, so perfect recall in a stub replay says nothing about Jev.

## Live smoke test

```sh
TYPESAFE_API_KEY=... bun packages/docs-drift/src/cli.ts smoke --overlays out/smoke
```

`smoke` sends one text request and one screenshot request to `api.typesafe.ai` from the `lantern-settings-label` fixture, plus a box request when a screenshot check isn't clear. It prints the model, latency, input and output tokens, cost, and request ID for each, and exits 1 when any of those calls fails. `test/live.test.ts` runs a text call, a screenshot call, and a direct box call when the key is set, and `bun test` skips them otherwise.

On Bun, `@typesafe-ai/sdk` 0.7.0 throws `Body already used` on every response, because Bun marks a body used once anything takes a reader, even an unread one. `createLiveJevRunner` in `@goodhunch/core` works around it by reading each response once and handing the SDK a buffered copy with no stream. `packages/core/test/live-runner.test.ts` tests the workaround against a local server, with no key.

## GitHub Action

The Action runs in two stages, so code from a pull request never runs in a job that has the TypeSafe key.

1. `.github/workflows/docs-drift.yml` runs when a non-draft pull request opens, gets new commits, reopens, or leaves draft, with a read-only token and no secrets. GitHub skips it while a PR has merge conflicts, so neither stage runs until the conflict is resolved. It runs the deterministic checks, writes the checklist to the job summary, prints annotations, and uploads the JSON report. It also uploads any fresh screenshot captures as a `docs-drift-input` artifact.
2. `.github/workflows/docs-drift-jev.yml` runs on `workflow_run` after stage 1 finishes successfully. GitHub always runs this workflow from the default branch, so a PR can't change the code that runs with the key. It has three jobs on separate runners.
   - `prepare` has no secrets and a read-only token. It finds the open, non-draft PR for the head commit through the GitHub API, then reads the tip of that PR's base branch, because the PR's own base commit can lag behind. When more than one PR shares the head, it skips Jev. For PRs from a branch in this repo, it also skips Jev when the PR isn't the one stage 1 ran for. GitHub doesn't report that link for fork PRs. It checks out the PR head, builds the diff, and bundles the head's regular files with the captures. It never installs, builds, or runs anything from the PR. The checkout sets `allow-unsafe-pr-checkout`, because `actions/checkout` refuses fork code in `workflow_run` otherwise.
   - `jev` holds the key and never runs git against the PR. It unpacks the bundle and runs docs-drift from the default branch. Its token can only read contents. When the bundle has captures, it passes `--fresh`, `--overlays`, and `--png`, and uploads the reports and overlays as the `docs-drift-jev-report` artifact.
   - `publish` has no secrets. It posts the `docs-drift / jev` check run on the PR head with the checklist and annotations.

On `pull_request`, GitHub gives repository secrets to any branch pushed to the repo, and that branch can edit the workflow. With one workflow, everyone with write access could read the key. Keep the key in an environment, because a branch can still edit stage 1 and read repository secrets there. With two, only code merged to the default branch runs with the key. Fork PRs get Jev checks too. If the repo requires approval before fork PR workflows run, stage 2 waits on that approval as well, because it starts only after stage 1.

### How stage 2 handles PR data

Stage 2 treats everything from the PR as untrusted data.

- The PR number, head, base, and draft state come from the GitHub API. The stage 1 artifact only supplies captures.
- `prepare` builds the diff with `.gitattributes` from the base commit, so a PR can't mark its own source files binary to hide them.
- The bundle leaves out symlinks, and `loadRepoSnapshot` skips them too, so a doc symlinked to `/proc/self/environ` or a runner file never gets read or quoted.
- `prepare` stops when `tree.tar` passes 500 MiB, tar overhead included.
- `prepare` skips the stage 1 artifact when it's over 200 MB. It reads the ZIP itself and keeps at most 500 captures, 20 MB per capture, and 200 MB in total, and it stops after reading 400 MB however far the archive claims to expand. It skips links, encrypted or unusual compression, duplicate or conflicting paths, absolute paths, and `..` segments. If the ZIP can't be read, the text checks still run without screenshots.
- `jev` turns off workflow commands while the CLI prints output derived from the PR.
- The key reaches only the presence check and the step that calls Jev.
- Before posting, `publish` checks that the PR is still open, still not a draft, and has the same head commit and base branch. It then rebuilds the diff against the live base tip with `.github/scripts/docs-drift-diff.sh`, the script `prepare` used, and posts only when the bytes match. It reads the PR and the base tip once more right before posting. Those reads stop a late run, a retarget, a merged stacked parent, or a base `.gitattributes` change from posting a stale result, except in the moment between that last read and the post.

For fork PRs, GitHub doesn't say which PR a stage 1 run belongs to, so stage 2 needs exactly one open PR with that head commit. If two PRs from one fork branch share a head and one closes between the stages, the other can get the first one's screenshots.

### Setup

Create an environment named `docs-drift-jev`, limit its deployment branches to the default branch, and save `TYPESAFE_API_KEY` as a secret of that environment. Delete any repository-level copy. The `jev` job uses `deployment: false`, so runs don't show up as deployments. GitHub fails a job like that at once when the environment has custom deployment protection rules from a GitHub App, so leave those off this environment. Required reviewers would also work, but then every PR would wait for a manual approval. A low-limit key caps what a leak could cost. Without the key, stage 2 logs a notice and stops, and stage 1 still catches stale flags, env vars, and broken links and images.

To check screenshots, add a step to stage 1 that writes captures to `$RUNNER_TEMP/docs-drift-input/captures` before the upload. That step can run the PR's code, because stage 1 has no secrets. Both stages leave out `packages/docs-drift/fixtures`, because the fixtures contain broken docs on purpose. Both keep the path out of the git diff too, so a rename across the boundary reads as a plain add or delete. Stage 1 gets that from `--base`, and stage 2 reads the path from `DOCS_DRIFT_EXCLUDE`.

### Failing the job and annotation limits

Use `--fail-on error` to fail the job on deterministic errors, or `--fail-on flag` to fail on Jev flags too. The default is `never`. Stage 2 runs only after stage 1 succeeds, so `--fail-on` in stage 1 also skips Jev on a PR that fails. The check run concludes `neutral` when there's anything to review and `success` otherwise.

`--annotations` prints GitHub workflow annotation commands, and GitHub shows at most 10 of each level per step.

## Library use

```ts
import { createLiveJevRunner } from "@goodhunch/core";
import { loadRepoSnapshot, renderMarkdown, runDocsDrift } from "@goodhunch/docs-drift";

const report = await runDocsDrift({
  diff,
  repo: loadRepoSnapshot("."),
  mode: "live",
  runner: createLiveJevRunner(),
  freshCaptures: (path) => captures.get(path),
});
console.log(renderMarkdown(report));
```
