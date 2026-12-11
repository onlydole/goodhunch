# @goodhunch/docs-drift

A pull request renames `--out-dir` to `--output`, and `README.md:14` still shows `quarry build --out-dir public`. Another PR renames the save button on a settings page, and the screenshot in `docs/settings.md` still shows the old label. The PR diff shows the code change and leaves out the docs it made wrong. `docs-drift` reads the PR diff, checks `README.md`, `AGENTS.md`, `CONTRIBUTING.md`, and Markdown and HTML under `docs/`, and compares the screenshots those docs embed against fresh captures of the same UI.

Plain code does most of the work, and TypeSafe AI's Jev answers the questions plain code can't, each as a probability or a bounding box. The tool never posts model prose into GitHub threads. You get a check run summary built from fixed templates, a JSON report, check annotations on the diff, annotated screenshots, and focus cards that zoom in on what changed.

## Try it offline

```sh
bun install
bun packages/docs-drift/src/cli.ts replay --stub
```

```text
docs-drift replay  mode stub  models stub-heuristic  cases 13  thresholds low 0.30 high 0.75

text    n  21  clear 13  review 1  flag 7  flag precision 100.0%  recall outside clear 100.0%  missed in clear 0  brier 0.012
visual  n   5  clear 2  review 0  flag 3  flag precision 100.0%  recall outside clear 100.0%  missed in clear 0  brier 0.018

tie collapse
text    model-scored 8  most common 0.85 x2  share 25.0%  ok
visual  model-scored 3  most common 0.84 x1  share 33.3%  ok

cost  calls 14  with reported usage 0  reported input tokens 0  reported $0.000000
      xray calls 0  xray reported $0.000000
      projected text input 3077 tokens (chars/4)  projected text $0.000129
failed open 0

samples
  text   uncertain p 0.65  drift  model         beacon-log-format-flag  README.md
  text   clear     p 0.00  ok     not-candidate beacon-muted-contrast  docs/dashboard.md
  [... 24 more sample rows and a closing stub notice elided ...]
```

Run the replay from the repo root, with no API key, to send 13 fixture pull requests through the whole pipeline. Stub mode swaps Jev for plain-code heuristics in `src/stub.ts` that we wrote alongside these fixtures, so read its numbers as a plumbing check.

## How does it decide?

1. **Deterministic code extracts concrete changes first.** `src/surface.ts` and `src/deterministic.ts` pull changed CLI flags, env vars, defaults, runtime versions, package scripts, config keys, public exports, UI labels, and subcommand hunks from the diff, then match each change to the Markdown sections that mention it, its command, or its sibling flags. Plain code reports drift it can prove, such as a removed flag a README still documents, a broken link the PR added, or a file path the PR renamed. Root-relative static-site routes like `/docs/setup` and pre-existing broken links stay out of error findings. Docs with a proven error skip Jev, and `--max-candidates` caps the rest at 25 by default.
2. **Each candidate doc gets one parallel Jev request over matched sections.** `src/text-drift.ts` sends only the matched sections and structured change records as JSON to `jev-1.14.0`, without sending the whole raw diff. Each matched change gets one or two narrow `noul` questions with explicit `true` and `false` criteria pointing at backticked JSON paths like `` `items.c0.doc_section` `` and `` `items.c0.change.new_flag` ``. Plain code combines conjunctive checks (such as whether a section documents the same command and whether it omits the new flag) with `Math.min`, then takes the highest check value as the doc's routing score. Requests for different docs run in parallel, 8 at a time by default.

   | Change kind | Atomic question(s) |
   | --- | --- |
   | `flag_renamed` / `flag_removed` | Does the section present `old_flag` as a currently supported option? |
   | `flag_added` | Does the section document the same command, and does it list options without `new_flag`? |
   | `env_renamed` / `env_removed` / `env_added` | Does the section present `old_env` as current, or list env vars without `new_env`? |
   | `default_changed` | Does the section state that `name` defaults to `old_value` instead of `new_value`? |
   | `version_changed` | Does the section state a requirement for `runtime` that conflicts with `new_version`? |
   | `script_or_command_changed` | Does the section tell readers to run `old_name` or describe behavior contradicted by `new_command`? |
   | `config_key_changed` / `export_changed` | Does the section document a removed key or export, conflict with a new signature, or omit a new sibling? |
   | `ui_or_usage_string_changed` | Does the section refer to `old_text` as the current UI label or CLI message? |
   | `command_behavior_changed` | Does the section document `subject` and state a rule directly contradicted by `after_lines`? |

