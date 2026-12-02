#!/usr/bin/env bun
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createLiveJevRunner, type JevRunner } from "@goodhunch/core";
import { indexRepo, loadSecurityPolicy, readReportFile, verifyReport, type DeterministicFacts } from "./deterministic.ts";
import { DEFAULT_FIXTURES_DIR, formatReplay, loadManifest, runReplay } from "./replay.ts";
import { createFactsStubRunner } from "./stub.ts";
import { renderTemplate, type RenderedTemplate } from "./templates.ts";
import { DEFAULT_MODEL, DEFAULT_THRESHOLDS, triageReport, type RunMode, type TriageResult } from "./triage.ts";

export class UsageError extends Error {}

export const EXIT_FAILED_CLOSED = 3;

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

const USAGE = `Usage
  sec-triage triage <report.md|report.json> [--repo <dir>] [--security <SECURITY.md>] [options]
  sec-triage replay [--fixtures <dir>] [options]
  sec-triage smoke [--fixtures <dir>] [--report-id <id>]

Modes
  --stub                 Offline mode. Answers come from text rules, not Jev.
  (default)              Live mode. Requires TYPESAFE_API_KEY and calls api.typesafe.ai.

Options
  --model <id>           Jev model (default ${DEFAULT_MODEL})
  --low <p> --high <p>   Thresholds for every Noul answer and the support score (default ${DEFAULT_THRESHOLDS.low} and ${DEFAULT_THRESHOLDS.high})
  --xray                 Run leave-one-out chunk ablation on the report sections (triage only)
  --format <f>           json (default), markdown, or summary
  --out <file>           Write the JSON result to a file
  --template-out <file>  Write the rendered Markdown template to a file
  --project <name>       Project name used in reporter templates
  --report-id <id>       Override the report id (triage) or pick a fixture (smoke)
  --concurrency <n>      Parallel Jev calls during replay (default 4)

Exit codes
  0  triage finished and routed the report
  1  unexpected error, nothing was routed
  2  usage error, including live mode without TYPESAFE_API_KEY
  3  Jev failed and the report failed closed to escalate-deep-review, with output still written
`;

function parseProbability(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) throw new UsageError(`--${name} must be a number between 0 and 1`);
  return n;
}

export function resolveRunner(stub: boolean, env: Record<string, string | undefined>): { runner: JevRunner; mode: RunMode } {
  if (stub) return { runner: createFactsStubRunner(), mode: "stub" };
  const apiKey = env.TYPESAFE_API_KEY;
  if (apiKey === undefined || apiKey.trim().length === 0) {
    throw new UsageError("TYPESAFE_API_KEY is not set. Set it for live Jev calls, or pass --stub for offline mode.");
  }
  return {
    runner: createLiveJevRunner({
      apiKey,
      ...(env.TYPESAFE_BASE_URL ? { baseURL: env.TYPESAFE_BASE_URL } : {}),
    }),
    mode: "live",
  };
}

export interface TriageOutput {
  readonly result: TriageResult;
  readonly facts: DeterministicFacts;
  readonly template: RenderedTemplate;
}

function summaryLine(out: TriageOutput): string {
  const r = out.result;
  const p = r.jev?.support != null ? r.jev.support.toFixed(3) : "-";
  return `${r.reportId}\tlane=${r.lane}\tdecidedBy=${r.decidedBy}\tp=${p}\treasons=${r.reasons.map((x) => x.code).join(",")}`;
}

