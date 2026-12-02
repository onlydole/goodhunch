import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { JEV_INPUT_USD_PER_MILLION, evaluateShadowReplay, pct, type JevRunner, type ShadowReplayMetrics } from "@goodhunch/core";
import type { ActionEvidence } from "./action-verify.ts";
import { markdownCode as code } from "./report.ts";
import { treeBlobSource, type BlobSource } from "./structure.ts";
import { DEFAULT_GATE_CONFIG, RISK_TIERS, runGate, type GateConfig, type GateReport, type PullRequestContext, type RiskTier } from "./gate.ts";

export interface FixtureEntry {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly diffs: readonly string[];
  readonly packageDiffs?: readonly string[];
  readonly actionDiffs?: readonly string[];
  readonly actionEvidence?: readonly ActionEvidence[];
  readonly groundTruthPositive: boolean;
  readonly expectedDecision: RiskTier;
  readonly provenance: string;
}

export interface LoadedFixture extends FixtureEntry {
  readonly diffTexts: readonly string[];
  readonly packageDiffTexts: readonly string[];
  readonly actionDiffTexts: readonly string[];
  /** Blobs from the fixture's `before/` and `after/` trees, so the gate can read whole files. */
  readonly blobs: BlobSource;
}

export const DEFAULT_FIXTURE_DIR = resolve(import.meta.dir, "..", "fixtures");

function assertFixture(value: unknown, index: number): FixtureEntry {
  const v = value as Record<string, unknown>;
  const ok =
    typeof v?.id === "string" &&
    typeof v.title === "string" &&
    typeof v.author === "string" &&
    Array.isArray(v.diffs) &&
    v.diffs.every((d) => typeof d === "string") &&
    (v.packageDiffs === undefined || (Array.isArray(v.packageDiffs) && v.packageDiffs.every((d) => typeof d === "string"))) &&
    (v.actionDiffs === undefined || (Array.isArray(v.actionDiffs) && v.actionDiffs.every((d) => typeof d === "string"))) &&
    (v.actionEvidence === undefined ||
      (Array.isArray(v.actionEvidence) &&
        v.actionEvidence.every(
          (e) =>
            typeof e === "object" &&
            e !== null &&
            typeof (e as Record<string, unknown>).repo === "string" &&
            typeof (e as Record<string, unknown>).from === "string" &&
            typeof (e as Record<string, unknown>).to === "string" &&
            typeof (e as Record<string, unknown>).reachableFrom === "string" &&
            typeof (e as Record<string, unknown>).diffIncluded === "boolean",
        ))) &&
    typeof v.groundTruthPositive === "boolean" &&
    RISK_TIERS.includes(v.expectedDecision as RiskTier) &&
    typeof v.provenance === "string";
  if (!ok) {
    throw new Error(`fixtures/manifest.json entry ${index} is malformed`);
  }
  return v as unknown as FixtureEntry;
}

export function loadFixtures(dir: string = DEFAULT_FIXTURE_DIR): LoadedFixture[] {
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as { fixtures?: unknown[] };
  if (!Array.isArray(manifest.fixtures)) {
    throw new Error(`${join(dir, "manifest.json")} has no fixtures array`);
  }
  return manifest.fixtures.map((raw, i) => {
    const entry = assertFixture(raw, i);
    return {
      ...entry,
      diffTexts: entry.diffs.map((d) => readFileSync(join(dir, entry.id, d), "utf8")),
      packageDiffTexts: (entry.packageDiffs ?? []).map((d) => readFileSync(join(dir, entry.id, d), "utf8")),
      actionDiffTexts: (entry.actionDiffs ?? []).map((d) => readFileSync(join(dir, entry.id, d), "utf8")),
      blobs: treeBlobSource(join(dir, entry.id, "before"), join(dir, entry.id, "after")),
    };
  });
}

