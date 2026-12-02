#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { createLiveJevRunner, type JevRunner } from "@goodhunch/core";
import { parseUnifiedDiff } from "./diff.ts";
import { analyzeDiff } from "./deterministic.ts";
import { createGhActionFetcher, parseActionRepo, type ActionEvidence } from "./action-verify.ts";
import { ApprovalInputError, findMaintainerApproval, type MaintainerApproval } from "./approval.ts";
import { gitBlobSource, gitRevisionBinding, treeBlobSource, type BlobSource } from "./structure.ts";
import type { PackageEvidence } from "./deterministic.ts";
import { DEFAULT_GATE_CONFIG, runGate, type GateConfig } from "./gate.ts";
import { buildPackageDiffDetailed, IntegrityError } from "./package-diff.ts";
import { renderAnnotations, renderMarkdownSummary } from "./report.ts";
import { DEFAULT_FIXTURE_DIR, loadFixtures, renderReplayMarkdown, runReplay } from "./replay.ts";
import { createHeuristicStubRunner } from "./stub.ts";

export const USAGE_EXIT = 64;

const USAGE = `jev-supply-chain <command> [options]

Commands
  gate     Evaluate one dependency PR diff and exit 0 (auto-merge-safe), 1 (human-review), or 2 (block-and-escalate)
  replay   Shadow-replay the fixture set and report clear rate, recall, tie collapse, and cost
  bumps    Print exact npm version changes parsed from the lockfile, one
           "name@from name@to from-integrity to-integrity" per line,
           and exit 3 when more than --limit (default 50) changes were found
  package-diff  Verify two pinned tarballs against lockfile integrity and print their content diff.
           Exits 3 when either tarball fails integrity verification. --evidence <path> appends a
           JSON record of the verified pair for the gate's --evidence
  smoke    Call the live Jev API once on a fixture and print real latency and token usage

Shared options
  --stub              Use the offline heuristic stub runner (never presented as Jev output)
  --live              Require TYPESAFE_API_KEY and call api.typesafe.ai
  --low <p>           Clear threshold (default ${DEFAULT_GATE_CONFIG.low})
  --high <p>          Flag threshold (default ${DEFAULT_GATE_CONFIG.high})
  --timeout-ms <ms>   Jev request timeout (default ${DEFAULT_GATE_CONFIG.timeoutMs})
  --model <name>      Jev model override

Whole-file options (gate and bumps)
  --repo <path>       Load each changed file's before and after copy from this git repository,
                      by the blob ids in a "git diff --full-index" patch
  --tree <dir>        Load blobs by hashing every file under a directory, repeatable
  --base-rev <rev>    With --repo and --head-rev, require each old blob to be <rev>:<path>
  --head-rev <rev>    With --repo and --base-rev, require each new blob to be <rev>:<path>

gate options
  --diff <path>       The PR's unified diff, repeatable, "-" reads stdin
  --package-diff <p>  An npm diff of dependency contents, repeatable
  --action-diff <p>   A pre-fetched unified diff of a bumped GitHub Action, repeatable
  --action-evidence <p>  JSON lines of verified GitHub Action provenance records
  --verify-actions    Verify GitHub Action SHA provenance and fetch compare diffs via gh api
  --title <text>      PR title    --author <login>    --head-ref <ref>    --base-ref <ref>
  --xray              Run leave-one-hunk-out ablation to attribute the risk score
  --xray-on-risk      Run the ablation only when Jev raises behavioral risk (uncertain or flag)
  --incomplete <tag>  Record an input the caller could not collect, repeatable, floors at human-review
  --json <path>       Write the JSON report to a file (stdout prints the Markdown summary instead)
  --summary <path>    Append the Markdown summary (defaults to $GITHUB_STEP_SUMMARY when set)
  --annotations       Print GitHub workflow annotations (defaults on when GITHUB_ACTIONS=true)
  --evidence <path>   JSON lines from package-diff --evidence. Each lockfile bump then needs a
                      record with matching versions and integrity
  --reviews <path>    The PR's reviews as JSON from the GitHub API. A maintainer approval of
                      --head-sha clears human-review (never block-and-escalate)
  --head-sha <sha>    The full head commit the diff was built from
  --maintainer <login>  A login that counts as a maintainer besides the repository owner, repeatable
  --reviewer-permissions <path>  JSON map of reviewer login to repository permission. Reviewers
                      with admin, maintain, or write count as maintainers

replay options
  --fixtures <dir>    Fixture directory with manifest.json (default bundled fixtures)
  --json <path>       Write the JSON replay report to a file
  --markdown          Print the Markdown replay table instead of JSON
`;

