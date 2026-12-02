import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  detectTieCollapse,
  evaluateShadowReplay,
  pct,
  type DecisionBand,
  type JevRunner,
  type ShadowReplayMetrics,
  type TieCollapseReport,
} from "@goodhunch/core";
import { DEFAULT_THRESHOLDS, runDocsDrift, type CostSummary, type DocsDriftReport, type RunMode } from "./pipeline.ts";
import { loadRepoSnapshot, type RepoSnapshot } from "./repo.ts";
import type { Thresholds } from "./text-drift.ts";

export const DEFAULT_FIXTURES_DIR = join(import.meta.dir, "..", "fixtures", "cases");

export interface FixtureCase {
  readonly id: string;
  readonly project: string;
  readonly title: string;
  readonly dir: string;
  readonly diff: string;
  readonly repo: RepoSnapshot;
  readonly fresh: RepoSnapshot | null;
  readonly labels: {
    readonly text: Readonly<Record<string, boolean>>;
    readonly visual: Readonly<Record<string, boolean>>;
  };
}

interface CaseFile {
  id: string;
  project: string;
  title: string;
  labels?: { text?: Record<string, boolean>; visual?: Record<string, boolean> };
}

export function loadFixtureCase(dir: string): FixtureCase {
  const meta = JSON.parse(readFileSync(join(dir, "case.json"), "utf8")) as CaseFile;
  const freshDir = join(dir, "fresh");
  return {
    id: meta.id,
    project: meta.project,
    title: meta.title,
    dir,
    diff: readFileSync(join(dir, "pr.diff"), "utf8"),
    repo: loadRepoSnapshot(join(dir, "repo")),
    fresh: existsSync(freshDir) ? loadRepoSnapshot(freshDir) : null,
    labels: { text: meta.labels?.text ?? {}, visual: meta.labels?.visual ?? {} },
  };
}

export function loadFixtureCases(casesDir = DEFAULT_FIXTURES_DIR): FixtureCase[] {
  return readdirSync(casesDir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(casesDir, e.name, "case.json")))
    .map((e) => e.name)
    .sort()
    .map((name) => loadFixtureCase(join(casesDir, name)));
}

export type SampleSource = "deterministic" | "model" | "not-candidate" | "unchanged" | "failed-open";

export interface ReplaySample {
  readonly caseId: string;
  readonly kind: "text" | "visual";
  readonly target: string;
  readonly probability: number;
  readonly groundTruthPositive: boolean;
  readonly band: DecisionBand;
  readonly source: SampleSource;
}

export interface ReplayDomain {
  readonly metrics: ShadowReplayMetrics;
  /** Tie collapse over model-scored samples only (Jev or stub). Deterministic 0s and 1s are excluded. */
  readonly modelTieCollapse: TieCollapseReport;
  readonly modelScored: number;
}

export interface ReplayResult {
  readonly mode: RunMode;
  readonly thresholds: Thresholds;
  readonly cases: number;
  readonly models: readonly string[];
  readonly samples: readonly ReplaySample[];
  readonly text: ReplayDomain;
  readonly visual: ReplayDomain;
  readonly failedOpen: number;
  readonly cost: CostSummary;
  readonly reports: Readonly<Record<string, DocsDriftReport>>;
}

function band(p: number, t: Thresholds): DecisionBand {
  return p < t.low ? "clear" : p >= t.high ? "flag" : "uncertain";
}

export function caseSamples(fixture: FixtureCase, report: DocsDriftReport): ReplaySample[] {
  const t = report.thresholds;
  const samples: ReplaySample[] = [];
  const errorDocs = new Set(
    report.deterministic.findings.filter((f) => f.severity === "error" && f.doc !== null).map((f) => f.doc!),
  );
  for (const [doc, positive] of Object.entries(fixture.labels.text)) {
    let probability = 0;
    let source: SampleSource = "not-candidate";
    const result = report.text.find((r) => r.doc === doc);
    if (errorDocs.has(doc)) {
      probability = 1;
      source = "deterministic";
    } else if (result?.status === "scored" && result.probability !== null) {
      probability = result.probability;
      source = "model";
    } else if (result !== undefined) {
      source = "failed-open";
    }
    samples.push({ caseId: fixture.id, kind: "text", target: doc, probability, groundTruthPositive: positive, band: band(probability, t), source });
  }
  for (const [imagePath, positive] of Object.entries(fixture.labels.visual)) {
    const result = report.visual.find((r) => r.imagePath === imagePath);
    if (result === undefined) {
      throw new Error(`${fixture.id}: no screenshot pair evaluated for labeled image ${imagePath}`);
    }
    if (result.status === "invalid-image") {
      throw new Error(`${fixture.id}: labeled image ${imagePath} is not a valid image pair (${result.error ?? "invalid"})`);
    }
    const probability = result.status === "scored" && result.probability !== null ? result.probability : 0;
    const source: SampleSource =
      result.status === "scored" ? "model" : result.status === "unchanged" ? "unchanged" : "failed-open";
    samples.push({ caseId: fixture.id, kind: "visual", target: imagePath, probability, groundTruthPositive: positive, band: band(probability, t), source });
  }
  return samples;
}

function domain(samples: readonly ReplaySample[], t: Thresholds): ReplayDomain {
  const metrics = evaluateShadowReplay(
    samples.map((s) => ({ id: `${s.caseId}:${s.target}`, probability: s.probability, groundTruthPositive: s.groundTruthPositive })),
    t.low,
    t.high,
  );
  const jev = samples.filter((s) => s.source === "model").map((s) => s.probability);
  return { metrics, modelTieCollapse: detectTieCollapse(jev), modelScored: jev.length };
}

