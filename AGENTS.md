# goodhunch

Open source maintainer tooling built on TypeSafe AI's Jev System One decision models through `@typesafe-ai/sdk`.

## Repository structure

- `packages/core` (`@goodhunch/core`) holds the shared Jev runner, cost estimator, two-threshold router, fail-open and fail-closed guards, shadow replay scoring, and leave-one-out ablation (`xray`).
- `packages/docs-drift` (`@goodhunch/docs-drift`) checks pull requests for documentation drift and screenshot drift, using Composable Images and `box` localization on `jev-1.14`.
- `packages/sec-triage` (`@goodhunch/sec-triage`) triages security reports with deterministic path, symbol, and reproduction checks, then small Jev questions about each cited code window.
- `packages/supply-chain` (`@goodhunch/supply-chain`) gates Dependabot, Renovate, and GitHub Action bumps on their behavioral diff.

## Project rules

- **Sign every commit.** Branch from `origin/main` for each change.
- **No generative comment spam.** These tools never write model-generated prose into public GitHub threads. Their outputs are structured JSON, deterministic Markdown checklists, GitHub check annotations, and annotated images.
- **Docs style.** READMEs and docs use no em dashes, no semicolons, and no colons inside sentences. They avoid "it's not X, it's Y" framing, use the serial comma, and write "open source" without a hyphen.

## System One design rules

1. **Deterministic code runs first.** Anything plain code can check with certainty runs before Jev. That includes file existence, symbol lookup, path bounds, lockfile parsing, and static patterns.
2. **Each domain picks an explicit failure mode.** Security and supply-chain gates fail closed and send the item to a person on a Jev error or timeout. Advisory and shadow checks fail open and log the reason. Never treat an error as a safe result.
3. **Two-threshold routing.** Every binary decision splits into three bands. Scores below `low` clear, scores at or above `high` flag, and the uncertain band between them goes to a person.
4. **Honest verification.** Tests pass offline through deterministic `JevRunner` stubs and real fixture datasets. Never fake live Jev calls. When `TYPESAFE_API_KEY` is set, each tool's `smoke` command calls `api.typesafe.ai` directly and records the real model, latency, and token usage.
5. **SDK fidelity.** Use `@typesafe-ai/sdk` (`TypeSafeClient`, `noul`, `choice`, `score`, `box`, `image`, `withAssets`). Use `jev-preview` or `jev-1.14.0` for `box` and Composable Images, and send `TypeSafe-Danger-Zone-Images: true` with any request that includes images.

## Commands

```sh
bun install
bun run typecheck
bun test
```

Before you call a change done, run the typecheck, the test suite, and the three stub replays that CI runs.

```sh
bun packages/docs-drift/src/cli.ts replay --stub
bun packages/sec-triage/src/cli.ts replay --stub --format summary
bun packages/supply-chain/src/cli.ts replay --stub --markdown
```

A change that claims no behavior change should leave all three replay outputs byte-identical.
