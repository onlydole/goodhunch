import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateShadowReplay, type JevRunner, type ShadowReplayMetrics, type ShadowSample } from "@goodhunch/core";
import { indexRepo, loadSecurityPolicy, readReportFile, verifyReport } from "./deterministic.ts";
import { DEFAULT_THRESHOLDS, LANES, triageReport, type Lane, type RunMode, type TriageResult } from "./triage.ts";

export interface ReplayLabel {
  readonly id: string;
  readonly file: string;
  readonly category: string;
  readonly genuine: boolean;
  readonly expectedLane: Lane;
  readonly note?: string;
}

export interface ReplayManifest {
  readonly repo: string;
  readonly securityPolicy?: string;
  readonly reports: readonly ReplayLabel[];
}

export interface ReplayRow {
  readonly id: string;
  readonly category: string;
  readonly genuine: boolean;
  readonly expectedLane: Lane;
  readonly lane: Lane;
  readonly laneMatches: boolean;
  readonly decidedBy: TriageResult["decidedBy"];
  readonly probability: number | null;
  readonly inputTokens: number | null;
  readonly estimatedCostUsd: number | null;
  readonly latencyMs: number | null;
  readonly longContext: boolean;
  readonly calls: number;
}

export interface EndToEndMetrics {
  readonly genuineTotal: number;
  readonly genuineSentToReporter: number;
  readonly recallOutsideRequestRepro: number | null;
  readonly fastTrackCount: number;
  readonly fastTrackPrecision: number | null;
  readonly nonGenuineTotal: number;
  readonly nonGenuineHandledByTemplate: number;
  readonly escalationRate: number;
  readonly laneAccuracy: number;
  readonly shortCircuited: number;
  readonly failClosed: number;
  readonly laneCounts: Readonly<Record<Lane, number>>;
}

export interface ReplayCost {
  readonly tokenSource: "api-usage" | "stub-estimate";
  readonly totalInputTokens: number;
  readonly totalCostUsd: number;
  readonly costPer1000Reports: number | null;
  readonly jevCalls: number;
  readonly meteredCalls: number;
  readonly meanLatencyMs: number | null;
}

export interface ReplaySummary {
  readonly mode: RunMode;
  readonly model: string | null;
  readonly thresholds: { readonly low: number; readonly high: number };
  readonly total: number;
  readonly rows: readonly ReplayRow[];
  readonly shadow: ShadowReplayMetrics | null;
  readonly endToEnd: EndToEndMetrics;
  readonly cost: ReplayCost;
}

function assertLane(value: unknown, context: string): Lane {
  if (typeof value !== "string" || !(LANES as readonly string[]).includes(value)) {
    throw new Error(`${context} has an unknown lane: ${String(value)}`);
  }
  return value as Lane;
}

export function loadManifest(fixturesDir: string): ReplayManifest {
  const path = join(fixturesDir, "labels.json");
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (typeof raw.repo !== "string" || !Array.isArray(raw.reports)) {
    throw new Error(`${path} must have a "repo" string and a "reports" array`);
  }
  const reports = raw.reports.map((entry, i): ReplayLabel => {
    const r = entry as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.file !== "string" || typeof r.genuine !== "boolean") {
      throw new Error(`${path} reports[${i}] needs string id, string file, and boolean genuine`);
    }
    return {
      id: r.id,
      file: r.file,
      category: typeof r.category === "string" ? r.category : r.genuine ? "genuine" : "other",
      genuine: r.genuine,
      expectedLane: assertLane(r.expectedLane, `${path} reports[${i}]`),
      ...(typeof r.note === "string" ? { note: r.note } : {}),
    };
  });
  return {
    repo: raw.repo,
    ...(typeof raw.securityPolicy === "string" ? { securityPolicy: raw.securityPolicy } : {}),
    reports,
  };
}

async function mapPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      const item = items[i] as T;
      results[i] = await fn(item);
    }
  });
  await Promise.all(workers);
  return results;
}