class UsageError extends Error {}

function numberOption(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new UsageError(`--${name} must be a number`);
  return parsed;
}

interface RunnerChoice {
  readonly runner: JevRunner | null;
  readonly mode: string;
}

function chooseRunner(flags: { stub?: boolean; live?: boolean }, env: NodeJS.ProcessEnv): RunnerChoice {
  if (flags.stub && flags.live) throw new UsageError("--stub and --live are mutually exclusive");
  if (flags.stub) return { runner: createHeuristicStubRunner(), mode: "stub" };
  const apiKey = env.TYPESAFE_API_KEY;
  if (apiKey !== undefined && apiKey !== "") {
    return {
      runner: createLiveJevRunner({ apiKey, ...(env.TYPESAFE_BASE_URL ? { baseURL: env.TYPESAFE_BASE_URL } : {}) }),
      mode: "live",
    };
  }
  if (flags.live) throw new UsageError("--live requires TYPESAFE_API_KEY");
  return { runner: null, mode: "no-credentials" };
}

function configFrom(values: Record<string, unknown>): Partial<GateConfig> {
  const config: { -readonly [K in keyof GateConfig]?: GateConfig[K] } = {};
  const low = numberOption(values.low as string | undefined, "low");
  const high = numberOption(values.high as string | undefined, "high");
  const timeoutMs = numberOption(values["timeout-ms"] as string | undefined, "timeout-ms");
  if (low !== undefined) config.low = low;
  if (high !== undefined) config.high = high;
  if (timeoutMs !== undefined) config.timeoutMs = timeoutMs;
  if (typeof values.model === "string") config.model = values.model;
  const l = config.low ?? DEFAULT_GATE_CONFIG.low;
  const h = config.high ?? DEFAULT_GATE_CONFIG.high;
  if (!(l >= 0 && h <= 1 && l <= h)) throw new UsageError(`expected 0 <= low <= high <= 1, got low=${l}, high=${h}`);
  return config;
}

function readDiff(path: string, stdin: () => string): string {
  return path === "-" ? stdin() : readFileSync(path, "utf8");
}

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly env: NodeJS.ProcessEnv;
  readonly stdin: () => string;
}

const defaultIo: CliIo = {
  stdout: (t) => process.stdout.write(t),
  stderr: (t) => process.stderr.write(t),
  env: process.env,
  stdin: () => readFileSync(0, "utf8"),
};

const SHARED_OPTIONS = {
  stub: { type: "boolean" },
  live: { type: "boolean" },
  low: { type: "string" },
  high: { type: "string" },
  "timeout-ms": { type: "string" },
  model: { type: "string" },
  json: { type: "string" },
} as const;

const BLOB_OPTIONS = {
  repo: { type: "string" },
  tree: { type: "string", multiple: true },
  "base-rev": { type: "string" },
  "head-rev": { type: "string" },
} as const;

function bindingFrom(values: { repo?: string | undefined; "base-rev"?: string | undefined; "head-rev"?: string | undefined }) {
  const base = values["base-rev"];
  const head = values["head-rev"];
  if ((base === undefined) !== (head === undefined)) throw new UsageError("--base-rev and --head-rev go together");
  if (base === undefined || head === undefined) return null;
  if (values.repo === undefined) throw new UsageError("--base-rev and --head-rev need --repo");
  return gitRevisionBinding(values.repo, base, head);
}

const FULL_SHA1 = /^[0-9a-f]{40}$/;

