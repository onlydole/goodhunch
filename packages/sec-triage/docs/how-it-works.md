# How sec-triage works

The [sec-triage README](../README.md) covers the main path. This page holds every rule, threshold, and timeout behind it, in pipeline order.

## Repository index

`indexRepo` in `src/deterministic.ts` builds the list of files sec-triage checks citations against.

- In a Git checkout, sec-triage takes source and policy text only from files Git tracks, so it never picks up an ignored or untracked file under `--repo`. sec-triage stops with an error if `git ls-files` fails, and it refuses to fall back to a directory walk when `git rev-parse` can't confirm whether `--repo` is a checkout.
- Outside a Git checkout, sec-triage walks the directory and skips `.git`, `node_modules`, `dist`, `build`, `out`, `coverage`, `vendor`, `target`, `.next`, `.turbo`, `.venv`, and `__pycache__`.
- In a Git checkout, tracked files in those directories get searched like any other file. Dependencies the repository tracks, such as a `vendor/` directory, count as part of the repository.
- The index stops at 50,000 files. Tracked files under `vendor/`, `build/`, and the other directory names the walk skips go last, so the cap drops them before it drops the project's own source. A truncated index makes citations unknown.
- A submodule counts as an opaque directory, so citations inside it count as unknown.
- sec-triage reads the report file and a `--security` file outside `--repo` as given, tracked or not.

## Threat model file

`--security` defaults to the first of `SECURITY.md`, `.github/SECURITY.md`, `docs/SECURITY.md`, `docs/SECURITY-PROCESS.md`, or `.github/SECURITY.markdown` in the repository. A file inside `--repo` has to be one sec-triage indexed and can read, which in a Git checkout means a tracked file. sec-triage won't follow a `--security` path that goes through a symlink inside the repository. The policy text goes to Jev whenever sec-triage calls Jev, and a template can quote the out-of-scope items a report matches.

The out-of-scope match compares the report's prose, with code blocks removed, against each out-of-scope item in the policy. An item matches when at least 3 of its words appear in the report and those words make up at least 30% of the item's words. The maintainer checklist labels these matches as word overlap and asks the maintainer to confirm before closing anything.

## Path checks

sec-triage pulls paths from prose, backticked spans, GitHub blob URLs, stack frames, and the `--- a/` and `+++ b/` headers of a diff, in prose or in a diff block. Some tokens look like paths but aren't, and sec-triage drops them.

- A token followed by `(`, such as `express.json()`, is a call.
- Markdown backslash escapes outside code spans are undone first, so `exploit\_server.py` reads as `exploit_server.py` and the backslash never becomes a directory separator. Inside a code span the backslash stays, because Markdown shows it there.
- A backticked span that starts with a command word, such as `` `python redirect_server.py` ``, is a command.
- A system header in angle brackets, such as `<stdio.h>`, comes from the toolchain.
- A template such as `.argocd-source-<app-name>.yaml` is a pattern for many files.

Resolution follows these rules.

- sec-triage refuses cited paths that escape the repository.
- A relative path tries an exact match first. When that misses, a partial path such as `src/streamable.ts` resolves to the one tracked file it ends. A bare name such as `url.c` always needs exactly one tracked file with that name, even when one copy sits at the root. A name or tail that several files share is `ambiguous`, which counts neither for nor against the report.
- A path that starts with `./`, and the path in a GitHub blob link, are anchored at the repository root. Only the exact path counts. When it misses and another file ends with the same tail, the citation is `ambiguous`.
- A GitHub blob link also names a repository and a revision. It verifies only when the repository matches the checkout's GitHub `origin` and Git confirms the revision. For a file the checkout has, the file at the linked ref must hash the same as the indexed file. For a file it lacks, the ref must be the checked-out commit. Any other link is `unresolved`, which counts as neither verified nor absent, and gets no code window. A link to another repository is `unresolved` even when local files share its tail, so `https://github.com/acme/project/blob/main/SECURITY.md` never reads as an ambiguous local `SECURITY.md`.
- A relative path of three or more segments whose first segment is the project's name, such as `curl/packages/OS400/os400sys.c`, drops that segment. The project's names are the checkout's directory name and the repository name in its `origin` URL.
- A bare name that the report supplies itself is a `reporter-file` and never counts as a citation. That covers a file a shell command in the report runs or writes, a file the prose says to save, create, compile, or attach, a file listed under an attachments or PoC heading, and conventional names such as `poc.c` or `exploit.py` that the repository doesn't track.
- Absolute paths under the checkout's own root have to match exactly, whether they spell the root as `--repo` gave it or with its symlinks resolved. Suffix matching resolves any other absolute path, such as `/usr/src/app/src/static.ts`, only when exactly one repository file matches.
- An absolute path that matches no tracked file and starts at `/tmp`, `/var`, `/etc`, `/proc`, `/dev`, `/sys`, `/run`, or `/private`, or runs through a hidden directory such as `~/.kube`, is a `runtime-path`. It names a place on a running machine, such as `/tmp/dex.yaml`, so it never counts as a citation. A deployed copy of the source still counts as missing when it reads as a source citation, as described next.
- A missing absolute path or a missing bare name, with or without backticks, counts as a citation only with source-citation context. It needs a code extension, not a data or markup one such as `.yaml` or `.html`, and a line number or a function name such as `parse_header()` on the same line next to it. An absolute path also needs an extension the repository uses. Otherwise it's neutral, so `/opt/demo/preferences.yaml`, a system library in a stack frame from another language, and a backticked `Node.js` count neither for nor against the report. `/srv/app/lib/url.c:1147` in a C repository and `http_parser.c:212` in a Go repository still count. A relative path with a directory always counts.
- Each cited line number has to fall inside its file. A path counts as verified when sec-triage finds the file and any cited line is in range. A line past the end of an exactly named file counts as absent, the same as a missing path. A line past the end of a file that a bare name or partial path guessed doesn't count either way.
- A path cited through a tracked symlink below the root stays unknown when the path is absolute or written from the repository root.