export async function runReplay(params: {
  readonly fixturesDir: string;
  readonly runner: JevRunner;
  readonly mode: RunMode;
  readonly thresholds?: { readonly low: number; readonly high: number };
  readonly model?: string;
  readonly concurrency?: number;
}): Promise<ReplaySummary> {
  const fixturesDir = resolve(params.fixturesDir);
  const manifest = loadManifest(fixturesDir);
  const thresholds = params.thresholds ?? DEFAULT_THRESHOLDS;
  const repo = indexRepo(join(fixturesDir, manifest.repo));
  const policy = loadSecurityPolicy(repo, manifest.securityPolicy !== undefined ? join(fixturesDir, manifest.securityPolicy) : undefined);

  const results = await mapPool(manifest.reports, params.concurrency ?? 4, async (label) => {
    const report = readReportFile(join(fixturesDir, label.file), label.id);
    const facts = verifyReport(report, repo, policy);
    const result = await triageReport(
      { report, facts, policy, repo },
      { runner: params.runner, mode: params.mode, thresholds, ...(params.model !== undefined ? { model: params.model } : {}) },
    );
    return { label, result };
  });

  const rows: ReplayRow[] = results.map(({ label, result }) => ({
    id: label.id,
    category: label.category,
    genuine: label.genuine,
    expectedLane: label.expectedLane,
    lane: result.lane,
    laneMatches: result.lane === label.expectedLane,
    decidedBy: result.decidedBy,
    probability: result.jev?.support ?? null,
    inputTokens: result.cost.inputTokens,
    estimatedCostUsd: result.cost.estimatedCostUsd,
    latencyMs: result.cost.latencyMs,
    longContext: result.context?.longContext ?? false,
    calls: result.cost.calls,
  }));

  const samples: ShadowSample[] = rows.flatMap((r) =>
    r.probability === null
      ? []
      : [{ id: r.id, probability: r.probability, groundTruthPositive: r.genuine, ...(r.inputTokens !== null ? { inputTokens: r.inputTokens } : {}) }],
  );
  const shadow = samples.length > 0 ? evaluateShadowReplay(samples, thresholds.low, thresholds.high) : null;

  const genuine = rows.filter((r) => r.genuine);
  const nonGenuine = rows.filter((r) => !r.genuine);
  const fastTrack = rows.filter((r) => r.lane === "fast-track-maintainer");
  const genuineSentToReporter = genuine.filter((r) => r.lane === "request-repro-template").length;
  const laneCounts = Object.fromEntries(LANES.map((l) => [l, rows.filter((r) => r.lane === l).length])) as Record<Lane, number>;
  const total = rows.length;

  const jevCalls = rows.reduce((sum, r) => sum + r.calls, 0);
  const meteredCalls = rows.reduce((sum, r) => sum + (r.inputTokens !== null && r.estimatedCostUsd !== null ? r.calls : 0), 0);
  const totalInputTokens = rows.reduce((sum, r) => sum + (r.inputTokens ?? 0), 0);
  const totalCostUsd = rows.reduce((sum, r) => sum + (r.estimatedCostUsd ?? 0), 0);
  const latencies = rows.flatMap((r) => (r.latencyMs !== null && r.decidedBy === "jev" ? [r.latencyMs] : []));
  const model = results.find((r) => r.result.cost.model !== null)?.result.cost.model ?? null;

  return {
    mode: params.mode,
    model,
    thresholds,
    total,
    rows,
    shadow,
    endToEnd: {
      genuineTotal: genuine.length,
      genuineSentToReporter,
      recallOutsideRequestRepro: genuine.length === 0 ? null : (genuine.length - genuineSentToReporter) / genuine.length,
      fastTrackCount: fastTrack.length,
      fastTrackPrecision: fastTrack.length === 0 ? null : fastTrack.filter((r) => r.genuine).length / fastTrack.length,
      nonGenuineTotal: nonGenuine.length,
      nonGenuineHandledByTemplate: nonGenuine.filter((r) => r.lane === "request-repro-template").length,
      escalationRate: total === 0 ? 0 : laneCounts["escalate-deep-review"] / total,
      laneAccuracy: total === 0 ? 0 : rows.filter((r) => r.laneMatches).length / total,
      shortCircuited: rows.filter((r) => r.decidedBy === "deterministic").length,
      failClosed: rows.filter((r) => r.decidedBy === "fail-closed").length,
      laneCounts,
    },
    cost: {
      tokenSource: params.mode === "live" ? "api-usage" : "stub-estimate",
      totalInputTokens,
      totalCostUsd,
      costPer1000Reports: total === 0 || (jevCalls > 0 && meteredCalls === 0) ? null : (totalCostUsd / total) * 1000,
      jevCalls,
      meteredCalls,
      meanLatencyMs: latencies.length === 0 ? null : Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length),
    },
  };
}

