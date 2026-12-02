#!/usr/bin/env bun
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createLiveJevRunner, type JevRunner } from "@goodhunch/core";
import { writeVisualArtifacts } from "./artifacts.ts";
import { DEFAULT_THRESHOLDS, runDocsDrift, type DocsDriftReport, type RunMode } from "./pipeline.ts";
import { parseUnifiedDiff, type FileDiff } from "./diff.ts";
import { excludePaths, isExcluded, loadRepoSnapshot } from "./repo.ts";
import { DEFAULT_FIXTURES_DIR, formatReplay, loadFixtureCase, loadFixtureCases, runReplay } from "./replay.ts";
import { renderAnnotations, renderCheckRun, renderMarkdown } from "./report.ts";
import { createDocsDriftStubRunner } from "./stub.ts";
import { evaluateTextDrift, type Thresholds } from "./text-drift.ts";
import { evaluateVisualDrift } from "./visual-drift.ts";
import { analyzeDeterministic } from "./deterministic.ts";

const USAGE = `docs-drift: PR docs, AGENTS.md, and screenshot drift detector on TypeSafe AI's Jev

Usage
  docs-drift check  --diff <file|-> [--repo <dir>] [--fresh <dir>] [options]
  docs-drift check  --base <git-ref> [--repo <dir>] [options]
  docs-drift replay [--fixtures <dir>] [--stub] [options]
  docs-drift smoke  [--overlays <dir>]

Modes
  --stub                 offline deterministic heuristics, labeled stub-heuristic
  --deterministic-only   plain-code checks only, no Jev calls
  (default)              live Jev, needs TYPESAFE_API_KEY

Options
  --repo <dir>           repository at the PR head (default .)
  --diff <file|->        unified diff of the PR, or - for stdin
  --base <ref>           build the diff with git diff <ref>...HEAD inside --repo
  --fresh <dir>          fresh screenshot captures, laid out at the same paths as the repo
  --low <p> --high <p>   routing thresholds (default ${DEFAULT_THRESHOLDS.low} and ${DEFAULT_THRESHOLDS.high})
  --xray                 leave-one-section-out ablation on docs that are not clear
  --json <file>          write the JSON report
  --markdown <file>      write the Markdown checklist
  --overlays <dir>       write SVG overlays for changed screenshots
  --png                  also write annotated PNGs next to the overlays
  --annotations          print GitHub workflow annotation commands
  --check-run <file>     write the conclusion and output of a GitHub Checks API check run
  --fail-on <level>      never (default), error, or flag
  --max-candidates <n>   cap docs sent to Jev (default 25)
  --exclude <path>       ignore files under a repo-relative path, repeatable
  --concurrency <n>      parallel Jev calls (default 8)
`;

class UsageError extends Error {}

const MAX_DIFF_BYTES = 256 * 2 ** 20;

function num(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new UsageError(`--${name} must be a number, got ${value}`);
  return n;
}

function thresholdsFrom(values: { low?: string; high?: string }): Thresholds {
  const t = { low: num(values.low, "low", DEFAULT_THRESHOLDS.low), high: num(values.high, "high", DEFAULT_THRESHOLDS.high) };
  if (t.low < 0 || t.high > 1 || t.low > t.high) throw new UsageError(`expected 0 <= low <= high <= 1, got ${t.low} and ${t.high}`);
  return t;
}

function resolveMode(values: { stub?: boolean; "deterministic-only"?: boolean }): { mode: RunMode; runner?: JevRunner } {
  if (values.stub && values["deterministic-only"]) throw new UsageError("pick one of --stub and --deterministic-only");
  if (values.stub) return { mode: "stub", runner: createDocsDriftStubRunner() };
  if (values["deterministic-only"]) return { mode: "deterministic-only" };
  if ((process.env.TYPESAFE_API_KEY ?? "").trim() === "") {
    throw new UsageError("TYPESAFE_API_KEY is not set. Set it for live Jev, or pass --stub or --deterministic-only.");
  }
  return { mode: "live", runner: createLiveJevRunner() };
}