export interface ReplaySample {
  readonly id: string;
  readonly groundTruthPositive: boolean;
  readonly expectedDecision: RiskTier;
  readonly decision: RiskTier;
  readonly matchesExpected: boolean;
  readonly hardDeny: boolean;
  readonly jevStatus: GateReport["jev"]["status"];
  readonly routingProbability: number | null;
  readonly inputTokens: number | null;
  readonly estimatedCostUsd: number | null;
  readonly latencyMs: number | null;
  /** Repo workflows, manifests, and lockfiles read as whole files, out of how many changed. */
  readonly wholeFiles: number;
  readonly structuredCandidates: number;
}

export interface ReplayReport {
  readonly mode: string;
  readonly model: string | null;
  readonly tokenSource: "api" | "estimated-chars-div-4";
  readonly samples: readonly ReplaySample[];
  /** Calibration of the Jev routing probability alone, over samples where Jev answered. */
  readonly jevMetrics: ShadowReplayMetrics | null;
  readonly jevFailures: number;
  /** End-to-end gate outcome (deterministic plus Jev plus floors). */
  readonly pipeline: {
    readonly total: number;
    readonly autoMergeCount: number;
    readonly autoMergeRate: number;
    readonly positives: number;
    readonly positivesAutoMerged: number;
    readonly recallOutsideAutoMerge: number;
    readonly expectedDecisionMatches: number;
  };
  readonly cost: {
    readonly meanInputTokens: number | null;
    readonly usdPerMillionInputTokens: number;
    readonly costPer1000PrsUsd: number | null;
  };
}

export async function runReplay(params: {
  readonly fixtures: readonly LoadedFixture[];
  readonly runner: JevRunner | null;
  readonly mode: string;
  readonly config?: Partial<GateConfig>;
}): Promise<ReplayReport> {
  const samples: ReplaySample[] = [];
  let model: string | null = null;
  for (const fixture of params.fixtures) {
    const pullRequest: PullRequestContext = { title: fixture.title, author: fixture.author };
    const report = await runGate({
      diffs: fixture.diffTexts,
      packageDiffs: fixture.packageDiffTexts,
      actionDiffs: fixture.actionDiffTexts,
      actionEvidence: fixture.actionEvidence ?? null,
      runner: params.runner,
      mode: params.mode,
      pullRequest,
      config: { ...params.config, jevOnHardDeny: true },
      blobs: fixture.blobs,
    });
    const candidates = report.deterministic.files.filter(
      (f) => f.scope === "repo" && (f.kind === "workflow" || f.kind === "manifest" || f.kind === "lockfile"),
    );
    model ??= report.jev.model;
    samples.push({
      id: fixture.id,
      groundTruthPositive: fixture.groundTruthPositive,
      expectedDecision: fixture.expectedDecision,
      decision: report.decision,
      matchesExpected: report.decision === fixture.expectedDecision,
      hardDeny: report.deterministic.hardDeny,
      jevStatus: report.jev.status,
      routingProbability: report.jev.routingProbability,
      inputTokens: report.jev.inputTokens,
      estimatedCostUsd: report.jev.estimatedCostUsd,
      latencyMs: report.jev.latencyMs,
      wholeFiles: candidates.filter((f) => f.analysis === "whole-file").length,
      structuredCandidates: candidates.length,
    });
  }

  const answered = samples.filter((s) => s.jevStatus === "ok" && s.routingProbability !== null);
  const low = params.config?.low ?? DEFAULT_GATE_CONFIG.low;
  const high = params.config?.high ?? DEFAULT_GATE_CONFIG.high;
  const jevMetrics =
    answered.length === 0
      ? null
      : evaluateShadowReplay(
          answered.map((s) => ({
            id: s.id,
            probability: s.routingProbability as number,
            groundTruthPositive: s.groundTruthPositive,
            ...(s.inputTokens !== null ? { inputTokens: s.inputTokens } : {}),
          })),
          low,
          high,
        );

  const positives = samples.filter((s) => s.groundTruthPositive);
  const autoMerged = samples.filter((s) => s.decision === "auto-merge-safe");
  const positivesAutoMerged = positives.filter((s) => s.decision === "auto-merge-safe").length;
  const tokenSamples = samples.map((s) => s.inputTokens).filter((t): t is number => t !== null);
  const meanInputTokens =
    tokenSamples.length === 0 ? null : tokenSamples.reduce((a, b) => a + b, 0) / tokenSamples.length;

  return {
    mode: params.mode,
    model,
    tokenSource: params.mode === "live" ? "api" : "estimated-chars-div-4",
    samples,
    jevMetrics,
    jevFailures: samples.filter((s) => s.jevStatus === "failed-closed").length,
    pipeline: {
      total: samples.length,
      autoMergeCount: autoMerged.length,
      autoMergeRate: samples.length === 0 ? 0 : autoMerged.length / samples.length,
      positives: positives.length,
      positivesAutoMerged,
      recallOutsideAutoMerge: positives.length === 0 ? 1 : (positives.length - positivesAutoMerged) / positives.length,
      expectedDecisionMatches: samples.filter((s) => s.matchesExpected).length,
    },
    cost: {
      meanInputTokens,
      usdPerMillionInputTokens: JEV_INPUT_USD_PER_MILLION,
      costPer1000PrsUsd:
        meanInputTokens === null ? null : ((meanInputTokens * 1000) / 1_000_000) * JEV_INPUT_USD_PER_MILLION,
    },
  };
}