function pct(x: number | null): string {
  return x === null ? "n/a" : `${(x * 100).toFixed(1)}%`;
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

export function formatReplay(summary: ReplaySummary): string {
  const lines: string[] = [];
  lines.push(`sec-triage shadow replay (${summary.mode} mode, model ${summary.model ?? "none"})`);
  if (summary.mode === "stub") {
    lines.push("NOTE: stub mode answers come from text rules over the request state, not from Jev. Use them to test plumbing, not to judge Jev accuracy.");
  }
  lines.push(`thresholds low=${summary.thresholds.low} high=${summary.thresholds.high}, ${summary.total} reports`, "");
  lines.push(`${pad("report", 32)} ${pad("truth", 13)} ${pad("p", 6)} ${pad("lane", 24)} ${pad("expected", 24)} ok  by`);
  for (const r of summary.rows) {
    lines.push(
      `${pad(r.id, 32)} ${pad(r.category, 13)} ${pad(r.probability === null ? "-" : r.probability.toFixed(3), 6)} ${pad(r.lane, 24)} ${pad(r.expectedLane, 24)} ${r.laneMatches ? "yes" : "NO "} ${r.decidedBy}`,
    );
  }
  lines.push("");
  const e = summary.endToEnd;
  lines.push("End-to-end routing (all reports)");
  lines.push(`  genuine reports sent back to reporter: ${e.genuineSentToReporter} of ${e.genuineTotal}`);
  lines.push(`  recall outside request-repro lane:    ${pct(e.recallOutsideRequestRepro)}`);
  lines.push(`  fast-track precision:                 ${pct(e.fastTrackPrecision)} (${e.fastTrackCount} fast-tracked)`);
  lines.push(`  non-genuine handled by template:      ${e.nonGenuineHandledByTemplate} of ${e.nonGenuineTotal}`);
  lines.push(`  escalation rate:                      ${pct(e.escalationRate)}`);
  lines.push(`  lane accuracy vs labels:              ${pct(e.laneAccuracy)}`);
  lines.push(`  decided without Jev:                  ${e.shortCircuited}`);
  lines.push(`  fail-closed escalations:              ${e.failClosed}`);
  lines.push("");
  const s = summary.shadow;
  if (s === null) {
    lines.push("Shadow calibration: no Jev-scored reports.");
  } else {
    lines.push(`Shadow calibration (${s.total} reports with a support score, positive = genuine vulnerability)`);
    lines.push(`  recall outside clear: ${pct(s.recallOutsideClear)} (${s.missedPositivesInClear} genuine reports in clear)`);
    lines.push(`  flag precision:       ${s.flaggedCount === 0 ? "n/a (nothing flagged)" : pct(s.flagPrecision)}`);
    lines.push(`  clear / uncertain / flag: ${s.clearedCount} / ${s.uncertainCount} / ${s.flaggedCount}`);
    lines.push(`  Brier score:          ${s.brierScore.toFixed(4)}`);
    lines.push(
      `  tie collapse:         ${s.tieCollapse.warning ? "WARNING" : "ok"} (${s.tieCollapse.tiedCount} of ${s.tieCollapse.totalCount} at ${s.tieCollapse.mostCommonRoundedScore ?? "n/a"})`,
    );
  }
  lines.push("");
  const c = summary.cost;
  lines.push(`Cost (${c.tokenSource === "api-usage" ? "measured from API usage" : "estimated, stub token counts are chars/4"})`);
  lines.push(`  input tokens:         ${c.totalInputTokens.toLocaleString("en-US")}`);
  lines.push(`  total:                $${c.totalCostUsd.toFixed(6)}`);
  lines.push(`  metered Jev requests: ${c.meteredCalls} of ${c.jevCalls}${c.meteredCalls < c.jevCalls ? " (cost below is a lower bound)" : ""}`);
  lines.push(`  per 1,000 reports:    ${c.costPer1000Reports === null ? "n/a (no metered calls)" : `$${c.costPer1000Reports.toFixed(4)}`}`);
  lines.push(`  mean Jev latency:     ${c.meanLatencyMs === null ? "n/a" : `${c.meanLatencyMs} ms`}`);
  return lines.join("\n");
}

export const DEFAULT_FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures");