## Symbol search

sec-triage pulls symbols from backticked names, from calls inside backticked code such as `` `Curl_urldecode(path, 0)` ``, from bare `name()` calls in prose, and from stack frames. Names join with `.`, `::` for Rust and C++ paths, or `->` for C member access.

- A dotted name needs every segment in the same file, so `UserRepository.findByName` needs both `UserRepository` and `findByName`.
- A `->` name such as `co->expires` needs both sides in the same file.
- A `::` path such as `goose::session::import_session` needs the leaf in the file and its parent, `session`, in the file or in the file's path. Crate and module names usually appear only in directory names and `use` lines.
- A plain backticked lowercase word such as `` `getparameter` `` is a weak symbol. It counts as a citation only when the repository defines it, because an absent English word proves nothing.
- A backticked lowercase dotted name with no call, such as `` `catalog.location.delete` ``, is a weak symbol too. It may be a permission or config key, so it counts once the repository has it and never counts as missing.
- A backticked host name such as `` `gerrit.example` `` or `` `api.example.com` `` is never a symbol. That covers a lowercase dotted name with no call whose last label is a reserved name (`example`, `test`, `invalid`, or `localhost`) or a common top-level domain such as `com` or `org`. Names inside a URL are never symbols either. A call such as `` `pattern.test()` `` is still a symbol.
- A definition is a `function`, `class`, `def`, `fn`, `func`, `struct`, or similar declaration, an assignment of a function, or a name followed by its parameters and a body. A Go method counts too, with its receiver before the name and any result list after it, as in `func (c *ImageService) PullImage(ctx context.Context) (string, error) {`. A definition starts on the line that names it and may run up to 20 more lines, so a C signature with one parameter per line still counts. A parameter list or return type never crosses a `;`, so a forward declaration or a call statement never borrows the brace of a later block. Comments never define a name. `/* */` and `//` comments are skipped outside strings, and `#` comments are skipped only in Python, Ruby, shell, YAML, and TOML files, so `#define` in C stays code and `/* let libcurl decide */` never defines `libcurl`. Symbol lookup and code windows use this same search, so a file listed as defining a symbol always gets its definition window.
- The files that define or use a symbol are listed product code first. Docs, examples, tooling under a hidden directory such as `.github/`, and JSON, YAML, and TOML data files come next, then tests, generated code, and vendored copies, each kept in index order. Tests mean files such as `*_test.go`, `*.test.ts`, and `test_*.py`, and directories such as `test/`, `integration/`, `e2e/`, `testdata/`, and `fixtures/`. Generated code means files such as `*.pb.go`, `*_pb2.py`, and `zz_generated*`, and `generated/` directories. Vendored copies mean `vendor/`, `third_party/`, `node_modules/`, and similar directories.
- A file name such as `fix_cookie_uaf.patch` is never a symbol.
- Symbol lookup searches source text, so a name in a comment or string still counts as found. Only code defines it.
- A name that shows up only in docs or in files with an unfamiliar extension counts as unknown, and unknown citations always reach a maintainer.
- A cited function that exists only in an installed dependency isn't found, and it counts as missing when the search was complete, unless sec-triage knows it as a builtin. The builtin list in `src/deterministic.ts` covers names such as `JSON.parse`, `path.join`, `decodeURIComponent`, `ValueError`, `fmt.Errorf`, and `memcpy`.

sec-triage calls a symbol missing only when it could read every tracked file that might hold code. One tracked file it can't read makes every absent symbol unknown, and a report with an unknown citation never goes back to the reporter. The complete-search rule covers these files:

- Compiled or compressed files such as `.wasm` and `.gz`.
- Files over 1 MB.
- Files deleted from the working tree.
- Files past the search budget of about 64 MB of text outside recognized source files. Once sec-triage has read that much, it skips the rest of those files, and a skipped file has the same effect.
- A tracked symlink, whatever its name, unless it resolves to a tracked file or directory that is still a file or directory in the working tree. A link with a source file name that points at an image or another asset counts too.

Untracked files under a linked directory go unsearched, like untracked files anywhere else. Unreadable images, fonts, media, design files, and lockfiles don't count against the search when sec-triage recognizes their file names and the working tree still holds a file there, or nothing.

## Reproductions

sec-triage classifies each code block as a stack trace, an HTTP request, a shell command, a script, or something else. A shell command, an HTTP request, or a script of at least two lines counts as a runnable reproduction when it has no placeholders. Placeholders include tokens such as `<TARGET>`, `<your-host>`, `[PAYLOAD]`, `attacker.com`, and `VULNERABLE_ENDPOINT`.

## Code windows

`buildCodeWindows` in `src/triage.ts` turns citations into small, named windows of code. Every window holds numbered lines and the claim Jev checks it against.