const log = (message: string) => process.stderr.write(`docs-drift: ${message}\n`);

function writeOut(path: string, content: string | Uint8Array) {
  mkdirSync(dirname(resolve(path)), { recursive: true });
  writeFileSync(path, content);
}

function oneSided(f: FileDiff, kind: "add" | "remove"): FileDiff["hunks"] {
  return f.hunks.map((h) => ({ ...h, lines: h.lines.filter((l) => l.kind === kind) })).filter((h) => h.lines.length > 0);
}

function excludeFromDiff(files: readonly FileDiff[], exclude: readonly string[]): FileDiff[] {
  const out: FileDiff[] = [];
  for (const f of files) {
    const newOut = isExcluded(f.path, exclude);
    const oldOut = f.oldPath !== null && isExcluded(f.oldPath, exclude);
    if (f.status !== "renamed" || f.oldPath === null) {
      if (!newOut) out.push(f);
    } else if (!newOut && !oldOut) out.push(f);
    else if (newOut && !oldOut) out.push({ ...f, status: "deleted", path: f.oldPath, oldPath: null, hunks: oneSided(f, "remove") });
    else if (!newOut && oldOut) out.push({ ...f, status: "added", oldPath: null, hunks: oneSided(f, "add") });
  }
  return out;
}

function shouldFail(report: DocsDriftReport, level: string): boolean {
  if (level === "never") return false;
  const errors = report.summary.deterministicErrors > 0;
  if (level === "error") return errors;
  if (level === "flag") return errors || report.summary.flagged > 0;
  throw new UsageError(`--fail-on must be never, error, or flag, got ${level}`);
}

async function commandCheck(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string", default: "." },
      diff: { type: "string" },
      base: { type: "string" },
      fresh: { type: "string" },
      stub: { type: "boolean" },
      "deterministic-only": { type: "boolean" },
      low: { type: "string" },
      high: { type: "string" },
      xray: { type: "boolean" },
      json: { type: "string" },
      markdown: { type: "string" },
      overlays: { type: "string" },
      png: { type: "boolean" },
      annotations: { type: "boolean" },
      "check-run": { type: "string" },
      exclude: { type: "string", multiple: true },
      "fail-on": { type: "string", default: "never" },
      "max-candidates": { type: "string" },
      concurrency: { type: "string" },
    },
  });
  const repoDir = resolve(values.repo!);
  let diff: string;
  if (values.diff !== undefined) {
    diff = values.diff === "-" ? readFileSync(0, "utf8") : readFileSync(values.diff, "utf8");
  } else if (values.base !== undefined) {
    const pathspec = (values.exclude ?? []).map((p) => `:(exclude,top,literal)${p.replace(/\/+$/, "")}`);
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--find-renames", `${values.base}...HEAD`, ...(pathspec.length > 0 ? ["--", ".", ...pathspec] : [])];
    try {
      diff = execFileSync("git", args, { cwd: repoDir, encoding: "utf8", maxBuffer: MAX_DIFF_BYTES });
    } catch (err) {
      if ((err as { code?: string }).code === "ENOBUFS") throw new UsageError(`git diff is over ${MAX_DIFF_BYTES / 2 ** 20} MB. Pass a smaller --diff file.`);
      throw err;
    }
  } else {
    throw new UsageError("check needs --diff <file|-> or --base <ref>");
  }
  const { mode, runner } = resolveMode(values);
  const freshRepo = values.fresh !== undefined ? loadRepoSnapshot(resolve(values.fresh)) : undefined;
  const freshCaptures = freshRepo ? (p: string) => freshRepo.readBytes(p) : undefined;

  const exclude = values.exclude ?? [];
  const report = await runDocsDrift({
    diff: exclude.length === 0 ? diff : excludeFromDiff(parseUnifiedDiff(diff), exclude),
    repo: excludePaths(loadRepoSnapshot(repoDir), exclude),
    mode,
    ...(runner !== undefined ? { runner } : {}),
    ...(freshCaptures !== undefined ? { freshCaptures } : {}),
    thresholds: thresholdsFrom(values),
    xray: values.xray === true,
    maxCandidates: num(values["max-candidates"], "max-candidates", 25),
    concurrency: num(values.concurrency, "concurrency", 8),
    log,
  });

  const overlays: Record<string, string> = {};
  if (values.overlays !== undefined && freshCaptures !== undefined) {
    for (const w of writeVisualArtifacts(report.visual, freshCaptures, values.overlays, { png: values.png === true, caption: `mode ${mode}`, log })) {
      overlays[w.imagePath] = values.markdown !== undefined ? relative(dirname(resolve(values.markdown)), resolve(w.svg)) : w.svg;
      log(`wrote ${w.svg}${w.png !== null ? ` and ${w.png}` : ""}`);
    }
  }
  const markdown = renderMarkdown(report, { overlays });
  if (values.json !== undefined) writeOut(values.json, `${JSON.stringify(report, null, 2)}\n`);
  if (values.markdown !== undefined) writeOut(values.markdown, markdown);
  if (values["check-run"] !== undefined) writeOut(values["check-run"], `${JSON.stringify(renderCheckRun(report), null, 2)}\n`);
  if (values.annotations === true) for (const line of renderAnnotations(report)) process.stdout.write(`${line}\n`);
  if (values.json === undefined && values.markdown === undefined && values.annotations !== true && values["check-run"] === undefined) process.stdout.write(markdown);
  return shouldFail(report, values["fail-on"]!) ? 1 : 0;
}

