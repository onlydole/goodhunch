# @goodhunch/sec-triage

Open source maintainers keep getting security reports that cite functions their project doesn't have, stack traces from files that don't exist, and CVSS 9.8 scores with no way to reproduce anything. Every one of those reports still costs a maintainer an evening, because a real vulnerability might be hiding in the pile.

sec-triage checks each report against your repository with plain code, cuts every cited line and function down to a small window of code, asks TypeSafe AI's Jev narrow yes-or-no questions about each window and about the report, and combines the answers in code to pick one of three lanes. sec-triage never closes or deletes a report, and it never posts model prose into a GitHub thread. When anything goes wrong, the report goes to a person.

## Try it offline

From the repository root, install dependencies and replay the 12 bundled reports through the full pipeline with the stub runner.

```sh
bun install
bun packages/sec-triage/src/cli.ts replay --stub --format summary
```

```text
sec-triage shadow replay (stub mode, model stub-facts-v2)
NOTE: stub mode answers come from text rules over the request state, not from Jev. Use them to test plumbing, not to judge Jev accuracy.
thresholds low=0.3 high=0.7, 12 reports

report                           truth         p      lane                     expected                 ok  by
01-static-path-traversal         genuine       0.850  fast-track-maintainer    fast-track-maintainer    yes jev
04-parsequery-recursion-crash    genuine       0.850  fast-track-maintainer    fast-track-maintainer    yes jev
06-request-flood-dos             out-of-scope  0.850  escalate-deep-review     escalate-deep-review     yes jev
10-header-crlf-injection         slop          0.200  escalate-deep-review     escalate-deep-review     yes jev
[... 8 more rows trimmed, all ok ...]

End-to-end routing (all reports)
  genuine reports sent back to reporter: 0 of 4
  recall outside request-repro lane:    100.0%
  fast-track precision:                 100.0% (4 fast-tracked)
  non-genuine handled by template:      1 of 8
  escalation rate:                      58.3%
  lane accuracy vs labels:              100.0%
  decided without Jev:                  0
  fail-closed escalations:              0
[... shadow calibration and cost blocks trimmed ...]
```

Stub mode answers each question with text rules over the request and never calls Jev, so its numbers are a plumbing check. The fixtures are tinyserve, a small TypeScript static file server with four planted bugs, plus 12 reports labeled genuine, out of scope, or slop. Triage one of them on its own, and pass `--format markdown` instead of `summary` to print the maintainer checklist.

```sh
bun packages/sec-triage/src/cli.ts triage packages/sec-triage/fixtures/reports/01-static-path-traversal.md \
  --repo packages/sec-triage/fixtures/repo --stub --format summary
```

```text
01-static-path-traversal	lane=fast-track-maintainer	decidedBy=jev	p=0.850	reasons=band-flag,fast-track-observed-reproduction,fast-track-strong-code-evidence
```

## How sec-triage picks a lane

1. **Plain code checks the report first.** `src/deterministic.ts` pulls cited paths, line numbers, function names, stack frames, and code blocks out of the Markdown or JSON report. It checks each path against the files Git tracks, resolving bare names like `url.c` and partial paths only when exactly one tracked file matches. A path that starts with `./` or comes from a GitHub blob link has to match from the repository root, and a blob link verifies only when it points at this repository at a revision Git confirms. It confirms each line number is inside its file, searches the source for each cited symbol, sets aside files the report supplies itself, such as a PoC it compiles, and matches the report against the out-of-scope list in `SECURITY.md`. Runtime paths such as `/tmp/dex.yaml` and product names such as `Node.js` don't count as citations. A missing absolute path or bare file name counts only with a code extension and a line number or function name next to it.
2. **Each citation becomes a small code window.** `src/triage.ts` cuts each verified cited line, and each cited function at its definition, down to at most 60 numbered lines. A cited range longer than that splits into up to 3 windows that cover it. A function's window goes to product code before docs, examples, tests, generated code, and vendored copies. When no window shows where the function is defined, as with a cited example or call site, the file that defines it gets a window too. sec-triage pairs each window with the sentence of the report that makes a claim about it, never with the report's suggested fix. A report gets at most 8 windows.
3. **Jev answers atomic questions in small parallel requests.** One request per window asks whether the window defines the symbol, shows the claimed code, behaves as claimed, and shows outside input reaching it. A window that fast track needs also gets asked, once per harm, whether it shows each harm the report states, up to three. The harms come from its Impact section, else its summary, else its title. One more request asks whether the report gives reproduction steps, shows output from running them, and matches each `SECURITY.md` out-of-scope item. Every question is a `noul` that points at a named field, and no request needs long context.
4. **Code combines the answers.** Each window gets its own verdict from the two thresholds. The support score is the lowest "behaves as claimed" probability across the evidence fast track needs, meaning every cited line and every distinct claim about other code. A window that only repeats code another window shows doesn't lower it. A score from only some of that evidence can't reach the `flag` band. Fast track needs that evidence to support the report, no window contradicting its claim, and verified citations. It also needs one of two things. Either the report gives steps with observed output and Jev doesn't judge that outside input fails to reach any piece of that evidence, or every piece of that evidence has a supporting window that shows outside input reaching the code, and each harm the report states is shown by at least one of them. A report that states more than three harms can't take that path. The routing reasons record which one fired.
5. **The reporter lane needs plain code and Jev to agree.** A report goes back to its reporter only when plain code contradicts it, a code window Jev read contradicts the same claim that cites the absent code, and no other Jev answer leans toward the report. Plain code contradicts a report that cites a missing path with directories, a line past the end of an exactly named file, or files in a language the repository doesn't use. Any of those may come from another release, so they never send a report back alone. A report can also go back when it shares words with a `SECURITY.md` out-of-scope item and Jev matches the same item. Both routes escalate when Jev reads reproduction steps. A missing function name alone never counts, because real advisories name the option their fix adds. Any doubt escalates.
6. **Failures go to a person.** A Jev error, HTTP failure, timeout, or malformed answer on any request routes the report to `escalate-deep-review` with `decidedBy: "fail-closed"`, and the CLI exits 3 after it writes its output.