- A verified path with a cited line gets a `cited-line` window of 15 lines on each side of the cited range.
- A cited range too long for that context, but no longer than one window, gets one window centered on it.
- A cited range longer than one window splits into up to 3 consecutive windows that cover it with no gap, so `lib/cookie.c:822-925` becomes two windows. Jev sees each part, and the request state carries the whole range as `cited_lines`. The parts form one evidence unit, described under the routing rules. A range longer than 3 windows counts as a citation Jev couldn't see.
- A cited symbol that the repository defines gets a `definition` window that starts 3 lines above the definition.
- A cited symbol the repository only uses gets a `usage` window of 20 lines on each side of its first use, while there is room.
- When no window holds the line where a symbol is defined, the file that defines it gets a `definition` window too. A cited call site such as `src/handler.ts:2`, or a cited `examples/demo.ts`, that calls `formatValue()` would otherwise hide `src/format.ts`, where the behavior lives. A cited window that holds the definition line needs no second one. Product files come first, then a file whose path shares more words with the report. When two product files tie, the placement is ambiguous, and the report escalates with `citation-ambiguous`.
- When product code uses a symbol, a test file the report doesn't cite never counts as its definition. A `*_test.go` mock of an external interface gets no definition window and never shows up as uncovered. A test file the report cites keeps its definition window, and so does a symbol that only tests use.
- Defined symbols get windows first, with functions and methods ahead of type, struct, interface, enum, and constant declarations. A report that names many data types can't push the code that runs past the window cap.
- A symbol's window goes to the first candidate file in this order. A file the report cites comes first, even when it isn't among the first 20 files that use a plain name. Then product code before docs, examples, tooling, data files, tests, generated code, and vendored copies. Then a file that defines the symbol before one that only uses it. Then a file whose path shares more words with the report, so a report about "image pull handlers" finds `images/image_pull.go` before an instrumentation wrapper. Common layout names such as `src`, `lib`, `pkg`, and `internal` don't count as shared words. Index order breaks any tie that remains.
- A symbol the report names only in its suggested fix gets no window and never becomes a window's subject, because the fix names the change, not the bug. A symbol in the summary or the title still gets one.
- Every window holds at most 60 lines, and a report gets at most 8 windows. Cited lines, cited ranges, and defined symbols that don't fit, or whose file sec-triage can't read, show up under the maintainer checklist's "Citations Jev couldn't see" heading and keep the report with a maintainer. A usage window that doesn't fit is dropped quietly, because plain code found the name.
- A file cited without a line number needs no window of its own. sec-triage confirmed the file exists, and any cited symbol inside it gets its own window.

### Claims

A window's claim is the sentence of the report Jev checks it against.

- sec-triage splits the prose into paragraphs, each list item into its own unit, and each unit into sentences, so one bullet never borrows the next one's text. A table row, a metadata line such as `**File:**`, `**CWE:**`, or `CVSS: 9.8`, and a pasted log line are each their own unit too, so a report's header fields never run together into one long sentence.
- A sentence is a candidate when it names the window's file or its symbol. Pasted code, pasted tool output, metadata lines, table rows, and sentences about the report itself, such as "This response uses the details you provided", are never candidates. Tool output means a sanitizer frame, a line that starts with a tag such as `[ERROR]`, `[CALLSITE_HIT]`, or `[+]`, or a line with three or more `key=value` fields. A reference such as `[CVE-2024-1234]`, `[Note]`, or `[1]` isn't a tag. A metadata line is a key such as `File`, `CWE`, `CVSS`, `Severity`, or `Affected versions` followed by a short value, and a labeled sentence such as `**Impact:** An attacker can read any file` stays a candidate.
- A sentence with at least five words outside backticks and paths always beats a bare reference such as "`fn()` at file:12". Among the rest, naming the symbol counts 4, naming the file counts 3, and a parsed reference to the cited line of that file, such as `src/net.ts:10`, `src/net.ts at line 10`, or `line 10 of src/net.ts`, counts 2 more. A number that only equals the line, such as "10 seconds", earns nothing. A sentence names a file only when it names the complete path, so `src/legacy/net.ts:10` never names `src/net.ts` or `net.ts`. For a cited line, a sentence that names another cited file and not this one loses 3, because it describes different code. The earliest sentence wins a tie.
- The next sentence joins a claim shorter than 120 characters. Claims stop at 600 characters. Without a candidate, the claim is the report's title.
- Headings and suggested-fix sections never supply a claim, because a fix describes code that doesn't exist yet. One classifier, `sectionKind`, reads every heading and label line for claims, for the impact, and for absence evidence. A Markdown heading, a bold line, or a plain line starts a fix section only when it is just a fix label. A label is a fix, remediation, recommendation, mitigation, patch, solution, suggestion, proposal, or workaround, with an optional "suggested", "proposed", "recommended", or "possible" in front, as in `## Suggested fix`, `**Mitigation**`, `Suggested Remediation 🩹`, or `Workarounds:`. With one of those words in front, a direction, change, or approach counts too, as in `## Suggested direction`. A heading that only uses one of those words, such as `## Patch endpoint drops audit events`, stays a claim, and so does prose such as "The proposal parser drops fields". The title never starts one, so "Incomplete fix for CVE-2026-0001" keeps its summary. A Markdown fix section ends at the next Markdown heading. A section a plain line opened also ends at a plain line that names another part of a report, such as `Impact` or `Credits`. A single line such as `Recommendation: replace strcpy` drops on its own.