3. **Screenshots go through a pixel diff before Jev.** `src/visual-drift.ts` hashes each stored screenshot and its fresh capture, and skips Jev when they're identical or when a same-size PNG pair differs in 0.05% of pixels or fewer. The rest go to `jev-preview` as Composable Images through `withAssets` with the `TypeSafe-Danger-Zone-Images: true` header, with four `noul` questions about layout shift, changed labels, truncated text, and lost contrast. Eligible checks that don't route to `clear` share a second request with `box` questions over the fresh capture, and a box can still come back missing or invalid. A `box` answer always returns a location, so the `noul` probability decides the band and the box only points at the spot. Box localization for the layout and label checks needs pixel-diff regions, which come only from two PNGs with the same dimensions.
4. **Two thresholds route every score.** The router in `@goodhunch/core` sends a routing score under 0.30 to `clear`, 0.75 or higher to `flag`, and anything between to `uncertain`, which the replay counts as `review`. Each individual `noul` answer is a probability, while the combined `min` and `max` numbers are routing scores. The highest combined check score decides a doc's band. Change the cutoffs with `--low` and `--high`.
5. **Jev failures fail open and say so.** Docs drift is advisory, so a timeout, an HTTP error, or a probability outside `[0, 1]` routes that doc to `clear`, records the error, logs a line, and lists the doc under **Failed open** in the report.

[How it works](docs/how-it-works.md) has the full finding table, candidate rules, `--xray` ablation, overlay output, and failure rules.

## Results from live Jev

A live run against `api.typesafe.ai` on 2026-11-29 with `--low 0.30 --high 0.70` produced the numbers below (all flagged samples also scored 0.85 or higher, so the 0.75 default gives the same counts). Every request reported `jev-1.14.0` as its model, including the screenshot requests sent as `jev-preview`.

```text
docs-drift replay  mode live  models jev-1.14.0  cases 13  thresholds low 0.30 high 0.70

text    n  21  clear 13  review 0  flag 8  flag precision 100.0%  recall outside clear 100.0%  missed in clear 0  brier 0.003
visual  n   5  clear 2  review 0  flag 3  flag precision 100.0%  recall outside clear 100.0%  missed in clear 0  brier 0.000

tie collapse
text    model-scored 9  most common 0.97 x3  share 33.3%  ok
visual  model-scored 3  most common 0.99 x1  share 33.3%  ok

cost  calls 15  with reported usage 15  reported input tokens 23488  reported $0.000986
```

Treat these fixture numbers as a smoke check over 26 labeled samples written alongside the tool. Model-scored positive text drift cases scored between 0.85 and 0.97, and model-scored accurate docs scored between 0.04 and 0.06. On a separate dev set of 12 merged PRs from `argoproj/argo-cd`, `modelcontextprotocol/python-sdk`, and `helm/helm`, true negatives scored 0.13 or lower and real stale docs scored between 0.40 and 0.98. That separation set the default thresholds at 0.30 and 0.75.

On real repositories the picture is less tidy. Across 150 PRs from Context7, goose, the MCP TypeScript SDK, kind, Headlamp, and Backstage, v4 doubled Jev flag precision from 30.0% to 60.0% (3 of 5), lifted deterministic notice precision to 100%, cut review noise in half, and cut live spend 73% to $0.0074. On a separate unseen scale run of 200 PRs across Vite, uv, GitHub CLI, FastAPI, Trivy, Biome, Prometheus, and pnpm, 194 drew no Jev flag and 191 drew no flag, review, or deterministic finding, with 0 CLI errors and 0 fail-opens, for $0.0062 total. [The evaluation summary](../../eval/README.md) and [scale audit](../../eval/scale/README.md) record every run and the extraction bugs those runs surfaced.

The `noul` answers in the live smoke run matched the screenshot changes, with layout shift at 0.98, changed label at 0.99, and truncated text at 0.08. The `box` answers were weaker. They came back wide, with confidence between 0.15 and 0.29, and the changed-label box covered the new banner and the panel title instead of the renamed button. Read overlay boxes as a hint about where to look.

## HTML docs and copied assets

docs-drift reads `.html` and `.htm` files under `docs/`, such as a GitHub Pages site, alongside Markdown. Add `--doc-glob` for HTML elsewhere, such as `--doc-glob 'site/**/*.html'`. For HTML it reads image paths from `<img>`, `srcset`, `<picture>` sources, CSS `url()`, and quoted image paths in inline scripts, and it reads headings and text with the same line numbers as the source file. Two HTML fixtures replay apart from the 13 default cases, so the default replay output stays the same.

```sh
bun packages/docs-drift/src/cli.ts replay --stub --fixtures packages/docs-drift/fixtures/html-cases
```