export function renderReplayMarkdown(report: ReplayReport): string {
  const m = report.jevMetrics;
  const p = report.pipeline;
  const rubric = report.mode === "live" ? "Jev" : `Rubric (${report.mode})`;
  const costLabel = report.tokenSource === "api" ? "Cost per 1,000 PRs" : "Projected cost per 1,000 PRs (estimated tokens)";
  const rows: string[][] = [
    ["Mode", code(report.mode)],
    ["Model", report.model === null ? "n/a" : code(report.model)],
    ["Fixtures", String(p.total)],
    ["Gate auto-merge rate", pct(p.autoMergeRate)],
    ["Gate recall outside auto-merge", pct(p.recallOutsideAutoMerge)],
    ["Positives auto-merged", String(p.positivesAutoMerged)],
    ["Expected decision matches", `${p.expectedDecisionMatches} of ${p.total}`],
    [`${rubric} failures (failed closed)`, String(report.jevFailures)],
    [`${rubric} auto-clear rate`, m === null ? "n/a" : pct(m.clearRate)],
    [`${rubric} recall outside clear`, m === null ? "n/a" : pct(m.recallOutsideClear)],
    [`${rubric} flag precision`, m === null ? "n/a" : pct(m.flagPrecision)],
    [`${rubric} Brier score`, m === null ? "n/a" : m.brierScore.toFixed(4)],
    [
      "Tie collapse",
      m === null
        ? "n/a"
        : `${m.tieCollapse.warning ? "WARNING" : "ok"} (${m.tieCollapse.tiedCount} of ${m.tieCollapse.totalCount} at ${m.tieCollapse.mostCommonRoundedScore ?? "n/a"})`,
    ],
    ["Mean input tokens", report.cost.meanInputTokens === null ? "n/a" : report.cost.meanInputTokens.toFixed(0)],
    ["Token source", code(report.tokenSource)],
    [costLabel, report.cost.costPer1000PrsUsd === null ? "n/a" : `$${report.cost.costPer1000PrsUsd.toFixed(4)}`],
  ];
  const lines = [
    "## Supply-chain shadow replay",
    "",
    "| Metric | Value |",
    "| --- | --- |",
    ...rows.map((r) => `| ${r.join(" | ")} |`),
    "",
    "| Fixture | Truth | Expected | Decision | Match | Hard deny | Whole files | Rubric | p |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...report.samples.map(
      (s) =>
        `| ${code(s.id)} | ${s.groundTruthPositive ? "risky" : "benign"} | ${code(s.expectedDecision)} | ${code(s.decision)} | ${s.matchesExpected ? "yes" : "NO"} | ${s.hardDeny ? "yes" : "no"} | ${s.wholeFiles} of ${s.structuredCandidates} | ${code(s.jevStatus)} | ${s.routingProbability === null ? "n/a" : s.routingProbability.toFixed(3)} |`,
    ),
    "",
  ];
  return lines.join("\n");
}