## The Jev requests

`planTriage` in `src/triage.ts` builds one small `jev-1.14.0` request per window, plus one about the report. Each request's state is structured JSON with named fields, and every question is a `noul` with `true` and `false` criteria that points at one of those fields. The requests run in parallel, four at a time.

A window request's state holds `report_title` and a `citation` object with `file`, `lines`, `cited_line` when there is one, `cited_lines` when the window is one part of a longer cited range, `symbol` when there is one, `claim`, `impacts` when the window belongs to an evidence unit, and `code`.

`impacts` lists the distinct harms the report states, in order, extracted in code, and every window in a report gets the same list. They come from the report's Impact section. That section starts at a heading that is just `Impact`, `Security impact`, or a close variant, at a label line such as `Impact:` or `**Impact**`, or at an inline label such as `Impact: An attacker can`. A heading such as `## Impact of the proposed fix` doesn't start one. Inside the section, a sentence's text before any cue is one harm, and each clause after a cue such as "which allows", "leading to", ", so", or "an attacker can" is another. A disclaimer such as "This is not an authentication bypass", "The data plane is not affected", "An attacker cannot read other tenants' data", or "There is no security impact" states no harm and is left out. When a sentence sets a disclaimer against a harm with "but", "however", or "although", only the harm stays. Harms such as "Legitimate users cannot connect" or "The server does not validate the length" still count. A leading condition before a cue, such as "When TLS is enabled," or "In multi-tenant clusters,", isn't a harm of its own, so "When TLS is enabled, a remote attacker can exhaust memory" states one harm. Without an Impact section, only the summary's cue clauses count, and with none the title stands in. A claim's own harm clause never joins the list, so a window that shows a minor harm such as a failed request can't back a report whose Impact section claims private data disclosure. Each of up to three harms gets its own question, `impact_0` about `citation.impacts[0]` and so on. When the Impact section, or the summary without one, states more than three, `impacts` is left out, no impact question is asked, and fast track on code evidence isn't available.

| Question | Asked for | Instructions |
| --- | --- | --- |
| `defines` | `definition` windows | Does `citation.code` contain the definition of `citation.symbol`? |
| `shown` | every window | Does `citation.code` contain the code that `citation.claim` describes? |
| `matches` | every window | Does `citation.code` behave the way `citation.claim` says it does? |
| `reaches` | every window | Does `citation.code` show data from outside the program reaching the code that `citation.claim` describes? |
| `impact_0`, `impact_1`, `impact_2` | windows in an evidence unit, one per stated harm up to three | Does `citation.code` show the security impact that `citation.impacts[i]` states? |

The report request's state holds `report.title`, `report.summary`, `report.reproduction`, `report.observed_output` when the report has an output section, and `threat_model.out_of_scope` when `SECURITY.md` lists out-of-scope items. The summary is the report's prose outside its reproduction and output sections, cut at 3,000 characters. The reproduction is the report's reproduction section, else its code blocks and numbered steps, else its prose, cut at 6,000 characters. The observed output is every section with a heading such as "Observed output", "Actual result", or "Stack trace", cut at 6,000 characters. A section that only describes expected output never counts, and neither does the title's own section, so a report titled "Crash in parser" keeps its opening prose in the summary. sec-triage sends at most 12 out-of-scope items, each cut at 300 characters.

| Question | Instructions |
| --- | --- |
| `repro_steps` | Does `report.reproduction` give steps that reproduce the problem? |
| `repro_output` | Does `report.reproduction` show output from running the steps? With an output section, it asks whether `report.reproduction` or `report.observed_output` shows that output. |
| `scope_<k>` | Is the issue in `report.summary` an example of `threat_model.out_of_scope[k]`? |

The criteria for every question live in `buildCitationQuestions` and `buildReportQuestions`.

Every request is small by construction, so none needs long context. sec-triage still estimates tokens at three characters per token and sends `TypeSafe-Danger-Zone-Long-Context: true` for a request whose estimate passes 30,000 tokens per question or 62,000 per request, as a last resort. A report whose own text passes an estimated 240,000 tokens escalates with reason `deterministic-oversized-report` and `decidedBy: "deterministic"`, without a Jev call. The CLI exits 0 for that result.

## Response validation

sec-triage fails closed with reason `jev-malformed-response` unless every request passes every check.

- Every question sec-triage asked comes back as a `noul` answer with a probability from 0 to 1.
- The response envelope includes a model name and non-negative token counts.

## Routing rules

Code combines the answers, and one pair of thresholds applies to every answer. A probability at or above `high` reads as yes, one below `low` reads as no, and the band between goes to a person. The defaults are 0.3 and 0.7, TypeSafe's suggested starting points for a Noul.

Each window gets a verdict.

- `not-shown` when `shown` is below `low`, or a definition window's `defines` is below `low`.
- `supports` when the window shows the claimed code, meaning `shown` and, for a definition window, `defines` are at or above `high`, and `matches` is at or above `high`.
- `contradicts` when the window shows the claimed code and `matches` is below `low`.
- `unclear` otherwise.

Each window is also `required` or `supplementary`. Every `cited-line` window is required, and so is every definition window, unless a cited-line window both holds its definition line and is checked against the same claim. Sharing a few lines of context with a cited window isn't enough. A usage window repeats code another window shows, so it's supplementary. When a report has only usage windows, all of them are required.