A site often copies screenshots out of the place they're captured, and a stale copy looks fine to every other check. `--asset-parity <file>` takes a JSON manifest of those copies, `{"copies": [{"source": "...", "target": "..."}]}`, and reports a `stale-copied-asset` error when a target's SHA-256 differs from its source or either file is missing. This repository's manifest is [`.github/docs-drift-asset-parity.json`](../../.github/docs-drift-asset-parity.json). In CI, read the manifest from the base commit rather than the PR, so a PR can't delete or loosen the rules that check its own copies. The action and the reusable workflow both do that. When parity is configured but no trusted manifest exists, pass `--asset-parity-skipped missing-from-base` or `--asset-parity-skipped unverified-base`, and the report says parity wasn't checked instead of reading like a clean run.

Checked-in generated HTML, such as an API reference, could flood a run with thousands of pages. docs-drift skips HTML that a site generator marked with `<meta name="generator">`, minified HTML whose average line runs past 500 characters, HTML over 1 MB, and HTML with a `<style>`, `<script>`, or text-only element such as `<textarea>` that never closes. It then scans at most 50 HTML docs, docs the PR changed first, and `--max-html-docs` changes that cap. Docs it can't read as text are skipped too, and so is every symlink without a known code, config, or image extension such as `.ts`, `.json`, or `.png`, because docs-drift never follows one and it could be a doc or a directory of docs. Every skipped file shows in the report under **Skipped docs**, and a check run with skipped docs is neutral rather than success.

## Run it in CI

The GitHub Action runs in two stages, so code from a pull request never runs in a job that has the TypeSafe key.

1. `.github/workflows/docs-drift.yml` runs on `pull_request` when a non-draft PR opens, gets new commits, reopens, or leaves draft. It has a read-only token and no secrets. It runs `check --deterministic-only`, writes the checklist to the job summary, prints annotations, and uploads the JSON report and any fresh screenshot captures.
2. `.github/workflows/docs-drift-jev.yml` runs on `workflow_run` after stage 1 succeeds. GitHub always runs this workflow from the default branch, so a PR can't change the code that runs with the key. A `prepare` job with no secrets bundles the PR files as data, a `jev` job runs the Jev checks on that bundle, and a `publish` job posts a `docs-drift / jev` check run on the PR head with the summary, screenshots, and annotations. The check run concludes `neutral` when anything needs a look and `success` otherwise.

To set it up, create an environment named `docs-drift-jev`, limit its deployment branches to the default branch, and save `TYPESAFE_API_KEY` as a secret of that environment. Delete any repository-level copy, because a branch can edit stage 1 and read repository secrets there. A low-limit key caps what a leak could cost. Without the key, stage 2 logs a notice and stops, and stage 1 still catches stale flags, env vars, and broken links and images.