async function commandReplay(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      fixtures: { type: "string", default: DEFAULT_FIXTURES_DIR },
      stub: { type: "boolean" },
      low: { type: "string" },
      high: { type: "string" },
      xray: { type: "boolean" },
      json: { type: "string" },
      overlays: { type: "string" },
      png: { type: "boolean" },
    },
  });
  const { mode, runner } = resolveMode({ ...(values.stub !== undefined ? { stub: values.stub } : {}) });
  const replayThresholds = thresholdsFrom(values);
  if (replayThresholds.low <= 0) throw new UsageError("replay needs --low greater than 0, because unscored docs carry probability 0");
  const cases = loadFixtureCases(resolve(values.fixtures!));
  if (cases.length === 0) throw new UsageError(`no fixture cases under ${values.fixtures}`);
  const result = await runReplay(cases, {
    runner: runner!,
    mode: mode as "live" | "stub",
    thresholds: replayThresholds,
    xray: values.xray === true,
    log,
  });
  process.stdout.write(formatReplay(result));
  if (values.json !== undefined) writeOut(values.json, `${JSON.stringify(result, null, 2)}\n`);
  if (values.overlays !== undefined) {
    for (const fixture of cases) {
      const report = result.reports[fixture.id];
      if (report === undefined || fixture.fresh === null) continue;
      for (const w of writeVisualArtifacts(report.visual, (p) => fixture.fresh!.readBytes(p), values.overlays, {
        png: values.png === true,
        prefix: `${fixture.id}__`,
        caption: `mode ${mode}`,
        log,
      })) {
        log(`wrote ${w.svg}${w.png !== null ? ` and ${w.png}` : ""}`);
      }
    }
  }
  return 0;
}