The required windows form evidence units. Each cited-line window is its own unit, except that the parts of one long cited range form a single unit, because the claim names code somewhere inside the range. The claim of each other required window is a unit too, even when a cited line makes the same claim, because the cited window doesn't show that window's code. Any window other than a cited line that is checked against the same claim can support it. A unit's score is the highest `matches` among its windows that show the claimed code. The support score is the lowest unit score, so it reaches `high` only when every scored cited line and every scored distinct claim does, and it never depends on floating point averaging. A supplementary window never lowers it. `decideBand` in `@goodhunch/core` splits it into `clear`, `uncertain`, and `flag`. When no window shows the claimed code, the report has no support score and its band is empty, with reason `no-code-evidence`.

A unit with no window that shows the claimed code, meaning no window with `shown` and, for a definition, `defines` at or above `high`, has no score. `jev.unscored` counts these units. The support score leaves them out, because a window Jev couldn't see the code in has no `matches` answer worth reading, and scoring it as 0 would treat a misplaced window as a contradiction and push the report toward the reporter lane. A score from only some units can't flag, though. When any unit is unscored and the score reaches `high`, the band is `uncertain` with reason `band-partial-evidence`. That changes no lane, because fast track needs every unit supported, but the maintainer checklist no longer shows a `flag` that half the evidence never backed.

sec-triage checks the lanes in this order.

1. **Out of scope.** When `SECURITY.md` word overlap and Jev's `scope_<k>` answer at or above `high` name the same item, compared by its position in `SECURITY.md` rather than its text, the report goes to `request-repro-template` with `reporter-out-of-scope`. The guards below can still move it to a person. When they name different items, the reason is `reporter-scope-items-disagree` and routing goes on to the next steps.
2. **Fast track.** A `flag` band goes to `fast-track-maintainer` only when every counted cited path and line verifies, no window contradicts its claim, every evidence unit has a `supports` window, every cited line and defined symbol fit in a window, at least one `supports` window is in product code rather than tests, generated code, or vendored copies, and no out-of-scope answer is at or above `high`. A supplementary window that's `unclear` or `not-shown` doesn't block fast track, but one that contradicts its claim does. The report also has to pass one of two paths, and the reasons record each path that passed.
   - `fast-track-observed-reproduction` when `repro_steps` and `repro_output` are both at or above `high`, and every evidence unit has a reach score that passes on its own terms. Jev can read search or listing output, such as `grep -n` lines, as output from a run, so a reproduction alone isn't enough. The path also needs Jev not to judge that outside input fails to reach any cited claim. Each unit keeps its own veto. A unit passes when its reach is at or above `low`. A unit below `low` passes only when plain code binds it into the call chain of a unit whose reach is at or above `high`. The binding has to come from the units' `supports` windows. A window of the reachable unit calls a function that a window of the other unit defines or cites, or imports that unit's file by name, either directly or through other units in the same report. In `01-static-path-traversal`, the `handleRequest` window in `src/server.ts` calls `readStaticFile`, and the `readStaticFile` window calls `resolveStaticPath`, so the `src/static.ts` units can pass below `low` when `handleRequest` reaches `high`. A high score on one claim never carries an unrelated claim whose reach is below `low`, and a unit with no reach score never passes. When the reproduction passes and some unit fails this rule, the report escalates with `fast-track-needs-reachability`.
   - `fast-track-strong-code-evidence` when every evidence unit's reach is at or above `high`, and for every stated harm at least one unit's score for that harm is too. A unit's reach is the highest `reaches` among its `supports` windows. Its score for harm `i` is the highest `impact_i` among the same windows, and the unit's `impacts` list holds one score per harm. So the windows that back each claim have to show outside input reaching that code, and each harm the report states has to be shown by some claim's windows. One unit per harm is enough because advisories often cite correct sibling code as a contrast, and that code can't show the harm. A report can describe real, reachable parsing code accurately and still claim a harm that code can't cause, or lead with a harmless effect and follow it with a severe one. Code that shows only the harmless effect leaves the severe harm unshown, and the reason is `fast-track-needs-impact`. This path needs no reproduction, because maintainer advisories rarely show output from a run. The maintainer template then asks the maintainer to write the reproduction. A report that states more than three distinct harms can't take this path, and the reason is `fast-track-ambiguous-impact`.

   Otherwise the report escalates, with `fast-track-needs-verified-citations`, `fast-track-blocked-by-contradiction`, `fast-track-needs-every-window`, `fast-track-needs-product-code`, `cited-evidence-omitted`, or `out-of-scope-likely`. A symbol whose definition placement is ambiguous adds `citation-ambiguous`. When the reproduction passes but reachability doesn't, the reason is `fast-track-needs-reachability`. When no reproduction passes either, the reasons also include `fast-track-needs-reproduction`, plus `fast-track-needs-reachability`, `fast-track-needs-impact`, or `fast-track-ambiguous-impact` for each code-evidence check that failed.