Screenshot checks need a step in stage 1 that writes captures to `$RUNNER_TEMP/docs-drift-input/captures` at the same repo-relative paths the docs embed. [How it works](docs/how-it-works.md#github-action) covers how stage 2 treats PR data as untrusted and the `--fail-on` options.

## What the pull request shows

The `docs-drift / jev` check run, both job summaries, and the opt-in comment share one fixed template. It fills in counts, paths, pixel-diff numbers, and Jev scores, and no model writes any of its text.

- A headline, and a GitHub alert that follows the result. Flags and errors get a warning, anything to review gets a note, and a clean run gets a tip.
- A table of screenshots and a table of docs, each with its band and top score.
- The deterministic findings as a checklist, each linked to its line at the head commit.
- Fix steps, such as where to download the fresh captures.
- One collapsed section per screenshot, up to 10, with a focus card that zooms in on the change and links to the image the docs embed and the fresh capture with the Jev box. Without a focus card, the section embeds those two images instead.
- The thresholds, model, and cost, with links to the run and the JSON report.

GitHub caps a check run summary at 65,535 characters. docs-drift cuts a longer summary at a line break, closes any open section, and adds a note that links the JSON report.

### Focus cards

A focus card is a PNG that plain code draws from the pixel diff. It crops the stored image and the fresh capture around the changed regions, zooms both to fit, and draws a numbered red box on each region. The caption gives the region count, the share of changed pixels, the zoom, and the crop. When the two images differ in size, the card shows both whole images. Focus cards need two PNGs.

### Where the images live

GitHub strips `data:` images from Markdown, and the Actions token can't upload attachments, so docs-drift hosts the images itself.

- **Public repository.** The `publish` job commits the stored image, the annotated capture, and the focus card of each flagged or uncertain screenshot to a commit with no parent, and points `refs/goodhunch/runs/<run_id>` at it. The ref sits outside branches and tags, so it never shows as a branch and never starts a push workflow. The summary embeds `raw.githubusercontent.com` URLs for that commit, which load for anyone. `publish` leaves out a file over 5 MB and anything past 40 MB in one run. The caller grants `contents: write` for this ref, and only `publish`, which holds no key, uses it.
- **Private repository.** Raw URLs need a sign-in there, so the images would show as broken. `publish` uploads every focus card stacked in one PNG as an unzipped artifact instead, and the summary links it. A reader has to be signed in with read access to open it, and nothing shows inline.
- `image_hosting: none` turns both off.

The images on a run ref are copies of screenshots from the pull request, including a fork's. They stay public until the ref is deleted, and GitHub can keep serving a commit by its SHA for a while after its last ref goes.

### Delete old run refs

Save this as `.github/workflows/docs-drift-prune.yml` to delete run refs on a schedule.

```yaml
name: docs-drift prune
on:
  schedule:
    - cron: "23 4 * * *"
  workflow_dispatch:
permissions: {}
jobs:
  prune:
    permissions:
      contents: write
    uses: onlydole/goodhunch/.github/workflows/reusable-docs-drift-prune.yml@d1d0e53413269da848e4cc4b0ba8565beb6bb93c # v1.1.0
    with:
      days: "14"
```

The job lists `refs/goodhunch/runs/` and deletes each ref whose name is digits and whose commit is older than `days`, 14 by default. It touches no other ref, and it needs `contents: write` and nothing else.

### Sticky comment

The comment is off by default. Turn it on with `sticky_comment: true` on the reusable workflow, or with the repository variable `DOCS_DRIFT_STICKY_COMMENT` set to `true` in this repository's own workflow. A separate `comment` job then keeps one comment on the pull request. It finds that comment by a hidden marker, `<!-- goodhunch:docs-drift:v1 pr=<owner>/<repo>#<number> ... -->`, and edits it in place on every run, so a pull request never collects a stack of bot comments. The job holds no key, never checks out the pull request, and gets only `contents: read` and `pull-requests: write`.

With the default token, the comment embeds the same hosted images as the check run, and in a private repository it links the artifact. The optional `attach_token` secret changes that. With it, the job runs `gh pr comment --attach`, which uploads each focus card as a GitHub attachment, so the images show inline in a private repository too. The comment then comes from the token's owner, and the job can do anything that token can do in your repository. Use a fine-grained token limited to this one repository, and leave `attach_token` unset unless you need inline images in a private repository.

### Stage 2 permissions

| Job | Token | Key |
| --- | --- | --- |
| `prepare` | `contents: read`, `pull-requests: read`, `actions: read` | No |
| `jev` | `contents: read` | Yes |
| `publish` | `contents: write` for run refs, `pull-requests: read`, `checks: write` | No |
| `comment` | `contents: read`, `pull-requests: write`, and it runs only with the comment on | No |

Stage 1 keeps `contents: read` and writes the same template to its job summary, without images.

## CLI reference

```text
docs-drift check  --diff <file|-> [--repo <dir>] [--fresh <dir>] [options]
docs-drift check  --base <git-ref> [--repo <dir>] [options]
docs-drift replay [--fixtures <dir>] [--stub] [options]
docs-drift smoke  [--overlays <dir>]
```

`render` and `publish-images` build the check run, the summary, and the comment from a finished report without calling Jev. `render --report <report.json>` writes the summary with `--summary` and the check run with `--check-run`. It also takes `--images`, `--image-refs html|attach`, and `--image-fallback-url`. The run context flags `--repo-slug`, `--head-sha`, `--run-id`, `--number`, and `--stage1-run-id` fill in its links. `publish-images --overlays <dir> --repo-slug <owner/repo> --run-id <id> --out <file>` commits the images to the run ref with `gh api` and writes their URLs. `check` takes `--summary` and the same context flags too.

`check` runs live Jev and needs `TYPESAFE_API_KEY`. To check your own branch locally, run `bun packages/docs-drift/src/cli.ts check --repo . --base origin/main`. Without the key it exits and asks you to pick a mode, and it never falls back to fake answers. `--stub` uses the offline heuristics and `--deterministic-only` runs the plain-code checks alone. `replay` accepts `--stub`, `--fixtures`, `--low`, `--high`, `--xray`, `--json`, `--overlays`, and `--png`. `smoke` sends real requests to `api.typesafe.ai` and prints the model, latency, tokens, cost, and request ID for each.

| Flag | What it does |
| --- | --- |
| `--repo <dir>` | Repository at the PR head, `.` by default |
| `--diff <file\|->` | Reads the PR diff from a file, or from stdin with `-` |
| `--base <ref>` | Builds the diff with `git diff <ref>...HEAD` inside `--repo` |
| `--fresh <dir>` | Fresh screenshot captures, laid out at the same paths as the repo |
| `--low <p>`, `--high <p>` | Routing thresholds, 0.30 and 0.75 by default |
| `--xray` | Reruns the top question with each doc section removed, on docs that aren't clear |
| `--json <file>` | Writes the JSON report |
| `--markdown <file>` | Writes the Markdown checklist |
| `--overlays <dir>` | Writes an SVG overlay per changed screenshot |
| `--png` | Also writes an annotated PNG next to each overlay when the fresh capture is a PNG |
| `--annotations` | Prints GitHub workflow annotation commands |
| `--check-run <file>` | Writes the `conclusion` and `output` of a Checks API check run |
| `--max-check-annotations <n>` | Caps check run annotations between 1 and 150, 50 by default for single-request uploads |
| `--summary <file>` | Writes the rich Markdown summary for a job summary, check run, or sticky comment |
| `--status-json <file>` | Writes the Commit Status `state` and 140-character `description` as JSON |
| `--inline-review <file>` | Writes diff-anchored inline pull request review comments as JSON |
| `--fail-on <level>` | `never` by default, `error` for deterministic errors, or `flag` for Jev flags too |
| `--max-candidates <n>` | Caps the docs sent to Jev, 25 by default |
| `--exclude <path>` | Ignores files under a repo-relative path, and you can repeat it |
| `--doc-glob <glob>` | Treats more files as docs, such as `site/**/*.html`, and you can repeat it |
| `--asset-parity <file>` | Checks declared copies of doc assets against their sources by SHA-256 |
| `--asset-parity-skipped <reason>` | Reports configured parity that had no trusted manifest, as `missing-from-base` or `unverified-base` |
| `--max-html-docs <n>` | Caps the HTML docs scanned, 50 by default |
| `--symlinks <file>` | Reads NUL-separated repo paths of symlinks left out of `--repo` and reports each entry matching a doc glob or without a known code, config, or image extension as skipped, which makes the check run neutral. An absolute entry or one with a `..` segment is logged and reported as `invalid-symlink-entry`. `--exclude` drops symlinks under its paths too |
| `--concurrency <n>` | Caps parallel text checks, 8 by default |

| Exit code | Meaning |
| --- | --- |
| `0` | The command finished. For `check`, `--fail-on` didn't trip. `--help` also exits 0. |
| `1` | `check` tripped `--fail-on`, `smoke` had a failed call, or the command hit a runtime error such as an unknown git ref. |
| `2` | Usage error, such as an unknown command or flag, a bad value, a missing `--diff` or `--base`, or a missing `TYPESAFE_API_KEY` in live mode. Running with no command prints usage and exits 2. |

## Limits

- The pixel diff and annotated PNGs decode 8-bit, non-interlaced PNGs. JPEG screenshots still go to Jev and get SVG overlays, but they skip the pixel diff and get no annotated PNG.
- Without pixel-diff regions from two same-size PNGs, the layout and label checks keep their scores but get no box, because Jev would have nothing to compare against in the fresh image alone.
- Identifier extraction recognizes explicit CLI flag definitions (`--flags` in `.option`, `parseArgs`, `add_argument`, `click.option`, Go `flag`, `pflag`, cobra, and `FlagSet` receivers, Rust clap `long`, argv checks, and shell `case`/`test`), statically resolvable array or object option registries that feed an option loop in the same package, product env accessors, config keys, package-scoped scripts, and public exports. Flags registered through dynamic or indirect variables (like `pathOpts.ExplicitFileFlag`) aren't extracted as literal flag names.
- docs-drift reads shell scripts one line at a time and recognizes `case` arms and `[ "$1" = "--flag" ]` tests. Scripts that parse options with `getopt` long-option strings aren't recognized.
- HTML support reads static markup. docs-drift skips HTML with a `<meta name="generator">` tag, HTML whose average line runs past 500 characters, and HTML over 1 MB, and it scans at most 50 HTML docs per run, docs the PR changed first. The report lists every skipped file. Pages that build their text at runtime from JSON or a framework bundle only expose their static text and image paths.
- docs-drift doesn't capture screenshots. You supply fresh captures with `--fresh` or a stage 1 workflow step.
- For fork PRs, GitHub doesn't say which PR a stage 1 run belongs to, so stage 2 needs exactly one open PR with that head commit.

[How it works](docs/how-it-works.md) lists the rest, along with library use and the Bun workaround in the live runner.