function readVerifiedDataBlobs(value: unknown, prefix: string): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const clean: Record<string, string> = {};
  for (const [path, blob] of Object.entries(value)) {
    if (path.startsWith(prefix) && typeof blob === "string" && FULL_SHA1.test(blob)) clean[path] = blob;
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function readEvidence(path: string): PackageEvidence[] {
  const out: PackageEvidence[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const v = JSON.parse(line) as Record<string, unknown>;
      if (![v.name, v.from, v.to, v.fromIntegrity, v.toIntegrity].every((x) => typeof x === "string")) continue;
      const verifiedDataBlobs = readVerifiedDataBlobs(v.verifiedDataBlobs, `node_modules/${v.name as string}/`);
      const manifestBlob = typeof v.manifestBlob === "string" && FULL_SHA1.test(v.manifestBlob) ? v.manifestBlob : undefined;
      out.push({
        name: v.name as string,
        from: v.from as string,
        to: v.to as string,
        fromIntegrity: v.fromIntegrity as string,
        toIntegrity: v.toIntegrity as string,
        ...(manifestBlob !== undefined ? { manifestBlob } : {}),
        ...(verifiedDataBlobs !== undefined ? { verifiedDataBlobs } : {}),
      });
    } catch {
    }
  }
  return out;
}

function readActionEvidence(path: string): ActionEvidence[] {
  const out: ActionEvidence[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.trim() === "") continue;
    try {
      const v = JSON.parse(line) as Record<string, unknown>;
      if (
        typeof v.repo === "string" &&
        typeof v.from === "string" &&
        typeof v.to === "string" &&
        typeof v.reachableFrom === "string" &&
        typeof v.diffIncluded === "boolean"
      ) {
        const validActionEvidence =
          parseActionRepo(v.repo) === v.repo &&
          /^[0-9a-f]{40}$/.test(v.from) &&
          /^[0-9a-f]{40}$/.test(v.to) &&
          v.reachableFrom !== "" &&
          v.diffIncluded;
        const verifiedDataBlobs = validActionEvidence ? readVerifiedDataBlobs(v.verifiedDataBlobs, `actions/${v.repo}/`) : undefined;
        out.push({
          repo: v.repo,
          from: v.from,
          to: v.to,
          reachableFrom: v.reachableFrom,
          diffIncluded: v.diffIncluded,
          ...(verifiedDataBlobs !== undefined ? { verifiedDataBlobs } : {}),
        });
      }
    } catch {
    }
  }
  return out;
}

function blobSourceFrom(values: { repo?: string | undefined; tree?: string[] | undefined }): BlobSource | null {
  if (values.repo !== undefined && values.tree !== undefined) throw new UsageError("use --repo or --tree, not both");
  if (values.repo !== undefined) return gitBlobSource(values.repo);
  if (values.tree !== undefined) return treeBlobSource(...values.tree);
  return null;
}

function readPermissions(path: string): Record<string, string> {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(Object.entries(parsed).filter((e): e is [string, string] => typeof e[1] === "string"));
  } catch {
    return {};
  }
}