async function commandSmoke(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { overlays: { type: "string" }, fixtures: { type: "string", default: DEFAULT_FIXTURES_DIR } } });
  if ((process.env.TYPESAFE_API_KEY ?? "").trim() === "") {
    throw new UsageError("smoke hits the live API and needs TYPESAFE_API_KEY. It never falls back to the stub.");
  }
  const runner = createLiveJevRunner();
  const fixture = loadFixtureCase(join(resolve(values.fixtures!), "lantern-settings-label"));
  const analysis = analyzeDeterministic(fixture.diff, fixture.repo);
  const candidate = analysis.candidates.find((c) => c.path === "docs/settings.md");
  if (candidate === undefined) throw new Error("smoke fixture lost its docs/settings.md candidate");
  const text = await evaluateTextDrift(
    {
      docPath: candidate.path,
      docContent: fixture.repo.readText(candidate.path) ?? "",
      factChecks: candidate.factChecks,
      signals: candidate.reasons,
    },
    { runner, thresholds: DEFAULT_THRESHOLDS, timeoutMs: 30_000, log },
  );
  const imagePath = "docs/img/settings.png";
  const visual = await evaluateVisualDrift(
    {
      doc: "docs/settings.md",
      line: 1,
      imagePath,
      stored: fixture.repo.readBytes(imagePath)!,
      fresh: fixture.fresh!.readBytes(imagePath)!,
    },
    { runner, thresholds: DEFAULT_THRESHOLDS, log },
  );
  const metaLine = (label: string, m: { model: string; latencyMs: number; inputTokens: number | null; outputTokens: number | null; estimatedCostUsd: number | null; requestId: string | undefined } | null, err: string | null) =>
    m === null
      ? `${label}: failed (${err ?? "no response"})`
      : `${label}: model ${m.model}  latency ${m.latencyMs}ms  input tokens ${m.inputTokens ?? "unreported"}  output tokens ${m.outputTokens ?? "unreported"}  cost ${m.estimatedCostUsd === null ? "unknown" : `$${m.estimatedCostUsd.toFixed(6)}`}  request ${m.requestId ?? "n/a"}`;
  const lines = [
    "docs-drift smoke  live api.typesafe.ai",
    metaLine("text  ", text.meta, text.error),
    metaLine("visual", visual.meta.checks, visual.error),
    metaLine("box   ", visual.meta.boxes, visual.checks?.find((c) => c.boxError !== null)?.boxError ?? (visual.decision.band === "clear" ? "not needed, all checks clear" : null)),
    `text   band ${text.decision.band}  p ${text.probability?.toFixed(3) ?? "n/a"}  top ${text.topCheck ?? "n/a"}`,
    `visual band ${visual.decision.band}  p ${visual.probability?.toFixed(3) ?? "n/a"}`,
    ...(visual.checks ?? []).map(
      (c) => `  ${c.key.padEnd(20)} p ${c.probability.toFixed(3)}  ${c.decision.band}${c.box ? `  box ${JSON.stringify(c.box)} confidence ${c.boxConfidence ?? "null"}` : ""}`,
    ),
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
  if (values.overlays !== undefined) {
    for (const w of writeVisualArtifacts([visual], (p) => fixture.fresh!.readBytes(p), values.overlays, { png: true, caption: "live smoke", log })) {
      log(`wrote ${w.svg} and ${w.png}`);
    }
  }
  const boxFailed = (visual.checks ?? []).some((c) => c.boxError !== null);
  return text.status === "scored" && visual.status === "scored" && !boxFailed ? 0 : 1;
}

export async function main(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "check":
        return await commandCheck(rest);
      case "replay":
        return await commandReplay(rest);
      case "smoke":
        return await commandSmoke(rest);
      case undefined:
      case "help":
      case "--help":
      case "-h":
        process.stdout.write(USAGE);
        return command === undefined ? 2 : 0;
      default:
        throw new UsageError(`unknown command ${command}`);
    }
  } catch (err) {
    if (err instanceof UsageError || (err instanceof Error && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS"))) {
      process.stderr.write(`docs-drift: ${err.message}\n\n${USAGE}`);
      return 2;
    }
    throw err;
  }
}

if (import.meta.main) {
  if (!existsSync(DEFAULT_FIXTURES_DIR)) log(`fixtures not found at ${DEFAULT_FIXTURES_DIR}`);
  process.exit(await main(process.argv.slice(2)));
}