function addCost(a: CostSummary, b: CostSummary): CostSummary {
  return {
    calls: a.calls + b.calls,
    callsWithUsage: a.callsWithUsage + b.callsWithUsage,
    reportedInputTokens: a.reportedInputTokens + b.reportedInputTokens,
    reportedCostUsd: a.reportedCostUsd + b.reportedCostUsd,
    xrayCalls: a.xrayCalls + b.xrayCalls,
    xrayCostUsd: a.xrayCostUsd + b.xrayCostUsd,
    projectedTextInputTokens: a.projectedTextInputTokens + b.projectedTextInputTokens,
    projectedTextCostUsd: a.projectedTextCostUsd + b.projectedTextCostUsd,
    usdPerMillionInputTokens: a.usdPerMillionInputTokens,
  };
}

export interface ReplayOptions {
  readonly runner: JevRunner;
  readonly mode: Exclude<RunMode, "deterministic-only">;
  readonly thresholds?: Thresholds;
  readonly xray?: boolean;
  readonly log?: (message: string) => void;
}

export async function runReplay(cases: readonly FixtureCase[], options: ReplayOptions): Promise<ReplayResult> {
  const thresholds = options.thresholds ?? DEFAULT_THRESHOLDS;
  if (!(thresholds.low > 0)) {
    throw new RangeError("replay needs a low threshold greater than 0, because unscored docs carry probability 0. low must be greater than 0.");
  }
  const reports: Record<string, DocsDriftReport> = {};
  const samples: ReplaySample[] = [];
  let cost: CostSummary | null = null;
  const models = new Set<string>();
  for (const fixture of cases) {
    const report = await runDocsDrift({
      diff: fixture.diff,
      repo: fixture.repo,
      mode: options.mode,
      runner: options.runner,
      thresholds,
      xray: options.xray === true,
      ...(fixture.fresh !== null ? { freshCaptures: (p: string) => fixture.fresh!.readBytes(p) } : {}),
      log: (m) => options.log?.(`${fixture.id}: ${m}`),
    });
    reports[fixture.id] = report;
    for (const m of report.models) models.add(m);
    samples.push(...caseSamples(fixture, report));
    cost = cost === null ? report.cost : addCost(cost, report.cost);
  }
  return {
    mode: options.mode,
    thresholds,
    cases: cases.length,
    models: [...models].sort(),
    samples,
    text: domain(samples.filter((s) => s.kind === "text"), thresholds),
    visual: domain(samples.filter((s) => s.kind === "visual"), thresholds),
    failedOpen: samples.filter((s) => s.source === "failed-open").length,
    cost: cost ?? {
      calls: 0,
      callsWithUsage: 0,
      reportedInputTokens: 0,
      reportedCostUsd: 0,
      xrayCalls: 0,
      xrayCostUsd: 0,
      projectedTextInputTokens: 0,
      projectedTextCostUsd: 0,
      usdPerMillionInputTokens: 0,
    },
    reports,
  };
}

function domainLine(name: string, d: ReplayDomain): string {
  const m = d.metrics;
  return [
    `${name.padEnd(7)} n ${String(m.total).padStart(3)}`,
    `clear ${m.clearedCount}`,
    `review ${m.uncertainCount}`,
    `flag ${m.flaggedCount}`,
    `flag precision ${pct(m.flagPrecision)}`,
    `recall outside clear ${pct(m.recallOutsideClear)}`,
    `missed in clear ${m.missedPositivesInClear}`,
    `brier ${m.brierScore.toFixed(3)}`,
  ].join("  ");
}

function tieLine(name: string, d: ReplayDomain): string {
  const t = d.modelTieCollapse;
  const top = t.mostCommonRoundedScore === null ? "n/a" : t.mostCommonRoundedScore.toFixed(2);
  return `${name.padEnd(7)} model-scored ${d.modelScored}  most common ${top} x${t.tiedCount}  share ${pct(t.tieShare)}  ${t.warning ? "WARNING tie collapse" : "ok"}`;
}

export function formatReplay(result: ReplayResult): string {
  const c = result.cost;
  const lines = [
    `docs-drift replay  mode ${result.mode}  models ${result.models.join(", ") || "none"}  cases ${result.cases}  thresholds low ${result.thresholds.low.toFixed(2)} high ${result.thresholds.high.toFixed(2)}`,
    "",
    domainLine("text", result.text),
    domainLine("visual", result.visual),
    "",
    "tie collapse",
    tieLine("text", result.text),
    tieLine("visual", result.visual),
    "",
    `cost  calls ${c.calls}  with reported usage ${c.callsWithUsage}  reported input tokens ${c.reportedInputTokens}  reported $${c.reportedCostUsd.toFixed(6)}`,
    `      xray calls ${c.xrayCalls}  xray reported $${c.xrayCostUsd.toFixed(6)}`,
    `      projected text input ${c.projectedTextInputTokens} tokens (chars/4)  projected text $${c.projectedTextCostUsd.toFixed(6)}`,
    `failed open ${result.failedOpen}`,
    "",
    "samples",
  ];
  for (const s of result.samples) {
    const truth = s.groundTruthPositive ? "drift" : "ok";
    lines.push(
      `  ${s.kind.padEnd(6)} ${s.band.padEnd(9)} p ${s.probability.toFixed(2)}  ${truth.padEnd(5)}  ${s.source.padEnd(13)} ${s.caseId}  ${s.target}`,
    );
  }
  if (result.mode === "stub") {
    lines.push(
      "",
      "stub mode scores come from deterministic heuristics in src/stub.ts, not from Jev. Run without --stub and with TYPESAFE_API_KEY set to replay against the live API.",
    );
  }
  return `${lines.join("\n")}\n`;
}