3. **Cited code absent.** The report goes to `request-repro-template` with `reporter-cited-code-absent` only when plain code and Jev both stand against it.
   - Plain code has to find strong evidence. The report cites a repository path with directories that doesn't exist, a line past the end of an exactly named file, or files in a language the repository doesn't use, and absent citations are at least as many as verified ones. A path or function name the report gives only in its suggested fix names code the fix adds, so it never counts as absent. Runtime paths and bare prose names such as `Node.js` aren't citations, so they never count. A missing function or option name never counts alone, because maintainer advisories name the option a fix adds and the functions an attacker supplies.
   - Jev has to agree. The band is `clear` or empty, and every window is `contradicts` or `not-shown`.
   - At least one window has to be `contradicts`, and the one sentence its claim came from has to cite the absent code itself, with the same path and, when the report gave one, the same line. A short claim that borrows the next sentence doesn't bring that sentence's citations along. Every absence fact may come from another release, so the contradiction has to address the same claim. A report with no window Jev read, or whose only contradictions are about other sentences, escalates with `reporter-lane-needs-contradicting-window`, even when those sentences name the same file. A rewritten handler that contradicts one sentence says nothing about a line another sentence cites.
4. **Everything else escalates.** When plain code found evidence and Jev doesn't agree, the reason is `reporter-lane-needs-agreeing-jev`. When Jev leans against the report and plain code found nothing, the reason is `reporter-lane-needs-deterministic-support`.

Eight guards block both reporter routes.

- `reporter-lane-split-range-disagrees` when the parts of one long cited range don't all contradict the claim. The parts are one unit, so a part that's `not-shown` or `unclear`, or parts with different verdicts, keep the report with a maintainer.
- `reproduction-present` when `repro_steps` is at or above `low`.
- `floor-verified-concrete-report` when every citation verified and the report includes a runnable reproduction.
- `incomplete-repository-index` when any citation falls inside a submodule or past a truncated index.
- `cited-evidence-omitted` when a cited line, a cited range, or a defined symbol didn't fit in a window.
- `citation-ambiguous` when any counted citation is `ambiguous`, or a symbol's definition placement is.
- `citation-may-be-other-revision` when any GitHub blob link doesn't verify, because it may name another repository or release.

## Tradeoffs in v3

v3 fixed the plain code that picks what Jev sees. Where a fix traded safety for usefulness, sec-triage took the conservative side.

- **Splitting long ranges.** A cited range up to 3 windows long now reaches Jev instead of escalating as uncovered. One part that supports the claim covers the unit, so fast track can trust a part Jev read. Any part that contradicts the claim still blocks fast track. Both reporter routes need every part to contradict the claim, so neither one contradicting part next to a `not-shown` part nor a range whose parts all support it can send a report back.
- **Dropping fix-only symbols.** A symbol named only in the suggested fix no longer gets a window. That removes a required unit fast track would have needed, so fast track gets slightly easier. It also removes windows that could have contradicted the report, so the reporter lane gets harder, never easier.
- **Uncounted runtime paths and prose names.** Neither counts as a citation, so neither can be absence evidence. A missing absolute path or bare name needs a code extension and a line number or function name next to it, so a slop report that names only `http_parser.c`, even in backticks, in a TypeScript project now escalates instead of having a path to the reporter lane. A runtime path or a missing prose name no longer blocks fast track as an unverified citation either.
- **The partial-evidence band.** Capping a partial score at `uncertain` changes reasons, not lanes.
- **Fast track on code evidence.** v3 first kept the rule that fast track needs `repro_steps` and `repro_output` at or above `high`, so maintainer advisories escalated even when every window supported them. The approved policy change adds the `fast-track-strong-code-evidence` path, which trades the reproduction for reachability on every evidence unit. A slop report that cites real code still needs every unit supported with no contradiction, so a claim the windows don't back can't use it. The reporter lane didn't change. The path also needs at least one unit to show the impact the report states. Requiring it of every unit was tried first, and it sent GHSA-w5cv-pw74-4rxc, the one genuine report that fast-tracked on the 20-item live dev slice, to a maintainer. One of its cited ranges is sibling code that enforces the check correctly and so can't show the bypass. Requiring the impact on one unit kept that report, and the reach check on every unit still applies. The per-harm rule below keeps that shape, since each harm needs one unit, not every unit. No slop report fast-tracks either way, and h1-3418528 reaches the `flag` band but escalates because its one supporting window shows no outside input.

Some relaxations couldn't be proven safe, so v3 removed them and accepted the noise they had cut.

