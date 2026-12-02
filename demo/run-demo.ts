#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";

export interface CliResult {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type Exec = (args: readonly string[]) => CliResult;

export interface DemoOptions {
  readonly root: string;
  readonly outRoot: string;
  readonly live: boolean;
  readonly exec: Exec;
  readonly log?: (text: string) => void;
  readonly error?: (text: string) => void;
}

export class DemoCaseError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(message);
  }
}

const SUPPLY_CHAIN_DECISION_EXITS: Readonly<Record<number, string>> = {
  0: "auto-merge-safe",
  1: "human-review",
  2: "block-and-escalate",
};

function fail(label: string, reason: string, res: CliResult): never {
  throw new DemoCaseError(`${label}: ${reason}`, res.status !== 0 ? res.status : 1, res.stderr);
}

function readJsonReport(label: string, path: string, res: CliResult): unknown {
  if (!existsSync(path)) fail(label, `no fresh report at ${path}`, res);
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (err) {
    return fail(label, `${path} doesn't parse as JSON (${err instanceof Error ? err.message : String(err)})`, res);
  }
}

function clear(...paths: string[]): void {
  for (const p of paths) rmSync(p, { recursive: true, force: true });
}

const field = (value: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((v, k) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[k] : undefined), value);

export function checkDocsDrift(label: string, res: CliResult, jsonPath: string, markdownPath: string, live: boolean): void {
  if (res.status !== 0) fail(label, `exited ${res.status}`, res);
  const report = readJsonReport(label, jsonPath, res);
  const mode = live ? "live" : "stub";
  if (field(report, "mode") !== mode) fail(label, `report mode is ${String(field(report, "mode"))}, not ${mode}`, res);
  const failedOpen = field(report, "summary", "failedOpen");
  if (typeof failedOpen !== "number") fail(label, "report has no summary.failedOpen count", res);
  if (failedOpen > 0) fail(label, `${failedOpen} Jev check(s) failed open`, res);
  if (!existsSync(markdownPath)) fail(label, `no fresh checklist at ${markdownPath}`, res);
}

export function checkSecTriage(label: string, res: CliResult, jsonPath: string, markdownPath: string): void {
  if (res.status === 3) fail(label, "Jev failed and triage failed closed to human review (exit 3)", res);
  if (res.status !== 0) fail(label, `exited ${res.status}`, res);
  const output = readJsonReport(label, jsonPath, res);
  const decidedBy = field(output, "result", "decidedBy");
  if (decidedBy === undefined) fail(label, "report has no result.decidedBy", res);
  if (decidedBy === "fail-closed") fail(label, "report says triage failed closed", res);
  if (!existsSync(markdownPath)) fail(label, `no fresh checklist at ${markdownPath}`, res);
}

export function checkSupplyChain(label: string, res: CliResult, jsonPath: string, withXray: boolean): void {
  if (!(res.status in SUPPLY_CHAIN_DECISION_EXITS)) fail(label, `exited ${res.status}`, res);
  const report = readJsonReport(label, jsonPath, res);
  const exitCode = field(report, "exitCode");
  if (exitCode !== res.status) fail(label, `exited ${res.status}, but the report's exitCode is ${String(exitCode)}`, res);
  const decision = field(report, "decision");
  if (exitCode === 0 ? typeof decision !== "string" : decision !== SUPPLY_CHAIN_DECISION_EXITS[res.status]) {
    fail(label, `exited ${res.status}, but the report's decision is ${String(decision)}`, res);
  }
  const jevStatus = field(report, "jev", "status");
  if (jevStatus === "failed-closed") fail(label, "Jev failed closed", res);
  if (withXray) {
    const xray = field(report, "xray");
    if (xray === null || xray === undefined) fail(label, "X-ray was requested, but the report has none", res);
    if (field(xray, "status") === "error") fail(label, `X-ray failed (${String(field(xray, "error"))})`, res);
  }
}

