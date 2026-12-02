# Real-world evaluation

Fixtures you write next to a tool only prove the plumbing works. They don't tell you what happens when the code meets a messy monorepo, a half-baked security report, or a 40-package Renovate PR. Every check in `goodhunch` went through four rounds of live `jev-1.14.0` testing on real open source history, followed by an unseen 364-item scale audit across 12 new repositories.

- [`scale/README.md`](scale/README.md) records the unseen-repo scale audit across 200 PRs (`docs-drift`), 42 published advisories (`sec-triage`), and 122 merged bot PRs (`supply-chain`) for $0.1145 total.
- [`v4/README.md`](v4/README.md) records the regression verification across the earlier 321-item Context7, CNCF, AAIF, and curl cohorts, plus 12 sanitized historical supply-chain attacks and 4 headless Chrome UI captures.

## How the tools improved across iterations

We kept the uncomfortable numbers in the table so you can see where deterministic extraction, code-window placement, and narrow Jev questions made the difference.

### docs-drift on real pull requests

| Measure | Early v2 fresh | v3 fresh | v4 rerun of v3 (150 PRs) | Unseen scale audit (200 PRs) |
| --- | ---: | ---: | ---: | ---: |
| Deterministic broken-link errors (right / wrong) | 0 / 0 | 4 / 0 | 4 / 0 | 0 / 1 |
| Deterministic notices (right / wrong) | 1 / 5 | 1 / 6 | 1 / 0 | 8 total |
| Jev candidates dropped over cap | 275 | 586 | 0 | 39 (FastAPI locales) |
| Jev flag precision | 20.0% (1/5) | 30.0% (3/10) | 60.0% (3/5) | 6 flagged PRs of 200 |
| Jev review noise | 23 | 14 | 7 | 21 reviews |
| Live Jev spend | $0.0456 | $0.0275 | $0.0074 | $0.0062 |

### sec-triage on real advisories and AI slop

| Measure | v1 (44 reports) | v2 fresh (35) | v3 fresh (36) | v4 rerun (71 total) | Unseen scale audit (42 GHSAs) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Genuine reports bounced to reporter | 4 / 32 | 0 / 23 | 0 / 24 | 0 / 47 | 0 / 42 |
| Slop reports fast-tracked | 0 / 12 | 0 / 12 | 0 / 12 | 0 / 24 | n/a |
| Genuine reports fast-tracked | 0 / 32 | 0 / 23 | 0 / 24 | 0 / 47 | 1 / 42 (Hono CSRF) |
| Code windows outside product code | n/a | 28.1% | 7.6% | 6.0% / 5.6% | 1.0% (1 / 96) |
| Live Jev spend | $0.01 | $0.01 | $0.01 | included in <$0.12 | $0.0084 |

### supply-chain on real bot PRs and historical attacks

| Measure | v1 (75 PRs) | v2 fresh (75) | v3 fresh (100) | v4 rerun (100) | Unseen scale audit (122 PRs) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Bot PRs auto-cleared | 0 / 75 | 9 / 75 | 20 / 100 | 19 / 100 | 16 / 122 |
| Jev clear rate on scored PRs | n/a | 97% | 92% (69 / 75) | 91% | 85.7% (72 / 84) |
| Jev failures that failed closed | 1 | 0 | 0 | 0 | 2 (fixed post-run) |
| Historical attacks stopped live | n/a | n/a | n/a | 12 / 12 | 12 / 12 |
| Live Jev spend | $0.11 | $0.079 | $0.0942 | $0.0871 | $0.1000 |

## What the real runs taught us

Most mistakes came from the plain code choosing what Jev saw, while Jev's own answers held up whenever the input was right.

- **Retrieval and scoping matter most.** Fixing Go `FlagSet` grouping, excluding static YAML data catalogs, and keeping `sec-triage` code windows on product code drove bigger gains than tuning prompts or thresholds.
- **Fail-closed safety works when scale breaks assumptions.** When two huge minified diffs in the unseen scale audit crossed Jev's token limit, `supply-chain` failed closed to `human-review` instead of clearing them. Failing closed made the bug obvious and safe to fix.
- **The cost stays tiny even at real repository volume.** Running all three tools live across 364 unseen PRs and advisories cost $0.1145, which puts ongoing CI checks within reach of unfunded maintainers.

## Known limits

- `sec-triage` stays conservative by design. High-level advisories that omit line citations and AI-written slop that cites real files both go to a maintainer, so the tool prevents bad routing, builds a verified checklist, and never closes issues on its own.
- `supply-chain` checks what installed code does and doesn't read CVE databases. Run it next to Dependabot alerts or `npm audit`. Yarn Berry lockfiles and bumps that bundle compiled native binaries still route to human review or block.
- `docs-drift` doesn't capture browser screenshots for you. Supply fresh captures via `--fresh` or a stage 1 workflow step.