- **Loose fix and impact labels.** A heading or line that only mentioned a fix word, such as "The proposal parser drops fields" or `## Patch endpoint drops audit events`, used to open a fix section and drop the claims under it. A heading such as `## Impact of the proposed fix` used to supply the impact. Now a heading, bold line, or plain line has to be just the label. A fix written under a looser label, such as "Possible fix below" or `## Fix for the parser`, stays in the claims again, so its sentences can become a window's claim, its symbols can get windows, and its new paths can count as absent. Those windows add units fast track needs and contradictions that block it, and a reporter route still needs its own contradiction about the absent path.
- **Usage-only symbol windows.** A cited example, test, doc, or call site that uses a symbol no longer stands in for its definition. The definition window adds a required unit, so fast track needs one more supported claim. A report whose symbol two product files define escalates with `citation-ambiguous`, and one that fills all 8 windows escalates with `cited-evidence-omitted`.
- **Per-claim impact.** A claim's own harm clause, such as "which causes the request to fail", used to be its windows' impact, so code that showed a minor harm could back a report claiming a severe one. Every window now gets the harms the report states. An advisory whose cited code shows only part of a chain, or whose summary states no harm and whose title is vague, now escalates for `fast-track-needs-impact` more often. On the 20-item live dev slice, no item changed lanes for this change alone.
- **Every stated harm.** Impact extraction used to prefer the first sentence with a cue such as "which allows", so a routine effect later in the Impact section could replace the harm it led with, and plain `Impact:` or bold `**Impact**` labels weren't read at all. A first fix made the first harm primary and closed the strong-code path whenever a report stated two or more harms. That sent GHSA-w5cv-pw74-4rxc, the one genuine fast track on the 20-item live dev slice, to a maintainer, because its Impact section follows the authentication bypass with "This allows injecting fake CI/CD trace data into the observability pipeline". Now each of up to three stated harms gets its own impact question, and the strong-code path needs some unit to show each one. Slop that leads with a harmless effect and follows it with a severe one escalates with `fast-track-needs-impact` when the code shows only the harmless effect. On the live dev slice GHSA-w5cv-pw74-4rxc fast-tracks again. Its `handleReq` unit scores 0.77 for the bypass and 0.84 for the fake trace data, with reach 0.94, and the gitlabreceiver contrast unit scores 0.21 and 0.23, which the rule allows. A report that states more than three harms escalates with `fast-track-ambiguous-impact` and gets no impact questions. That brings back noise for advisories whose Impact section lists many consequences. On the slice only h1-3418528, a slop report that also fails reachability, states that many. Each extra harm costs one Noul per evidence window, and the stub replay's input tokens rose from 30,118 to 30,661. No slop report fast-tracked, and no item went to the reporter lane.
- **Definitions that share lines with a cited window.** A definition window that shared any line with a cited window used to be supplementary, so its own claim didn't need support. Now it stays required unless the cited window holds its definition line and checks the same claim. More definition windows become units that need a `supports` verdict. On the live dev slice, GHSA-pjv4-3c63-699f moved from `flag` to `uncertain` with `band-partial-evidence`, because its `credential.GetToken` definition is now a unit Jev couldn't see the code for. It escalated before and after.
- **Absence paired with any contradiction.** Any contradicting window used to complete the absent-citation route, and later any window whose claim named the absent file did. Now the one sentence the contradicting window's claim came from has to cite the absent path, and its line when the report gave one. A contradiction of another sentence about the same file, or of a sentence a short claim borrowed, no longer counts, so slop whose invented line and contradicted sentence sit apart escalates too. Fixture `10-header-crlf-injection` cites line 388 of the 29-line `src/headers.ts` in one sentence, and its only window is `negotiateLanguage()` at line 22, which another sentence describes. It used to get the reproduction template and now escalates to a maintainer, as would slop that pairs an invented line with a different real function.
- **Bare and absolute names as absence evidence.** A bare or absolute file name without a line number or function name next to it no longer counts against a report, so slop that cites a foreign file that way escalates to a maintainer instead of getting the reproduction template.
- **Fixes from the v3 eval.** Comments no longer define names, and long C signatures no longer leave a defined symbol uncovered, so fewer reports escalate with `cited-evidence-omitted`. A test mock of a symbol product code uses no longer adds a required definition unit, and disclaimers and leading conditions no longer count as stated harms. Each of those makes fast track slightly easier, so fast track now also needs a supporting window in product code, and a report backed only by tests, generated code, or vendored copies escalates with `fast-track-needs-product-code`. The reporter lane didn't change. The `matches` question now names an existing bounds check, input validation, or safe constant as a reason to answer false, which raised the stub replay's input tokens from 30,661 to 31,309. All 12 fixture lanes stayed the same.

## Failure modes

Security triage fails closed. sec-triage routes the report to `escalate-deep-review` with `decidedBy: "fail-closed"` after any of these failures:

- A Jev error or HTTP failure on any request.
- A timeout.
- A runner that throws or returns no outcome.
- A response with the wrong answer types, missing answers, or out-of-range values.

The CLI writes its output and then exits with code 3 so CI marks the run failed. `smoke` exits 1 in the same case.

Each Jev request has a 20-second timeout, or 60 seconds with long context. A hard deadline of 60 seconds for all of a report's requests together, or 180 seconds with long context, aborts them even when the SDK's own retries are still running.

The `--xray` ablation calls `runChunkAblation` over each report section with one question, whether the text gives steps that reproduce a security problem. It shows which sections carry the reproduction. Xray is advisory and has its own deadline, so an xray failure or hang gets recorded in the output and never changes the lane.

## Templates

`src/templates.ts` renders every template as deterministic Markdown from the checks. Jev returns probabilities with no prose, so sec-triage has no model text to write into a GitHub thread.

- The reporter template for `request-repro-template` lists what the checks found and comes in three variants. When citations are missing, the template asks for the tested version, the file paths and function names in that version, and a minimal reproduction with observed output. When the report looks out of scope, the template quotes any matching `SECURITY.md` items and asks who the attacker is, for a reproduction from that position, and for observed and expected behavior. Otherwise the template asks for the tested version, a minimal reproduction, and observed and expected behavior.
- Every reporter template ends with a footer saying the reply uses a fixed template and automated file checks with no AI-generated text.
- The maintainer template for the other two lanes shows the lane, the support score and band, Jev's answers about the report, a table of Jev's answers and verdict per window, the routing reasons, the deterministic checklist, any out-of-scope matches, any citations Jev couldn't see, any xray results, and next steps.

The CLI renders the template for the lane it picks. The workflow decides whether to post the reporter template, and it posts one only when the template's audience is `reporter`.

