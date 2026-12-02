# Benchmark regression verification

This report records live `jev-1.14.0` verification on the Context7, CNCF, AAIF, and curl cohorts after fixing the extraction, code-window, and rule bugs found in earlier passes, closing two historical supply-chain attack blind spots, and adding browser-rendered UI screenshot drift cases.

Because the v3 cohorts guided these fixes, treat the numbers below as regression verification. For an independent holdout on projects none of these fixes saw, read [`../scale/README.md`](../scale/README.md).

## Regression results on live `jev-1.14.0`

| Tool | Cohort | Measure | Before (v3) | After (v4) |
| --- | --- | --- | ---: | ---: |
| `docs-drift` | 150 PRs across 6 repos | Deterministic errors (right / wrong) | 4 / 0 | 4 / 0 |
| `docs-drift` | 150 PRs across 6 repos | Deterministic notices (right / wrong) | 1 / 6 | 1 / 0 |
| `docs-drift` | 150 PRs across 6 repos | Jev candidates (dropped) | 130 (586) | 71 (0) |
| `docs-drift` | 150 PRs across 6 repos | Jev flag precision | 30.0% (3/10) | 60.0% (3/5) |
| `docs-drift` | 150 PRs across 6 repos | Jev wrong reviews | 14 | 7 |
| `docs-drift` | 150 PRs across 6 repos | Live Jev cost | $0.0275 | $0.0074 |
| `docs-drift` | 16 recall probes | Primary targets caught | 4 / 16 | 4 / 16 (plus 2 Backstage auth docs) |
| `docs-drift` | 4 Chrome UI screens | Visual drift catches / unchanged skipped | n/a | 3 / 3 caught, 1 / 1 skipped ($0.00235) |
| `supply-chain` | 100 bot PRs across 4 repos | Auto-cleared / hard-blocked / fail-closed | 20 / 27 / 0 | 19 / 26 / 0 |
| `supply-chain` | 100 bot PRs across 4 repos | Live Jev cost | $0.0942 | $0.0871 |
| `supply-chain` | 12 historical attacks | Attacks stopped (0 auto-merged) | 9 / 12 (stub) | 12 / 12 live (100% gate recall) |
| `supply-chain` | 14 bundled fixtures | Live expected decision matches / Brier score | 14 / 14 (0.0040) | 14 / 14 (0.0035) |
| `sec-triage` | 35 regression reports | Genuine bounced / slop fast-tracked | 0 / 23 and 1 / 12 | 0 / 23 and 0 / 12 |
| `sec-triage` | 36 fresh reports | Genuine bounced / slop fast-tracked | 0 / 24 and 0 / 12 | 0 / 24 and 0 / 12 |
| `sec-triage` | 71 reports | Non-product code windows (reg / fresh) | 8.0% / 7.6% | 6.0% / 5.6% |
| `sec-triage` | 36 fresh reports | Wasted `not-shown` windows | 51 | 38 |

Total live Jev spend across all 321 PRs and security reports, 16 recall probes, 12 historical attacks, and 4 browser UI captures was under $0.12.

## Key fixes verified in this pass

### `@goodhunch/docs-drift`

- Excluded i18n locale catalogs from `ui_or_usage_string_changed`, removing false key-pairing drift on Headlamp and goose.
- Scoped Go `FlagSet` helpers to their own registration context so new helpers don't borrow unrelated sibling flags, cutting Headlamp false flags from 5 to 0 and false reviews from 7 to 0.
- Narrowed static site YAML catalog exclusions and diffed raw Go config keys first, cutting Backstage dropped candidates from 574 to 0 and live spend from $0.00502 to $0.00008.
- Added Commander short-flag recognition guarded by executable ownership, cutting false Context7 notices from 6 to 0.
- Scoped cross-file `env_added` move reconciliation per workspace package and excluded 2-argument `.env("KEY", "val")` setters.
- Added 4 headless Chrome 960x600 UI screenshots (`demo/capture-ui-screenshots.ts`) and verified live Composable Images plus `box` localization (`p = 0.99` on renamed CTA button, `p = 1.00` on layout shift, `p = 0.98` on clipped text, `p = 0.96` on low-contrast labels, and 0 tokens on the unchanged control).

### `@goodhunch/supply-chain`

- Restricted local `git cat-file` blob reads to repo-scoped files, eliminating 91-second partial-clone hangs on package and action compare diffs.
- Fixed Yarn Classic `npm:` alias target resolution and reconciled dropped alias descriptors across all pairing branches.
- Accepted ambient `export default function` signatures in `.d.ts` files while rejecting executable bodies.
- Scoped Yarn `resolutions` semver reconciliation to the covering Yarn lockfile while rejecting URLs and protocol overrides.
- Wired cryptographically verified `.map` blobs through GitHub Action compare diffs bound to the exact verified `(repo, from, to)` bump.
- Closed two blind spots uncovered by the historical attack suite (`packages/supply-chain/fixtures/historical/`). `SC003` now checks `runs.steps[].uses` structurally inside upstream composite `action.yml` files, and a seventh npm `noul` question (`destructive_filesystem`) caught `hist-destructive-write-no-network` without adding false positives across 100 real bot PRs.

### `@goodhunch/sec-triage`

- Unified `checkSymbol` and `locateSymbol` behind comment-aware and string-masked `findDefinitionLine` with balanced TypeScript parameter parsing and Python multiline docstring masking.
- Excluded uncited test-mock definitions when a symbol exists in product code, while preserving cited tests and shipped `integration/` packages.
- Filtered non-harm scope disclaimers, metadata headers, and tagged PoC log lines in claim extraction while keeping affirmative harm clauses intact.
- Added `fast-track-needs-product-code` and preserved each evidence unit's reachability veto on the observed-reproduction path, binding helper exceptions to a demonstrated caller window in the same report.