async function gateCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      ...SHARED_OPTIONS,
      diff: { type: "string", multiple: true },
      "package-diff": { type: "string", multiple: true },
      "action-diff": { type: "string", multiple: true },
      "action-evidence": { type: "string" },
      "verify-actions": { type: "boolean" },
      title: { type: "string" },
      author: { type: "string" },
      "head-ref": { type: "string" },
      "base-ref": { type: "string" },
      xray: { type: "boolean" },
      "xray-on-risk": { type: "boolean" },
      incomplete: { type: "string", multiple: true },
      summary: { type: "string" },
      annotations: { type: "boolean" },
      ...BLOB_OPTIONS,
      reviews: { type: "string" },
      "head-sha": { type: "string" },
      maintainer: { type: "string", multiple: true },
      "reviewer-permissions": { type: "string" },
      evidence: { type: "string" },
    },
    strict: true,
  });
  if (!values.diff || values.diff.length === 0) throw new UsageError("gate requires at least one --diff");
  let approval: MaintainerApproval | null = null;
  if (values.reviews !== undefined) {
    const headSha = values["head-sha"];
    if (headSha === undefined) throw new UsageError("--reviews requires --head-sha");
    try {
      approval = findMaintainerApproval(JSON.parse(readFileSync(values.reviews, "utf8")) as unknown, {
        headSha,
        ...(values.author !== undefined ? { prAuthor: values.author } : {}),
        maintainers: (values.maintainer ?? []).flatMap((m) => m.split(",")),
        ...(values["reviewer-permissions"] !== undefined ? { permissions: readPermissions(values["reviewer-permissions"]) } : {}),
      });
    } catch (error) {
      if (!(error instanceof ApprovalInputError) && !(error instanceof SyntaxError)) throw error;
      io.stderr(`warning: ignoring unreadable --reviews (${error.message})\n`);
      approval = null;
    }
  }
  const config = configFrom(values);
  const { runner, mode } = chooseRunner(values, io.env);
  const diffs = values.diff.map((d) => readDiff(d, io.stdin));
  const packageDiffs = (values["package-diff"] ?? []).map((d) => readDiff(d, io.stdin));
  const actionDiffs = (values["action-diff"] ?? []).map((d) => readDiff(d, io.stdin));
  const report = await runGate({
    diffs,
    packageDiffs,
    actionDiffs,
    actionEvidence: values["action-evidence"] !== undefined ? readActionEvidence(values["action-evidence"]) : null,
    actionFetcher: values["verify-actions"] ? createGhActionFetcher({ env: io.env }) : null,
    runner,
    mode,
    config,
    xray: values.xray ? true : values["xray-on-risk"] ? "on-risk" : false,
    inputGaps: values.incomplete ?? [],
    blobs: blobSourceFrom(values),
    verifyFile: bindingFrom(values),
    evidence: values.evidence !== undefined ? readEvidence(values.evidence) : values.repo !== undefined ? [] : null,
    approval,
    pullRequest: {
      ...(values.title !== undefined ? { title: values.title } : {}),
      ...(values.author !== undefined ? { author: values.author } : {}),
      ...(values["head-ref"] !== undefined ? { headRef: values["head-ref"] } : {}),
      ...(values["base-ref"] !== undefined ? { baseRef: values["base-ref"] } : {}),
    },
  });

  const markdown = renderMarkdownSummary(report);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  const summaryPath = values.summary ?? io.env.GITHUB_STEP_SUMMARY;
  if (summaryPath) appendFileSync(summaryPath, `${markdown}\n`);
  if (values.annotations ?? io.env.GITHUB_ACTIONS === "true") {
    for (const line of renderAnnotations(report)) io.stdout(`${line}\n`);
  }
  if (values.json) {
    writeFileSync(values.json, json);
    io.stdout(markdown);
  } else {
    io.stdout(json);
  }
  return report.exitCode;
}

async function replayCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { ...SHARED_OPTIONS, fixtures: { type: "string" }, markdown: { type: "boolean" } },
    strict: true,
  });
  const config = configFrom(values);
  const { runner, mode } = chooseRunner(values, io.env);
  if (runner === null) {
    throw new UsageError("replay needs --stub or TYPESAFE_API_KEY; without Jev every sample fails closed");
  }
  const fixtures = loadFixtures(values.fixtures ?? DEFAULT_FIXTURE_DIR);
  const report = await runReplay({ fixtures, runner, mode, config });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.json) writeFileSync(values.json, json);
  io.stdout(values.markdown ? renderReplayMarkdown(report) : values.json ? renderReplayMarkdown(report) : json);
  return 0;
}

async function bumpsCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { diff: { type: "string", multiple: true }, limit: { type: "string" }, ...BLOB_OPTIONS },
    strict: true,
  });
  if (!values.diff || values.diff.length === 0) throw new UsageError("bumps requires at least one --diff");
  const limit = numberOption(values.limit, "limit") ?? 50;
  const files = values.diff.flatMap((d) => parseUnifiedDiff(readDiff(d, io.stdin)));
  const seen = new Set<string>();
  for (const bump of analyzeDiff(files, { blobs: blobSourceFrom(values), verifyFile: bindingFrom(values) }).bumps) {
    if (bump.source !== "lockfile") continue;
    const sri = (value: string | null | undefined) => (value ? value.trim().split(/\s+/).join(",") : "-");
    const line = `${bump.name}@${bump.from} ${bump.name}@${bump.to} ${sri(bump.fromIntegrity)} ${sri(bump.integrity)}`;
    if (seen.has(line)) continue;
    seen.add(line);
    if (seen.size > limit) {
      io.stderr(`bumps: truncated at --limit ${limit}\n`);
      return 3;
    }
    io.stdout(`${line}\n`);
  }
  return 0;
}