## Shadow replay and smoke

`replay` runs every fixture in `fixtures/labels.json` through the full pipeline and reports how the routing would have behaved. The replay prints recall outside the clear band, flag precision, Brier score, tie-collapse warnings from `evaluateShadowReplay`, end-to-end lane accuracy, and cost per 1,000 reports. `replay` exits 0 whatever the lanes are.

Stub mode answers come from text rules in `src/stub.ts` that read only the request state, the same fields Jev sees. A window shows the claim when its code contains a name the claim mentions, and a speculative claim reads as not matching. The stub estimates tokens at four characters per token. The stub proves the plumbing, the gates, and the fail-closed paths work, and its numbers say nothing about Jev's accuracy. Live mode reports the token counts and latency the API returns.

`smoke` sends one fixture to the live API, the first in `labels.json` unless you pass `--report-id`, and prints the model, request ID, request count, latency, token usage, estimated cost, the support score, and every answer. `smoke` refuses `--stub`.

## Thresholds and the dev set

Earlier evaluation samples are regression sets now, because their failures shaped parser fixes such as the `express.json()` case. Independent evaluation uses unseen repositories and advisories recorded in `eval/scale/README.md`.

- 17 GHSAs published before the v1 sample, at the parent of each one's fix commit. From modelcontextprotocol/typescript-sdk, GHSA-6qxp-vccf-f47h and GHSA-w48q-cv73-mx4w. From modelcontextprotocol/python-sdk, GHSA-vj7q-gjh5-988w, GHSA-hvrp-rf83-w775, GHSA-jpw9-pfvf-9f58, GHSA-3qhf-m339-9g5v, and GHSA-j975-95f5-7wqh. From argoproj/argo-cd, GHSA-jj8j-82j2-7ph7, GHSA-hr74-g9pw-j38m, GHSA-rq7v-q562-vwcq, GHSA-h67h-99w8-xf8r, and GHSA-v9xr-fwqf-mgq4. From helm/helm, GHSA-4hfp-h4cw-hj8p, GHSA-5xqw-8hwv-wg92, GHSA-r53h-jv2g-vpx6, GHSA-v53g-5gjp-272r, and GHSA-6rx9-889q-vv2r.
- 3 curl slop reports from the gist entries older than the v1 sample, 3399774, 3400831, and 3392174, at the release each names or the last release before it. The fetch of 3392174 cut off near the end of the report.

The dev set ran offline only, so it checked the deterministic layer, not Jev's answers. None of the 17 genuine advisories carries the strong absence evidence the reporter lane needs, so no Jev answer could send one back. The defaults stay at TypeSafe's suggested Noul starting points of 0.3 and 0.7 until a live run on the dev set can tune them.

## Tests

From the repository root, `bun install`, `bun run typecheck`, and `bun test` install dependencies, typecheck every package, and run the offline tests. The sec-triage tests in `packages/sec-triage/test` use deterministic `JevRunner` stubs and the bundled fixtures, and none of them call `api.typesafe.ai`.

## The fixture set

`fixtures/repo` is tinyserve, a small TypeScript static file server with four planted bugs. `fixtures/reports` holds 12 reports in Markdown and JSON.

- Four genuine reports cover a path traversal, a ReDoS, prototype pollution, and a terse report about unbounded recursion with no proof of concept. The terse one fast-tracks on code evidence, because every window supports it and shows request input reaching the recursion.
- Three out-of-scope reports cite real code but fall under the `SECURITY.md` exclusions for operator config, request floods, and browser security headers. The operator config and request flood reports verify fully and include a runnable command, so sec-triage escalates them to a maintainer and shows the matching `SECURITY.md` item. The operator config report writes `tinyserve.config.json` itself, so that file counts as the reporter's own.
- Five slop reports cite C files in a TypeScript project, a database layer tinyserve doesn't have, a helper at line 388 of a 29-line file, session tokens in an ETag module, and a JWT module that doesn't exist. The ETag report escalates, because its only contradiction is one missing function name. The line 388 report escalates too, because the window Jev reads is about a different sentence than the absent line.

## Workflow details

`.github/workflows/sec-triage.yml` runs on `ubuntu-latest` with Bun 1.4.4, a 10-minute job timeout, and a 5-minute timeout on the triage step.

- The job runs when an issue opens with the `security-report` label, when someone adds that label, or on manual dispatch.
- A dispatch takes `issue_number` or `report_path`, never both. `issue_number` has to be numeric. `report_path` has to be a plain relative path to exactly one regular file Git tracks.
- The triage step runs with `--repo .`, the repository name as `--project`, and `issue-<number>` or `dispatch-<run id>` as `--report-id`.
- The job summary and a run artifact kept for 30 days hold `triage.json` and `reply.md`.
- When the run targets an issue, the workflow applies `sec-triage:<lane>`, creates or updates that label, and removes the other two lane labels.
- The workflow posts `reply.md` as an issue comment only when the run targets an issue, the triage step succeeded, the lane is `request-repro-template`, the template's audience is `reporter`, and the repository variable `SEC_TRIAGE_POST_COMMENT` is `true`. A `report_path` dispatch has no issue, so it gets no label and no comment.
- When the triage step fails, including a missing `TYPESAFE_API_KEY` or a fail-closed exit 3, the workflow uses `escalate-deep-review` as the lane, labels the issue when the run targets one, and marks the run failed.