export function runDemo(options: DemoOptions): number {
  const { root, outRoot, live, exec } = options;
  const log = options.log ?? ((text: string) => console.log(text));
  const error = options.error ?? ((text: string) => console.error(text));
  const banner = (title: string) => {
    log(`\n${"=".repeat(76)}`);
    log(`  ${title}`);
    log(`${"=".repeat(76)}\n`);
  };
  mkdirSync(outRoot, { recursive: true });

  log(`goodhunch interactive demo · mode=${live ? "live (api.typesafe.ai)" : "stub (offline)"}`);
  log(`Output artifacts directory: ${outRoot}`);

  try {
    banner("1/3  @goodhunch/docs-drift — UI Screenshot & Text Drift");
    {
      const label = "docs-drift";
      const uiDir = join(root, "demo/ui-drift");
      const overlaysDir = join(outRoot, "docs-drift-overlays");
      const jsonPath = join(outRoot, "docs-drift.json");
      const markdownPath = join(outRoot, "docs-drift.md");
      clear(overlaysDir, jsonPath, markdownPath);
      mkdirSync(overlaysDir, { recursive: true });
      const res = exec([
        "packages/docs-drift/src/cli.ts",
        "check",
        ...(live ? [] : ["--stub"]),
        "--repo",
        join(uiDir, "repo"),
        "--diff",
        join(uiDir, "pr.diff"),
        "--fresh",
        join(uiDir, "fresh"),
        "--overlays",
        overlaysDir,
        "--png",
        "--json",
        jsonPath,
        "--markdown",
        markdownPath,
      ]);
      checkDocsDrift(label, res, jsonPath, markdownPath, live);
      log(readFileSync(markdownPath, "utf8").trim());
      log(`\nAnnotated SVG & PNG overlays written to: ${overlaysDir}`);
    }

    banner("2/3  @goodhunch/sec-triage — Genuine Vulnerability vs AI Slop");
    {
      const repoDir = "packages/sec-triage/fixtures/repo";
      for (const [label, file, slug] of [
        ["Genuine vulnerability (01-static-path-traversal)", "packages/sec-triage/fixtures/reports/01-static-path-traversal.md", "genuine"],
        ["AI-generated slop (09-user-repository-sqli)", "packages/sec-triage/fixtures/reports/09-user-repository-sqli.md", "slop"],
      ] as const) {
        const outMd = join(outRoot, `sec-triage-${slug}.md`);
        const outJson = join(outRoot, `sec-triage-${slug}.json`);
        clear(outMd, outJson);
        const res = exec([
          "packages/sec-triage/src/cli.ts",
          "triage",
          file,
          "--repo",
          repoDir,
          ...(live ? [] : ["--stub"]),
          "--format",
          "summary",
          "--out",
          outJson,
          "--template-out",
          outMd,
        ]);
        checkSecTriage(`sec-triage ${slug}`, res, outJson, outMd);
        log(`Case: ${label}`);
        log(`  ${res.stdout.trim()}`);
        const preview = readFileSync(outMd, "utf8").split("\n").slice(0, 12).join("\n");
        log(`\n${preview}\n  [full checklist saved to ${outMd}]\n`);
      }
    }

    banner("3/3  @goodhunch/supply-chain — Behavioral Dependency Gate + X-Ray");
    {
      for (const [label, fixture, slug, withXray] of [
        ["Routine npm patch bump (npm-patch-ms)", "packages/supply-chain/fixtures/npm-patch-ms", "benign", false],
        ["Sneaky behavioral telemetry (unexpected-telemetry + --xray)", "packages/supply-chain/fixtures/unexpected-telemetry", "telemetry", true],
      ] as const) {
        const outJson = join(outRoot, `supply-chain-${slug}.json`);
        clear(outJson);
        const res = exec([
          "packages/supply-chain/src/cli.ts",
          "gate",
          ...(live ? ["--live"] : ["--stub"]),
          "--diff",
          join(fixture, "pr.diff"),
          "--package-diff",
          join(fixture, "package.diff"),
          "--tree",
          join(fixture, "before"),
          "--tree",
          join(fixture, "after"),
          ...(withXray ? ["--xray"] : []),
          "--json",
          outJson,
        ]);
        checkSupplyChain(`supply-chain ${slug}`, res, outJson, withXray);
        log(`Case: ${label} (exit=${res.status})`);
        log(res.stdout.trim());
        log("");
      }
    }
  } catch (err) {
    if (!(err instanceof DemoCaseError)) throw err;
    error(`demo: ${err.message}`);
    if (err.stderr.trim() !== "") error(err.stderr.trimEnd());
    return err.exitCode;
  }

  banner("Done — all artifacts saved under demo/out/");
  log("Tip: open docs/index.html in any browser to explore the interactive visual showcase.");
  return 0;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const live = process.argv.includes("--live");
  if (live && !process.env.TYPESAFE_API_KEY) {
    console.error("demo: --live requires TYPESAFE_API_KEY in the environment. Run `bun run demo` for offline stub mode.");
    process.exit(2);
  }
  const exec: Exec = (args) => {
    const res = spawnSync("bun", args, { cwd: root, encoding: "utf8" });
    if (res.status === null) {
      return { status: 1, stdout: res.stdout ?? "", stderr: `failed to launch bun ${args[0]}: ${res.error?.message ?? `signal ${res.signal}`}` };
    }
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  };
  process.exitCode = runDemo({ root, outRoot: join(root, "demo/out"), live, exec });
}