async function packageDiffCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      name: { type: "string" },
      "from-tarball": { type: "string" },
      "to-tarball": { type: "string" },
      "from-integrity": { type: "string" },
      "to-integrity": { type: "string" },
      "from-version": { type: "string" },
      "to-version": { type: "string" },
      evidence: { type: "string" },
    },
    strict: true,
  });
  const name = values.name;
  const fromVersion = values["from-version"];
  const toVersion = values["to-version"];
  const fromTarball = values["from-tarball"];
  const toTarball = values["to-tarball"];
  const fromIntegrity = values["from-integrity"];
  const toIntegrity = values["to-integrity"];
  if (!name || !fromTarball || !toTarball || !fromIntegrity || !toIntegrity || !fromVersion || !toVersion) {
    throw new UsageError(
      "package-diff requires --name, --from-tarball, --to-tarball, --from-integrity, --to-integrity, --from-version, and --to-version",
    );
  }
  try {
    const built = buildPackageDiffDetailed({ name, fromTarball, toTarball, fromIntegrity, toIntegrity, fromVersion, toVersion });
    io.stdout(built.diff);
    if (values.evidence !== undefined) {
      const record: Record<string, unknown> = {
        name,
        from: fromVersion,
        to: toVersion,
        fromIntegrity,
        toIntegrity,
        manifestBlob: built.manifestBlob,
      };
      if (Object.keys(built.verifiedDataBlobs).length > 0) record.verifiedDataBlobs = built.verifiedDataBlobs;
      appendFileSync(values.evidence, `${JSON.stringify(record)}\n`);
    }
    return 0;
  } catch (err) {
    io.stderr(`package-diff: ${err instanceof Error ? err.message : String(err)}\n`);
    return err instanceof IntegrityError ? 3 : 1;
  }
}

async function smokeCommand(args: string[], io: CliIo): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { ...SHARED_OPTIONS, fixture: { type: "string" }, fixtures: { type: "string" } },
    strict: true,
  });
  if (values.stub) throw new UsageError("smoke only runs against the live API");
  const { runner, mode } = chooseRunner({ live: true }, io.env);
  const fixtures = loadFixtures(values.fixtures ?? DEFAULT_FIXTURE_DIR);
  const id = values.fixture ?? "npm-patch-ms";
  const fixture = fixtures.find((f) => f.id === id);
  if (fixture === undefined) throw new UsageError(`unknown fixture ${id}`);
  const report = await runGate({
    diffs: fixture.diffTexts,
    packageDiffs: fixture.packageDiffTexts,
    actionDiffs: fixture.actionDiffTexts,
    actionEvidence: fixture.actionEvidence ?? null,
    blobs: fixture.blobs,
    runner,
    mode,
    config: { ...configFrom(values), jevOnHardDeny: true },
    pullRequest: { title: fixture.title, author: fixture.author },
  });
  const result = {
    fixture: fixture.id,
    endpoint: io.env.TYPESAFE_BASE_URL ?? "https://api.typesafe.ai",
    status: report.jev.status,
    model: report.jev.model,
    requestId: report.jev.requestId,
    latencyMs: report.jev.latencyMs,
    inputTokens: report.jev.inputTokens,
    outputTokens: report.jev.outputTokens,
    estimatedCostUsd: report.jev.estimatedCostUsd,
    routingProbability: report.jev.routingProbability,
    decision: report.decision,
    error: report.jev.error,
  };
  io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  return report.jev.status === "ok" ? 0 : 1;
}

export async function main(argv: string[], io: CliIo = defaultIo): Promise<number> {
  const [command, ...rest] = argv;
  try {
    const wantsHelp =
      command === "help" || command === "--help" || command === "-h" || (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h"));
    if (command === undefined || wantsHelp) {
      io.stdout(USAGE);
      return command === undefined ? USAGE_EXIT : 0;
    }
    if (command === "gate") return await gateCommand(rest, io);
    if (command === "replay") return await replayCommand(rest, io);
    if (command === "bumps") return await bumpsCommand(rest, io);
    if (command === "smoke") return await smokeCommand(rest, io);
    if (command === "package-diff") return await packageDiffCommand(rest, io);
    throw new UsageError(`unknown command ${command}`);
  } catch (err) {
    if (err instanceof UsageError || (err instanceof TypeError && "code" in err && String(err.code).startsWith("ERR_PARSE_ARGS"))) {
      io.stderr(`error: ${err.message}\n\n${USAGE}`);
      return USAGE_EXIT;
    }
    throw err;
  }
}

if (import.meta.main) {
  process.exitCode = await main(process.argv.slice(2));
}