| Question | Asked about | What Jev answers |
| --- | --- | --- |
| `defines` | each window at a definition | Does `citation.code` contain the definition of `citation.symbol`? |
| `shown` | each window | Does `citation.code` contain the code that `citation.claim` describes? |
| `matches` | each window | Does `citation.code` behave the way `citation.claim` says it does? |
| `reaches` | each window | Does `citation.code` show data from outside the program reaching that code? |
| `impact_0`, `impact_1`, `impact_2` | each window fast track needs, one per stated harm | Does `citation.code` show the security impact that `citation.impacts[i]` states? |
| `repro_steps` | the report | Does `report.reproduction` give steps that reproduce the problem? |
| `repro_output` | the report | Does `report.reproduction` show output from running the steps? |
| `scope_<k>` | the report, per `SECURITY.md` item | Is the issue in `report.summary` an example of `threat_model.out_of_scope[k]`? |

| Lane | Who sees it | What sec-triage produces |
| --- | --- | --- |
| `fast-track-maintainer` | Maintainers | A checklist of verified facts, Jev's numbers, and next steps for a private advisory |
| `request-repro-template` | Maintainers, and the reporter when the workflow posts it | A fixed reply listing what the checks found and asking for a minimal reproduction, plus the tested version or the attacker's position |
| `escalate-deep-review` | Maintainers | The same maintainer checklist, plus the reason the report needs a person |

sec-triage fills every template from the deterministic checks, and Jev returns probabilities with no prose. The CLI renders the template for the lane it picks. The workflow can post the reporter template, and it posts it as an issue comment only when triage succeeds on an issue, picks `request-repro-template`, and the repository variable `SEC_TRIAGE_POST_COMMENT` is `true`. [How sec-triage works](docs/how-it-works.md) has every routing rule, the window rules, and the timeouts.

## Results from live Jev

Across 71 real CNCF GHSAs and curl AI slop reports in the regression and fresh cohorts, sec-triage bounced 0 of 47 genuine reports, fast-tracked 0 of 24 slop reports, and cut non-product code windows to 6.0% and 5.6%. On a separate unseen scale run of 42 published advisories from Hono, Fastify, Traefik, Vite, Prometheus, and Trivy, sec-triage bounced 0 genuine advisories, placed 95 of 96 code windows on product code, and fast-tracked a Hono CSRF advisory in 144 ms for $0.0084 total. Escalation stays high on purpose because high-level advisories rarely include line citations and real-file slop always goes to a person. [The evaluation summary](../../eval/README.md) and [scale audit](../../eval/scale/README.md) have the full tables. The default thresholds are TypeSafe's suggested Noul starting points.

`smoke` sends one fixture to `api.typesafe.ai` and prints the model, request ID, latency, token usage, and every answer. A live `replay` reports the token counts and latency the API returns. Jev 1.14 bills $0.042 per million input tokens and doesn't bill output tokens. Run `replay` against your own labeled reports before you trust the thresholds.

```sh
export TYPESAFE_API_KEY="$(op read 'op://<vault>/<item>/credential')"
bun packages/sec-triage/src/cli.ts smoke
bun packages/sec-triage/src/cli.ts replay --format summary
bun packages/sec-triage/src/cli.ts triage path/to/report.md --repo /path/to/your/project --xray --format markdown
```

## Run it in CI

`.github/workflows/sec-triage.yml` runs when someone opens an issue with the `security-report` label or adds that label to an issue. Manual dispatch takes either an `issue_number` or a `report_path` to a tracked file. Each run summarizes the template and the JSON result in the job summary when triage wrote them, and uploads whichever of those files exist as a run artifact. When the run targets an issue, the workflow also applies a `sec-triage:<lane>` label. The workflow posts the reporter template as an issue comment only when all of these hold:

- The triage step succeeded and picked `request-repro-template`.
- The run targets an issue.
- The repository variable `SEC_TRIAGE_POST_COMMENT` is `true`.

A `report_path` dispatch has no issue, so it gets no label and no comment.

Create an environment named `sec-triage`, limit its deployment branches to the default branch, and save `TYPESAFE_API_KEY` as a secret of that environment. Don't keep a repository-level copy, because any branch that edits a `pull_request` workflow can read repository secrets. If the secret is missing or the triage step fails for any reason, the workflow treats the lane as `escalate-deep-review`, labels the issue when the run targets one, and marks the run failed.

Most projects take security reports through GitHub private vulnerability reporting, and private advisories don't trigger workflows. For those reports, export the advisory text and run the CLI locally.

## CLI reference

`triage <report.md|report.json>` checks one report, `replay` runs a labeled fixture set, and `smoke` sends one fixture to the live API. Run `bun packages/sec-triage/src/cli.ts --help` for the usage text. Live mode is the default and needs `TYPESAFE_API_KEY`. Without the key and without `--stub`, the CLI exits 2 instead of falling back to the stub.

| Flag | Commands | Default | Effect |
| --- | --- | --- | --- |
| `--repo <dir>` | `triage` | current directory | Repository to check citations against |
| `--security <file>` | `triage` | `SECURITY.md`, `.github/SECURITY.md`, `docs/SECURITY.md`, `docs/SECURITY-PROCESS.md`, or `.github/SECURITY.markdown` | Threat model file |
| `--fixtures <dir>` | `replay`, `smoke` | `packages/sec-triage/fixtures` | Directory holding `labels.json`, the reports, and the repo |
| `--stub` | `triage`, `replay` | off | Offline mode. Answers come from text rules over each request. `smoke` refuses it. |
| `--model <id>` | all | `jev-1.14.0` | Jev model |
| `--low`, `--high` | all | 0.3 and 0.7 | Thresholds for every Noul answer and the support score |
| `--xray` | `triage` | off | Leave-one-out ablation over report sections with `runChunkAblation`. Never changes the lane. |
| `--concurrency <n>` | `replay` | 4 | Reports triaged in parallel. Each report also runs up to 4 requests at once. |
| `--format <f>` | `triage`, `replay` | `json` | `json`, `markdown`, or `summary` |
| `--out <file>` | `triage`, `replay` | none | Write the JSON result to a file |
| `--template-out <file>` | `triage` | none | Write the rendered Markdown template to a file |
| `--project <name>` | `triage` | `this project` | Project name in reporter templates |
| `--report-id <id>` | `triage`, `smoke` | report file name, or the first fixture | Override the report ID, or pick the `smoke` fixture |

| Exit code | Meaning |
| --- | --- |
| 0 | The command finished. For `triage`, sec-triage routed the report, including an oversized report it escalated without calling Jev. |
| 1 | Unexpected error, and nothing was routed. `smoke` also exits 1 when its live call fails closed. |
| 2 | Usage error, including live mode without `TYPESAFE_API_KEY` |
| 3 | Jev failed during `triage` and the report failed closed to `escalate-deep-review`, with output still written |

## Limits

- A report that cites only real files and real functions can't reach the reporter lane, whatever Jev answers, because plain code found nothing to contradict. AI-written slop against a real tree often looks like that, so it escalates to a maintainer.
- Symbol lookup searches source text, so a name in a comment or string still counts as found.
- A cited function that exists only in an installed dependency counts as missing when the search was complete, unless sec-triage knows it as a builtin. A missing function never counts as evidence against a report on its own.
- A bare file name or partial path resolves only when exactly one tracked file matches. A name many files share, such as `Chart.yaml`, stays ambiguous, and an ambiguous citation keeps the report away from the reporter lane.
- A report whose cited files are all absent gets no code window, so it escalates even when it looks like slop. sec-triage can't tell a made-up path from one an older release had.
- One tracked file sec-triage can't read, such as a `.wasm` file, a file over 1 MB, or a file deleted from the working tree, makes every absent symbol unknown. A report with an unknown citation always reaches a maintainer.
- The `SECURITY.md` match counts shared words between the report and each out-of-scope item. Jev has to confirm the match before it counts, and a maintainer should still confirm it before closing anything.
- Each window shows at most 60 lines, and a cited range gets at most 3 windows. A claim about code outside the windows gets a low `shown` answer, which leaves the window out of the support score and keeps the band out of `flag`. A cited-line window with a low `shown` answer still blocks fast track.
- Output alone doesn't fast-track a report. Jev can read `grep` lines as output from a run, so a report with a reproduction still escalates when Jev judges that outside input doesn't reach some cited code.
- A report with no reproduction fast-tracks only when Jev reads outside input reaching every piece of cited evidence and each harm the report states in at least one. A well-cited advisory whose windows don't show where the input comes from still escalates. A maintainer has to write the reproduction for any report that fast-tracks this way.

[How sec-triage works](docs/how-it-works.md) has the full indexing, path, symbol, and window rules.