export async function main(argv: readonly string[], env: Record<string, string | undefined>, io: CliIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      options: {
        repo: { type: "string" },
        security: { type: "string" },
        fixtures: { type: "string" },
        stub: { type: "boolean", default: false },
        model: { type: "string" },
        low: { type: "string" },
        high: { type: "string" },
        xray: { type: "boolean", default: false },
        format: { type: "string", default: "json" },
        out: { type: "string" },
        "template-out": { type: "string" },
        project: { type: "string" },
        "report-id": { type: "string" },
        concurrency: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    io.stderr(`${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;
  if (values.help || command === undefined || command === "help") {
    io.stdout(USAGE);
    return command === undefined && !values.help ? 2 : 0;
  }

  try {
    const thresholds = {
      low: parseProbability(values.low, "low", DEFAULT_THRESHOLDS.low),
      high: parseProbability(values.high, "high", DEFAULT_THRESHOLDS.high),
    };
    if (thresholds.low > thresholds.high) throw new UsageError("--low must not exceed --high");
    const format = values.format ?? "json";
    if (!["json", "markdown", "summary"].includes(format)) throw new UsageError("--format must be json, markdown, or summary");

    if (command === "triage") {
      const reportPath = rest[0];
      if (reportPath === undefined) throw new UsageError("triage needs a report file");
      const { runner, mode } = resolveRunner(values.stub ?? false, env);
      const repo = indexRepo(resolve(values.repo ?? "."));
      const policy = loadSecurityPolicy(repo, values.security);
      const report = readReportFile(reportPath, values["report-id"]);
      const facts = verifyReport(report, repo, policy);
      const result = await triageReport(
        { report, facts, policy, repo },
        {
          runner,
          mode,
          thresholds,
          xray: values.xray ?? false,
          ...(values.model !== undefined ? { model: values.model } : {}),
        },
      );
      const template = renderTemplate(result, facts, policy, values.project !== undefined ? { projectName: values.project } : {});
      const output: TriageOutput = { result, facts, template };
      const json = `${JSON.stringify(output, null, 2)}\n`;
      if (values.out !== undefined) writeFileSync(values.out, json);
      if (values["template-out"] !== undefined) writeFileSync(values["template-out"], template.markdown);
      if (format === "json") io.stdout(json);
      else if (format === "markdown") io.stdout(template.markdown);
      else io.stdout(`${summaryLine(output)}\n`);
      return result.decidedBy === "fail-closed" ? EXIT_FAILED_CLOSED : 0;
    }

    if (command === "replay") {
      const { runner, mode } = resolveRunner(values.stub ?? false, env);
      const concurrency = values.concurrency !== undefined ? Number(values.concurrency) : 4;
      if (!Number.isInteger(concurrency) || concurrency < 1) throw new UsageError("--concurrency must be a positive integer");
      const summary = await runReplay({
        fixturesDir: values.fixtures ?? DEFAULT_FIXTURES_DIR,
        runner,
        mode,
        thresholds,
        concurrency,
        ...(values.model !== undefined ? { model: values.model } : {}),
      });
      if (values.out !== undefined) writeFileSync(values.out, `${JSON.stringify(summary, null, 2)}\n`);
      io.stdout(format === "json" ? `${JSON.stringify(summary, null, 2)}\n` : `${formatReplay(summary)}\n`);
      return 0;
    }

    if (command === "smoke") {
      if (values.stub) throw new UsageError("smoke always calls the live API. Drop --stub.");
      const { runner, mode } = resolveRunner(false, env);
      const fixturesDir = resolve(values.fixtures ?? DEFAULT_FIXTURES_DIR);
      const manifest = loadManifest(fixturesDir);
      const wanted = values["report-id"] ?? manifest.reports[0]?.id;
      const label = manifest.reports.find((r) => r.id === wanted);
      if (label === undefined) throw new UsageError(`No fixture with id ${String(wanted)}`);
      const repo = indexRepo(join(fixturesDir, manifest.repo));
      const policy = loadSecurityPolicy(repo, manifest.securityPolicy !== undefined ? join(fixturesDir, manifest.securityPolicy) : undefined);
      const report = readReportFile(join(fixturesDir, label.file), label.id);
      const facts = verifyReport(report, repo, policy);
      const result = await triageReport(
        { report, facts, policy, repo },
        { runner, mode, thresholds, ...(values.model !== undefined ? { model: values.model } : {}) },
      );
      const smoke = {
        fixture: label.id,
        expectedLane: label.expectedLane,
        lane: result.lane,
        decidedBy: result.decidedBy,
        failure: result.failure,
        model: result.cost.model,
        requestId: result.cost.requestId,
        latencyMs: result.cost.latencyMs,
        inputTokens: result.cost.inputTokens,
        outputTokens: result.cost.outputTokens,
        estimatedCostUsd: result.cost.estimatedCostUsd,
        calls: result.cost.calls,
        longContext: result.context?.longContext ?? false,
        support: result.jev?.support ?? null,
        report: result.jev?.report ?? null,
        citations: result.jev?.citations ?? null,
      };
      io.stdout(`${JSON.stringify(smoke, null, 2)}\n`);
      return result.decidedBy === "fail-closed" ? 1 : 0;
    }

    throw new UsageError(`Unknown command ${command}`);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    io.stderr(`sec-triage failed: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

if (import.meta.main) {
  const code = await main(process.argv.slice(2), process.env, {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  });
  process.exitCode = code;
}
