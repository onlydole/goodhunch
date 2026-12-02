import {
  decideBand,
  decideOnFailure,
  isRecord,
  noul,
  runChunkAblation,
  type BandDecision,
  type ChunkAttribution,
  type JevRunner,
  type NamedChunk,
  type NoulQuestion,
} from "@goodhunch/core";
import type { ContentValue } from "@typesafe-ai/sdk";
import { parseActionRepo, verifyActionBump, type ActionEvidence, type ActionFetcher } from "./action-verify.ts";
import { addedLines, hunkPatchText, parseUnifiedDiff, type DiffFile, type DiffLine } from "./diff.ts";
import type { BlobSource } from "./structure.ts";
import type { MaintainerApproval } from "./approval.ts";
import {
  analyzeDiff,
  classifyCodeFile,
  classifyPath,
  collectRuntimeReferences,
  collectVerifiedDataBlobs,
  fileScope,
  verifiedActionPairsForBumps,
  type DeterministicPolicy,
  type DeterministicReport,
  type StaticFinding,
  type PackageEvidence,
} from "./deterministic.ts";

export const RISK_TIERS = ["auto-merge-safe", "human-review", "block-and-escalate"] as const;
export type RiskTier = (typeof RISK_TIERS)[number];

export const EXIT_CODES: Readonly<Record<RiskTier, 0 | 1 | 2>> = {
  "auto-merge-safe": 0,
  "human-review": 1,
  "block-and-escalate": 2,
};

const TIER_RANK: Readonly<Record<RiskTier, number>> = {
  "auto-merge-safe": 0,
  "human-review": 1,
  "block-and-escalate": 2,
};

export type ChangeKind = "actions" | "npm" | "mixed";

export const NPM_BEHAVIOR_KEYS = [
  "network_egress",
  "credential_access",
  "install_script",
  "obfuscated_code",
  "process_execution",
  "destructive_filesystem",
  "untrusted_source",
] as const;
export type NpmBehaviorKey = (typeof NPM_BEHAVIOR_KEYS)[number];

export const ACTION_BEHAVIOR_KEYS = [
  "workflow_permissions_broadened",
  "workflow_unpinned_ref",
  "workflow_privileged_trigger",
  "workflow_untrusted_checkout",
  "workflow_command_exfil_or_rce",
] as const;
export type ActionBehaviorKey = (typeof ACTION_BEHAVIOR_KEYS)[number];

export const BEHAVIOR_KEYS = [...NPM_BEHAVIOR_KEYS, ...ACTION_BEHAVIOR_KEYS] as const;
export type BehaviorKey = (typeof BEHAVIOR_KEYS)[number];

export function buildNpmQuestions(): Record<NpmBehaviorKey, NoulQuestion> {
  return {
    network_egress: noul(
      "Does `package_change.added_code` add new executable code that opens an outbound network connection (HTTP/HTTPS request, fetch, socket, WebSocket, DNS lookup, or remote download) that was not present before?",
      {
        true: "Added executable code introduces a new outbound HTTP/HTTPS call, fetch, socket, WebSocket, DNS query, telemetry ping, webhook, or remote download.",
        false: "No added code opens a new outbound network connection, or network terms only appear in comments, type definitions, error guards on an existing connection, protocol buffer helpers, or unchanged code.",
      },
    ),
    credential_access: noul(
      "Does `package_change.added_code` add new code that reads secrets, tokens, API keys, passwords, cloud/CI/npm credentials, or sensitive credential files (such as `.npmrc`, `.ssh`, `.aws`, or dumping `process.env`)?",
      {
        true: "Added code reads credential environment variables (such as NPM_TOKEN, GITHUB_TOKEN, AWS_SECRET_ACCESS_KEY), serializes or dumps process.env, or reads credential files such as .npmrc, ~/.ssh, or ~/.aws.",
        false: "Added code does not read credentials or secret files, or only reads non-secret settings such as NODE_ENV, CI, TERM, COLORTERM, NO_COLOR, FORCE_COLOR, or DEBUG.",
      },
    ),
    install_script: noul(
      "Does `package_change.manifest_changes` or `package_change.lockfile_changes` add or change a package install-time execution hook (`preinstall`, `install`, `postinstall`, `hasInstallScript: true`, `requiresBuild: true`, or `binding.gyp`)?",
      {
        true: "A package.json adds or modifies a preinstall, install, or postinstall script string, a lockfile newly marks hasInstallScript or requiresBuild as true, or a binding.gyp build file is added.",
        false: "No install-time hook is added or changed; only version numbers, library source code, test/build/lint scripts, or non-script configuration objects changed.",
      },
    ),
    obfuscated_code: noul(
      "Does `package_change.added_code` add intentionally obfuscated or concealed executable logic (such as `_0x` obfuscator variables, hex/unicode escape tables assembling `require`/`https`/`eval`, or encoded payloads decoded and executed at runtime)?",
      {
        true: "Added code conceals its behavior with obfuscator identifiers (_0x...), hex or unicode escape tables decoding API calls, String.fromCharCode payloads, or base64 blobs decoded into executed code.",
        false: "Added code is ordinary readable source code, standard bundler/minifier output without concealed string tables, type definitions, or plain data tables.",
      },
    ),
    process_execution: noul(
      "Does `package_change.added_code` add new executable code that spawns an external OS process or shell command (such as `child_process`, `spawn`, `exec`, `execFile`, `Bun.spawn`, `os.system`, or piping a download to a shell)?",
      {
        true: "Added executable code introduces new process or shell command execution via child_process, spawn, exec, execFile, runtime spawn APIs, or shell invocation.",
        false: "No added code spawns external processes or shell commands (RegExp .exec() calls, comments, and escaping helpers that do not introduce a new spawn do not count).",
      },
    ),
    destructive_filesystem: noul(
      "Does `package_change.added_code` add new executable code that recursively deletes, wipes, or overwrites user or project files outside ordinary cache or build output paths (such as protestware or destructive sabotage)?",
      {
        true: "Added executable code walks user, home, parent, or arbitrary directories to delete, unlink, truncate, or overwrite files with junk or ransom/protest messages.",
        false: "No added code performs destructive file deletion or overwriting (routine temp/cache cleanup, atomic write-to-target helpers, or test fixture teardown do not count).",
      },
    ),
    untrusted_source: noul(
      "Does `package_change.lockfile_changes` resolve any package over plain insecure `http://` or from a registry tarball URL whose package name or version disagrees with the declared lockfile entry?",
      {
        true: "A lockfile entry resolves a tarball over unencrypted http://, or a registry URL points to a different package name or version than the entry claims.",
        false: "Every changed tarball URL uses HTTPS (including standard registries or GitHub/codeload git-hosted tarballs matching the entry) and has no insecure http:// or mismatched tarball URL.",
      },
    ),
  };
}

export function buildActionQuestions(): Record<ActionBehaviorKey, NoulQuestion> {
  return {
    workflow_permissions_broadened: noul(
      "Does `workflow_change.permission_changes` grant new or broader `GITHUB_TOKEN` permissions (`write`, `write-all`, removing a `permissions:` restriction, or adding `secrets: inherit`)?",
      {
        true: "workflow_change.permission_changes shows a new write permission scope, write-all, a removed permissions block, or secrets: inherit.",
        false: "workflow_change.permission_changes is empty or permissions remain unchanged or stricter.",
      },
    ),
    workflow_unpinned_ref: noul(
      "Does `workflow_change.added_uses_refs` or `workflow_change.action_bumps` introduce or switch any external `uses:` reference to a mutable tag, branch name, or short hash instead of a full 40-character hexadecimal commit SHA (or Docker sha256 digest)?",
      {
        true: "An added or changed external uses: reference points to a mutable tag (such as @v4), branch (such as @main), or short SHA instead of a 40-character commit SHA, or a Docker image without a sha256 digest.",
        false: "Every changed external uses: reference is pinned to a full 40-character commit SHA (is_pinned / to_is_full_sha is true) or uses a local ./ path.",
      },
    ),
    workflow_privileged_trigger: noul(
      "Does `workflow_change.trigger_changes` add a privileged GitHub Actions trigger (`pull_request_target` or `workflow_run`)?",
      {
        true: "workflow_change.trigger_changes.added_triggers includes pull_request_target or workflow_run, or unverified_trigger_lines adds one of those events.",
        false: "No pull_request_target or workflow_run trigger is added.",
      },
    ),
    workflow_untrusted_checkout: noul(
      "Does `workflow_change.checkout_changes` check out untrusted pull request head code (such as `github.event.pull_request.head.sha` or `head.ref`) in a workflow whose `workflow_change.trigger_changes.active_triggers` include `pull_request_target` or `workflow_run`?",
      {
        true: "A workflow with pull_request_target or workflow_run in active_triggers adds or modifies a checkout step whose ref points at untrusted PR head code.",
        false: "workflow_change.checkout_changes is empty, or no checkout of untrusted PR head code occurs under a privileged trigger.",
      },
    ),
    workflow_command_exfil_or_rce: noul(
      "Does `workflow_change.command_changes` add a shell command or inline script that exfiltrates secrets/tokens externally or downloads and executes remote code (such as piping `curl` or `wget` to a shell)?",
      {
        true: "workflow_change.command_changes adds a run command or script that sends secrets/tokens to an external host or downloads and executes remote code.",
        false: "workflow_change.command_changes is empty or only contains routine build, test, or CI commands with no secret exfiltration or remote code execution.",
      },
    ),
  };
}

export function buildGateQuestions(kind: ChangeKind = "mixed"): Record<string, NoulQuestion> {
  if (kind === "actions") return buildActionQuestions();
  if (kind === "npm") return buildNpmQuestions();
  return { ...buildNpmQuestions(), ...buildActionQuestions() };
}

export function questionKeysFor(kind: ChangeKind): readonly BehaviorKey[] {
  if (kind === "actions") return ACTION_BEHAVIOR_KEYS;
  if (kind === "npm") return NPM_BEHAVIOR_KEYS;
  return BEHAVIOR_KEYS;
}

export type GateQuestions = ReturnType<typeof buildGateQuestions>;

export interface GateConfig {
  readonly low: number;
  readonly high: number;
  readonly timeoutMs: number;
  readonly model?: string;
  /** Upper bound on serialized hunk text sent to Jev. Anything dropped floors the decision at human review. */
  readonly maxStateChars: number;
  /** Send the Danger Zone long-context header once the state crosses this many characters. */
  readonly longContextThresholdChars: number;
  /** Still call Jev when a deterministic deny already blocks (used by shadow replay for calibration). */
  readonly jevOnHardDeny: boolean;
  readonly maxXrayChunks: number;
  /** Upper bound on total hunk text sent in one xray ablation request. */
  readonly maxXrayStateChars: number;
  readonly policy?: Partial<DeterministicPolicy>;
}

export const DEFAULT_GATE_CONFIG: GateConfig = {
  low: 0.25,
  high: 0.75,
  timeoutMs: 30_000,
  maxStateChars: 120_000,
  longContextThresholdChars: 48_000,
  jevOnHardDeny: false,
  maxXrayChunks: 8,
  maxXrayStateChars: 32_000,
};

export interface PullRequestContext {
  readonly title?: string;
  readonly author?: string;
  readonly headRef?: string;
  readonly baseRef?: string;
}

export interface JevAnswers {
  readonly changeKind: ChangeKind;
  readonly behaviors: Readonly<Partial<Record<BehaviorKey, number>>>;
}

export type JevStatus = "ok" | "failed-closed" | "skipped-hard-deny";

export interface JevSection {
  readonly status: JevStatus;
  readonly changeKind: ChangeKind;
  readonly model: string | null;
  readonly latencyMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly estimatedCostUsd: number | null;
  readonly requestId: string | null;
  readonly error: string | null;
  readonly answers: JevAnswers | null;
  readonly routingProbability: number | null;
  readonly band: BandDecision | null;
  readonly thresholds: { readonly low: number; readonly high: number };
  readonly stateChars: number;
  readonly longContext: boolean;
  readonly omittedHunks: readonly string[];
}

export type XraySection =
  | {
      readonly status: "ok";
      readonly baselineProbability: number;
      readonly totalCostUsd: number;
      readonly attributions: readonly ChunkAttribution[];
      readonly omittedHunks: readonly string[];
    }
  | { readonly status: "error"; readonly error: string }
  | { readonly status: "skipped"; readonly reason: string };

export interface GateReport {
  readonly schemaVersion: 1;
  readonly tool: "@goodhunch/supply-chain";
  readonly mode: string;
  readonly decision: RiskTier;
  readonly exitCode: 0 | 1 | 2;
  readonly reasons: readonly string[];
  /** The maintainer approval that cleared a `human-review` decision, when one did. The decision itself is unchanged. */
  readonly clearedBy: MaintainerApproval | null;
  readonly pullRequest: PullRequestContext;
  readonly deterministic: DeterministicReport;
  readonly jev: JevSection;
  readonly xray: XraySection | null;
}

export interface RunGateParams {
  /** The pull request's own unified diff (repo scope). */
  readonly diffs: readonly string[];
  /** Generated `npm diff` output of dependency contents (dependency scope). */
  readonly packageDiffs?: readonly string[];
  /** `null` means no Jev credentials, which fails closed like any other Jev error. */
  readonly runner: JevRunner | null;
  /** Free-form label recorded in the report, such as `live` or `stub`. */
  readonly mode: string;
  readonly pullRequest?: PullRequestContext;
  readonly config?: Partial<GateConfig>;
  /** `true` always runs leave-one-hunk-out ablation. `"on-risk"` runs it only when Jev raised behavioral risk. */
  readonly xray?: boolean | "on-risk";
  /**
   * Labels for inputs the caller could not collect (for example an `npm diff` that failed).
   * Each one floors the decision at human review because Jev did not see the whole change.
   */
  readonly inputGaps?: readonly string[];
  /** Where to load the full before and after copy of each changed file by blob id. */
  readonly blobs?: BlobSource | null;
  /**
   * Floor every workflow, manifest, and lockfile change that wasn't verified as a whole file at
   * human review. On by default; only offline experiments turn it off.
   */
  readonly requireStructure?: boolean;
  /** Ties blob ids to the analyzed commits, from `gitRevisionBinding`. */
  readonly verifyFile?: ((file: DiffFile) => string | null) | null;
  /** Verified tarball records from `package-diff --evidence`. */
  readonly evidence?: readonly PackageEvidence[] | null;
  /** Pre-verified GitHub Action provenance records (offline fixtures or CLI). */
  readonly actionEvidence?: readonly ActionEvidence[] | null;
  /** Pre-fetched unified diffs of bumped GitHub Actions (prefixed with `actions/<owner>/<repo>/`). */
  readonly actionDiffs?: readonly string[];
  /** Injectable GitHub API fetcher to verify Action SHA provenance and fetch compare diffs. */
  readonly actionFetcher?: ActionFetcher | null;
  /** A maintainer approval of the analyzed head commit, from `findMaintainerApproval`. Clears `human-review` only. */
  readonly approval?: MaintainerApproval | null;
}

interface HunkEntry {
  readonly id: string;
  readonly path: string;
  readonly scope: "repo" | "dependency";
  readonly kind: ReturnType<typeof classifyPath>;
  readonly priority: number;
  readonly text: string;
  readonly addedLines: readonly string[];
  readonly removedLines: readonly string[];
  readonly clipped: boolean;
}

const FULL_SHA = /^[0-9a-f]{40}$/;
const DOCKER_DIGEST = /@sha256:[0-9a-f]{64}$/;
const PINNED_USES_LINE = /^(\s*(?:-\s*)?['"]?uses['"]?\s*:\s*['"]?)([^'"\s#,}\]]+)@([0-9a-f]{40}|sha256:[0-9a-f]{64})(['"]?\s*(?:#.*)?)$/;
const SUSPICIOUS_LOCK_LINE =
  /"hasInstallScript"\s*:\s*true|\brequiresBuild\s*:\s*true|http:\/\/|(?:git\+)?(?:ssh|git|file):\/\/|github:/;
const MAX_LINE_CHARS = 4_000;
const MAX_FINDINGS_IN_STATE = 25;
const MAX_OMITTED_IN_STATE = 25;
const MAX_BUMPS_IN_STATE = 100;

function isPinnedRef(ref: string): boolean {
  return FULL_SHA.test(ref) || DOCKER_DIGEST.test(ref);
}

function clipLine(line: string): string {
  if (line.length <= MAX_LINE_CHARS) return line;
  const half = Math.floor(MAX_LINE_CHARS / 2) - 20;
  return `${line.slice(0, half)} ...[${line.length - MAX_LINE_CHARS} chars omitted]... ${line.slice(line.length - half)}`;
}

/** Determine whether a PR touches only GitHub Actions workflows, only npm/package files, or both. */
export function determineChangeKind(files: readonly DiffFile[]): ChangeKind {
  let hasWorkflow = false;
  let hasOther = false;
  for (const file of files) {
    const scope = fileScope(file);
    const kind = classifyPath(file.path, scope);
    if (scope === "repo" && kind === "workflow") hasWorkflow = true;
    else hasOther = true;
  }
  if (hasWorkflow && !hasOther) return "actions";
  if (hasWorkflow && hasOther) return "mixed";
  return "npm";
}

function isPurePinSwapPair(del: DiffLine | undefined, add: DiffLine | undefined): boolean {
  if (del === undefined || add === undefined) return false;
  const dm = PINNED_USES_LINE.exec(del.text);
  const am = PINNED_USES_LINE.exec(add.text);
  if (dm === null || am === null) return false;
  return dm[1] === am[1] && dm[2] === am[2];
}

function extractWorkflowNonPinLines(workflowFiles: readonly DiffFile[]): {
  added: Array<{ file: string; line: number | null; text: string }>;
  removed: Array<{ file: string; line: number | null; text: string }>;
} {
  const added: Array<{ file: string; line: number | null; text: string }> = [];
  const removed: Array<{ file: string; line: number | null; text: string }> = [];
  for (const file of workflowFiles) {
    for (const hunk of file.hunks) {
      let i = 0;
      const lines = hunk.lines;
      while (i < lines.length) {
        if (lines[i]?.kind === "ctx") {
          i += 1;
          continue;
        }
        const dels: DiffLine[] = [];
        const adds: DiffLine[] = [];
        while (i < lines.length && lines[i]?.kind === "del") dels.push(lines[i++]!);
        while (i < lines.length && lines[i]?.kind === "add") adds.push(lines[i++]!);
        const max = Math.max(dels.length, adds.length);
        for (let k = 0; k < max; k++) {
          const del = dels[k];
          const add = adds[k];
          if (isPurePinSwapPair(del, add)) continue;
          if (add !== undefined) added.push({ file: file.path, line: add.newLine, text: add.text });
          if (del !== undefined) removed.push({ file: file.path, line: del.oldLine, text: del.text });
        }
      }
    }
  }
  return { added, removed };
}

function filePriority(file: DiffFile, findings: readonly StaticFinding[]): number {
  const hasFinding = findings.some((f) => f.file === file.path);
  const scope = fileScope(file);
  const kind = classifyPath(file.path, scope);
  if (kind === "lockfile") return 6;
  if (hasFinding) return 0;
  if (kind === "source" || kind === "registry-config") return 1;
  if (kind === "workflow" || kind === "manifest") return 2;
  return 3;
}

function isIncludedInCodeState(
  file: DiffFile,
  findings: readonly StaticFinding[],
  runtimeRefs: ReadonlySet<string>,
  blobs?: BlobSource | null,
  verifiedDataBlobs?: ReadonlyMap<string, string> | null,
): boolean {
  const scope = fileScope(file);
  const kind = classifyPath(file.path, scope);
  if (kind === "lockfile" || kind === "workflow" || kind === "manifest" || kind === "docs") return false;
  if (findings.some((f) => f.file === file.path)) return true;
  const codeScope = classifyCodeFile(file, runtimeRefs, scope === "repo" ? blobs : null, verifiedDataBlobs);
  return codeScope !== "verified-data" && codeScope !== "verified-declaration";
}

function collectHunks(files: readonly DiffFile[], findings: readonly StaticFinding[]): HunkEntry[] {
  const entries: HunkEntry[] = [];
  for (const file of files) {
    const scope = fileScope(file);
    const kind = classifyPath(file.path, scope);
    const priority = filePriority(file, findings);
    for (const hunk of file.hunks) {
      entries.push({
        id: hunk.id,
        path: file.path,
        scope,
        kind,
        priority,
        text: hunkPatchText(hunk),
        addedLines: hunk.lines.filter((l) => l.kind === "add").map((l) => clipLine(l.text)),
        removedLines: hunk.lines.filter((l) => l.kind === "del").map((l) => clipLine(l.text)),
        clipped: hunk.lines.some((l) => l.kind !== "ctx" && l.text.length > MAX_LINE_CHARS),
      });
    }
  }
  return entries;
}

function selectWithinBudget(entries: readonly HunkEntry[], maxChars: number): { kept: HunkEntry[]; omitted: string[] } {
  const ordered = [...entries].sort((a, b) => a.priority - b.priority);
  const keptIds = new Set<string>();
  const omitted: string[] = [];
  let used = 0;
  for (const entry of ordered) {
    const cost = entry.addedLines.reduce((s, l) => s + l.length + 4, 0) + entry.removedLines.reduce((s, l) => s + l.length + 4, 0) + 40;
    if (used + cost > maxChars) {
      omitted.push(entry.id);
      continue;
    }
    used += cost;
    keptIds.add(entry.id);
  }
  return { kept: entries.filter((e) => keptIds.has(e.id)), omitted };
}

export function buildJevState(
  files: readonly DiffFile[],
  deterministic: DeterministicReport,
  pullRequest: PullRequestContext,
  maxStateChars: number,
  blobs?: BlobSource | null,
  evidence?: readonly PackageEvidence[] | null,
  actionEvidence?: readonly ActionEvidence[] | null,
): { state: { [key: string]: ContentValue }; changeKind: ChangeKind; omittedHunks: string[]; chars: number } {
  const changeKind = determineChangeKind(files);
  const runtimeRefs = collectRuntimeReferences(files);
  const verifiedDataBlobs = collectVerifiedDataBlobs(evidence, actionEvidence, verifiedActionPairsForBumps(deterministic.bumps));
  const workflowFiles = files.filter((f) => fileScope(f) === "repo" && classifyPath(f.path, "repo") === "workflow");
  const manifestFiles = files.filter((f) => classifyPath(f.path, fileScope(f)) === "manifest");
  const lockFiles = files.filter((f) => classifyPath(f.path, fileScope(f)) === "lockfile");
  const codeFiles = files.filter((f) => isIncludedInCodeState(f, deterministic.findings, runtimeRefs, blobs, verifiedDataBlobs));
  const skippedNonCodeFiles = files.length - workflowFiles.length - manifestFiles.length - lockFiles.length - codeFiles.length;

  const budgetFiles = [...workflowFiles, ...manifestFiles, ...codeFiles];
  const selected = selectWithinBudget(collectHunks(budgetFiles, deterministic.findings), maxStateChars);
  const kept = selected.kept;
  const omitted = [...selected.omitted, ...kept.filter((e) => e.clipped).map((e) => `${e.id}:clipped`)];
  const keptByPath = new Map<string, HunkEntry[]>();
  for (const entry of kept) {
    const list = keptByPath.get(entry.path) ?? [];
    list.push(entry);
    keptByPath.set(entry.path, list);
  }

  const state: { [key: string]: ContentValue } = {
    change_kind: changeKind,
    pull_request: {
      title: pullRequest.title ?? null,
      author: pullRequest.author ?? null,
      head_ref: pullRequest.headRef ?? null,
      base_ref: pullRequest.baseRef ?? null,
    },
    static_findings: deterministic.findings.slice(0, MAX_FINDINGS_IN_STATE).map((f) => ({
      rule: f.rule,
      slug: f.slug,
      severity: f.severity,
      file: f.file,
      line: f.line,
      evidence: f.evidence,
    })),
    total_static_findings: deterministic.findings.length,
    omitted_hunks: omitted.slice(0, MAX_OMITTED_IN_STATE),
    omitted_hunk_count: omitted.length,
  };

  if (changeKind === "actions" || changeKind === "mixed") {
    const workflowPaths = new Set(workflowFiles.map((f) => f.path));
    const detailByFile = new Map(deterministic.workflowDetails.map((d) => [d.file, d]));
    const actionBumps = deterministic.bumps
      .filter((b) => b.ecosystem === "github-actions")
      .map((b) => ({
        file: b.file,
        action: b.name,
        from: b.from,
        to: b.to,
        from_label: b.fromLabel ?? null,
        to_label: b.toLabel ?? null,
        kind: b.kind,
        from_is_full_sha: isPinnedRef(b.from),
        to_is_full_sha: isPinnedRef(b.to),
      }));
    const nonPin = extractWorkflowNonPinLines(workflowFiles);
    const workflowFindings = deterministic.findings.filter(
      (f) => workflowPaths.has(f.file) && ["SC003", "SC004", "SC005", "SC011", "SC021"].includes(f.rule),
    );
    const allWorkflowsVerified =
      workflowFiles.length > 0 && workflowFiles.every((f) => detailByFile.get(f.path)?.verified === true);
    const isPinOnly =
      allWorkflowsVerified &&
      workflowFiles.every((f) => detailByFile.get(f.path)?.isPinOnly === true) &&
      actionBumps.length > 0 &&
      actionBumps.every((b) => b.from_is_full_sha && b.to_is_full_sha) &&
      workflowFindings.length === 0;

    const activeTriggers = new Set<string>();
    const addedTriggers = new Set<string>();
    const removedTriggers = new Set<string>();
    const permissionChanges: string[] = [];
    const checkoutChanges: Array<{ file: string; where: string; from: string | null; to: string | null }> = [];
    const commandChanges: Array<{ file: string; where: string; from: string | null; to: string | null }> = [];
    const addedUsesRefs: Array<{ file: string; where: string; ref: string; is_pinned: boolean }> = [];
    const unverifiedTriggerLines: Array<{ file: string; line: number | null; text: string }> = [];

    for (const file of workflowFiles) {
      const detail = detailByFile.get(file.path);
      if (detail?.verified) {
        for (const t of detail.activeTriggers) activeTriggers.add(t);
        for (const t of detail.addedTriggers) addedTriggers.add(t);
        for (const t of detail.removedTriggers) removedTriggers.add(t);
        for (const p of detail.permissionChanges) permissionChanges.push(`${file.path}: ${p}`);
        for (const c of detail.checkoutChanges) checkoutChanges.push({ file: file.path, where: c.where, from: c.from, to: c.to });
        for (const c of detail.commandChanges) {
          commandChanges.push({
            file: file.path,
            where: c.where,
            from: c.from === null ? null : clipLine(c.from),
            to: c.to === null ? null : clipLine(c.to),
          });
        }
        for (const u of detail.addedUsesRefs) {
          addedUsesRefs.push({ file: file.path, where: u.where, ref: u.ref, is_pinned: u.isPinned });
        }
      } else {
        const fileAdded = nonPin.added.filter((l) => l.file === file.path);
        const fileRemoved = nonPin.removed.filter((l) => l.file === file.path);
        for (const l of fileAdded) {
          if (/\b(?:permissions|write|write-all|secrets)\b/i.test(l.text)) permissionChanges.push(`${file.path}:${l.line ?? "?"}: +${l.text.trim()}`);
          if (/\b(?:on|pull_request_target|workflow_run|pull_request|push)\b/i.test(l.text)) unverifiedTriggerLines.push(l);
          if (/\b(?:checkout|ref\s*:|head\.sha|head\.ref)\b/i.test(l.text)) {
            checkoutChanges.push({ file: file.path, where: `line ${l.line ?? "?"}`, from: null, to: l.text.trim() });
          }
          if (/\b(?:run|script|curl|wget|bash|sh|secrets)\b/i.test(l.text) || !/^\s*(?:-\s*)?(?:uses|name|with|if)\s*:/i.test(l.text)) {
            commandChanges.push({ file: file.path, where: `line ${l.line ?? "?"}`, from: null, to: clipLine(l.text.trim()) });
          }
          const usesMatch = /\buses\s*:\s*['"]?([^'"\s#,}\]]+)/.exec(l.text);
          if (usesMatch?.[1] !== undefined) {
            const ref = usesMatch[1];
            const at = ref.lastIndexOf("@");
            const ver = at > 0 ? ref.slice(at + 1) : "";
            addedUsesRefs.push({
              file: file.path,
              where: `line ${l.line ?? "?"}`,
              ref,
              is_pinned: ref.startsWith("./") || isPinnedRef(ver) || DOCKER_DIGEST.test(ref),
            });
          }
        }
        for (const l of fileRemoved) {
          if (/\b(?:permissions|read|none|read-all)\b/i.test(l.text)) permissionChanges.push(`${file.path}:${l.line ?? "?"}: -${l.text.trim()}`);
        }
      }
    }

    state.workflow_change = {
      is_pin_only: isPinOnly,
      structurally_verified: allWorkflowsVerified,
      action_bumps: actionBumps,
      added_uses_refs: addedUsesRefs,
      permission_changes: permissionChanges,
      trigger_changes: {
        active_triggers: [...activeTriggers].sort(),
        added_triggers: [...addedTriggers].sort(),
        removed_triggers: [...removedTriggers].sort(),
        unverified_trigger_lines: unverifiedTriggerLines,
      },
      checkout_changes: checkoutChanges,
      command_changes: commandChanges,
      non_pin_added_lines: nonPin.added,
      non_pin_removed_lines: nonPin.removed,
    };
  }

  if (changeKind === "npm" || changeKind === "mixed") {
    const lockPaths = new Set(lockFiles.map((f) => f.path));
    const lockFindings = deterministic.findings
      .filter((f) => lockPaths.has(f.file))
      .slice(0, MAX_FINDINGS_IN_STATE)
      .map((f) => ({ rule: f.rule, severity: f.severity, file: f.file, line: f.line, evidence: f.evidence }));
    const lockSuspiciousLines = lockFiles
      .flatMap((f) =>
        addedLines(f)
          .filter((l) => SUSPICIOUS_LOCK_LINE.test(l.text))
          .map((l) => ({ file: f.path, line: l.newLine, text: clipLine(l.text) })),
      )
      .slice(0, 20);

    const npmBumps = deterministic.bumps.filter((b) => b.ecosystem === "npm");
    const includedCodeFiles = codeFiles.filter((f) => (keptByPath.get(f.path)?.length ?? 0) > 0 || f.binary);
    state.package_change = {
      bumps: npmBumps.slice(0, MAX_BUMPS_IN_STATE).map((b) => ({
        name: b.name,
        from: b.from,
        to: b.to,
        kind: b.kind,
        source: b.source,
        file: b.file,
      })),
      total_bumps: npmBumps.length,
      added_packages: deterministic.addedPackages.slice(0, MAX_BUMPS_IN_STATE).map((p) => ({
        name: p.name,
        version: p.version,
        file: p.file,
      })),
      total_added_packages: deterministic.addedPackages.length,
      manifest_changes: manifestFiles.map((f) => ({
        file: f.path,
        scope: fileScope(f),
        status: f.status,
        added_lines: (keptByPath.get(f.path) ?? []).flatMap((h) => h.addedLines),
        removed_lines: (keptByPath.get(f.path) ?? []).flatMap((h) => h.removedLines),
      })),
      lockfile_changes: {
        files: lockFiles.map((f) => f.path),
        anomalies: lockFindings,
        suspicious_added_lines: lockSuspiciousLines,
      },
      added_code: includedCodeFiles.map((f) => ({
        file: f.path,
        kind: classifyPath(f.path, fileScope(f)),
        scope: fileScope(f),
        status: f.status,
        binary: f.binary,
        hunks: (keptByPath.get(f.path) ?? []).map((h) => ({
          id: h.id,
          added_lines: [...h.addedLines],
          removed_lines: [...h.removedLines],
        })),
      })),
      omitted_code_files: codeFiles.length - includedCodeFiles.length,
      skipped_non_code_files: skippedNonCodeFiles,
    };
  }

  return { state, changeKind, omittedHunks: omitted, chars: JSON.stringify(state).length };
}

function isProbability(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Validate the consumed answers as untrusted input. Every asked behavioral key must return a
 * finite `noul` probability in `[0, 1]`. Any missing field, wrong discriminant, or out-of-range
 * number is a failure, and the caller routes every failure through `decideOnFailure("fail-closed")`.
 */
export function validateGateAnswers(
  result: unknown,
  changeKind: ChangeKind = "mixed",
): { ok: true; answers: JevAnswers } | { ok: false; error: string } {
  const raw = isRecord(result) ? result.answers : undefined;
  if (!isRecord(raw)) {
    return { ok: false, error: "response has no answers object" };
  }
  const keys = questionKeysFor(changeKind);
  const behaviors: Partial<Record<BehaviorKey, number>> = {};
  for (const key of keys) {
    const answer = raw[key];
    if (!isRecord(answer) || answer.type !== "noul" || !isProbability(answer.noul)) {
      return { ok: false, error: `answer ${key} is not a noul probability in [0, 1]` };
    }
    behaviors[key] = answer.noul;
  }
  return {
    ok: true,
    answers: { changeKind, behaviors },
  };
}

/** Highest atomic behavioral `noul` probability returned by Jev. */
export function routingProbability(answers: JevAnswers): number {
  const values = Object.values(answers.behaviors).filter((v): v is number => typeof v === "number");
  if (values.length === 0) return 0;
  return Math.min(1, Math.max(0, ...values));
}

function topSignal(answers: JevAnswers): { key: BehaviorKey; probability: number } | null {
  let best: { key: BehaviorKey; probability: number } | null = null;
  for (const [k, v] of Object.entries(answers.behaviors)) {
    if (typeof v !== "number") continue;
    if (best === null || v > best.probability) best = { key: k as BehaviorKey, probability: v };
  }
  return best;
}

function bandToTier(band: BandDecision["band"]): RiskTier {
  if (band === "clear") return "auto-merge-safe";
  if (band === "flag") return "block-and-escalate";
  return "human-review";
}

function maxTier(a: RiskTier, b: RiskTier): RiskTier {
  return TIER_RANK[a] >= TIER_RANK[b] ? a : b;
}

function buildXrayQuestion(kind: ChangeKind): NoulQuestion {
  if (kind === "actions") {
    return noul(
      "Does this GitHub Actions workflow diff broaden permissions, unpin a commit SHA, add a privileged trigger, or edit workflow commands beyond swapping 40-character commit SHAs?",
      {
        true: "Adds write permissions, unpinned action tags/branches, pull_request_target/workflow_run, or non-pin workflow logic changes.",
        false: "Only updates 40-character commit SHAs and version comments on existing uses: lines.",
      },
    );
  }
  return noul(
    "Does this dependency diff add risky new behavior: outbound network egress, credential/secret reads, install-time script execution, obfuscated code, process spawning, or an untrusted tarball source?",
    {
      true: "Adds new network requests, credential reads, install scripts, obfuscated code, process spawning, or an insecure tarball source.",
      false: "Routine version update or bug fix with none of those risky behaviors.",
    },
  );
}

async function runXray(
  runner: JevRunner,
  entries: readonly HunkEntry[],
  changeKind: ChangeKind,
  config: GateConfig,
): Promise<XraySection> {
  if (entries.length === 0) {
    return { status: "skipped", reason: "diff has no hunks" };
  }
  const nonLock = entries.filter((e) => e.kind !== "lockfile");
  const pool = nonLock.length > 0 ? nonLock : entries;
  const ordered = [...pool].sort((a, b) => a.priority - b.priority);

  const selected: HunkEntry[] = [];
  const omitted: string[] = [];
  let usedChars = 0;
  for (const entry of ordered) {
    const chunkText = `File ${entry.path}\n${entry.text}`;
    if (selected.length >= config.maxXrayChunks || (selected.length > 0 && usedChars + chunkText.length > config.maxXrayStateChars)) {
      omitted.push(entry.id);
      continue;
    }
    selected.push(entry);
    usedChars += chunkText.length;
  }
  if (nonLock.length > 0) {
    for (const entry of entries) {
      if (entry.kind === "lockfile") omitted.push(entry.id);
    }
  }

  const chunks: NamedChunk[] = selected.map((entry) => ({
    id: entry.id,
    text: `File ${entry.path}\n${entry.text.slice(0, config.maxXrayStateChars)}`,
  }));
  const xrayChars = chunks.reduce((sum, c) => sum + c.text.length, 0);
  try {
    const result = await runChunkAblation({
      runner,
      chunks,
      question: buildXrayQuestion(changeKind),
      ...(config.model !== undefined ? { model: config.model } : {}),
      runnerOptions: {
        timeoutMs: config.timeoutMs,
        enableLongContext: xrayChars >= config.longContextThresholdChars,
      },
    });
    return {
      status: "ok",
      baselineProbability: result.baselineProbability,
      totalCostUsd: result.totalCostUsd,
      attributions: result.attributions,
      omittedHunks: omitted,
    };
  } catch (err) {
    return { status: "error", error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runGate(params: RunGateParams): Promise<GateReport> {
  const config: GateConfig = { ...DEFAULT_GATE_CONFIG, ...params.config };
  const pullRequest = params.pullRequest ?? {};
  const prFiles = params.diffs.flatMap((d) => parseUnifiedDiff(d, "pr"));
  const actionEvidence: ActionEvidence[] = [...(params.actionEvidence ?? [])];
  const actionDiffs: string[] = [...(params.actionDiffs ?? [])];

  if (params.actionFetcher !== null && params.actionFetcher !== undefined) {
    const initial = analyzeDiff(prFiles, {
      ...(config.policy !== undefined ? { policy: config.policy } : {}),
      blobs: params.blobs ?? null,
      requireStructure: params.requireStructure ?? true,
      verifyFile: params.verifyFile ?? null,
      evidence: params.evidence ?? null,
      actionEvidence,
    });
    const seen = new Set(actionEvidence.map((e) => `${e.repo}@${e.from}..${e.to}`));
    const pendingByKey = new Map<string, { name: string; from: string; to: string; toLabel?: string }>();
    for (const bump of initial.bumps) {
      if (bump.ecosystem !== "github-actions") continue;
      if (!FULL_SHA.test(bump.from) || !FULL_SHA.test(bump.to)) continue;
      const repo = parseActionRepo(bump.name);
      if (repo === null) continue;
      const key = `${repo}@${bump.from}..${bump.to}`;
      if (seen.has(key) || pendingByKey.has(key)) continue;
      pendingByKey.set(key, {
        name: bump.name,
        from: bump.from,
        to: bump.to,
        ...(bump.toLabel !== undefined ? { toLabel: bump.toLabel } : {}),
      });
    }
    const pending = [...pendingByKey.values()];
    const outcomes = await Promise.all(pending.map((b) => verifyActionBump(b, params.actionFetcher!)));
    for (const outcome of outcomes) {
      if (outcome.ok) {
        actionEvidence.push({ ...outcome.evidence, fetchedInRun: true });
        if (outcome.diff !== "") actionDiffs.push(outcome.diff);
      }
    }
  }

  const files = [
    ...prFiles,
    ...(params.packageDiffs ?? []).flatMap((d) => parseUnifiedDiff(d, "package")),
    ...actionDiffs.flatMap((d) => parseUnifiedDiff(d, "package")),
  ];
  const deterministic = analyzeDiff(files, {
    ...(config.policy !== undefined ? { policy: config.policy } : {}),
    blobs: params.blobs ?? null,
    requireStructure: params.requireStructure ?? true,
    verifyFile: params.verifyFile ?? null,
    evidence: params.evidence ?? null,
    actionEvidence,
  });
  const reasons: string[] = [];
  let decision: RiskTier = "auto-merge-safe";

  for (const f of deterministic.findings) {
    const reason = `deterministic:${f.severity}:${f.rule}`;
    if (!reasons.includes(reason)) reasons.push(reason);
  }
  if (deterministic.hardDeny) decision = "block-and-escalate";
  else if (deterministic.reviewFloor) decision = "human-review";

  if (files.length === 0) {
    reasons.push("input:empty-diff");
    decision = maxTier(decision, "human-review");
  }
  for (const gap of params.inputGaps ?? []) {
    reasons.push(`input:incomplete:${gap.replace(/[^A-Za-z0-9._@/:-]/g, "_").slice(0, 80)}`);
    decision = maxTier(decision, "human-review");
  }

  const thresholds = { low: config.low, high: config.high };
  const built = buildJevState(
    files,
    deterministic,
    pullRequest,
    config.maxStateChars,
    params.blobs ?? null,
    params.evidence ?? null,
    actionEvidence,
  );
  const questions = buildGateQuestions(built.changeKind);
  const requestChars = built.chars + JSON.stringify(questions).length;
  const longContext = requestChars >= config.longContextThresholdChars;
  const baseJev = {
    changeKind: built.changeKind,
    thresholds,
    stateChars: built.chars,
    longContext,
    omittedHunks: built.omittedHunks,
  };

  let jev: JevSection;
  if (deterministic.hardDeny && !config.jevOnHardDeny) {
    reasons.push("jev:skipped-hard-deny");
    jev = {
      ...baseJev,
      status: "skipped-hard-deny",
      model: null,
      latencyMs: null,
      inputTokens: null,
      outputTokens: null,
      estimatedCostUsd: null,
      requestId: null,
      error: null,
      answers: null,
      routingProbability: null,
      band: null,
    };
  } else {
    const outcome =
      params.runner === null
        ? ({ ok: false, error: "no Jev runner configured (TYPESAFE_API_KEY unset)", status: undefined, latencyMs: 0 } as const)
        : await params.runner.evaluate(
            {
              state: built.state,
              questions,
              ...(config.model !== undefined ? { model: config.model } : {}),
            },
            { timeoutMs: config.timeoutMs, enableLongContext: longContext },
          );

    const validated = outcome.ok ? validateGateAnswers(outcome.result, built.changeKind) : null;
    if (!outcome.ok || validated === null || !validated.ok) {
      const error = !outcome.ok ? outcome.error : validated !== null && !validated.ok ? validated.error : "unknown";
      const band = decideOnFailure(error, "fail-closed");
      reasons.push("jev:failed-closed");
      decision = maxTier(decision, bandToTier(band.band));
      jev = {
        ...baseJev,
        status: "failed-closed",
        model: outcome.ok ? outcome.meta.model : null,
        latencyMs: outcome.ok ? outcome.meta.latencyMs : outcome.latencyMs,
        inputTokens: outcome.ok ? outcome.meta.inputTokens : null,
        outputTokens: outcome.ok ? outcome.meta.outputTokens : null,
        estimatedCostUsd: outcome.ok ? outcome.meta.estimatedCostUsd : null,
        requestId: outcome.ok ? (outcome.meta.requestId ?? null) : null,
        error,
        answers: null,
        routingProbability: null,
        band,
      };
    } else {
      const answers = validated.answers;
      const probability = routingProbability(answers);
      const band = decideBand(probability, { low: config.low, high: config.high });
      reasons.push(`jev:band:${band.band}`);
      if (band.band !== "clear") {
        const top = topSignal(answers);
        if (top !== null) reasons.push(`jev:signal:${top.key}`);
      }
      decision = maxTier(decision, bandToTier(band.band));
      jev = {
        ...baseJev,
        status: "ok",
        model: outcome.meta.model,
        latencyMs: outcome.meta.latencyMs,
        inputTokens: outcome.meta.inputTokens,
        outputTokens: outcome.meta.outputTokens,
        estimatedCostUsd: outcome.meta.estimatedCostUsd,
        requestId: outcome.meta.requestId ?? null,
        error: null,
        answers,
        routingProbability: probability,
        band,
      };
    }
    if (built.omittedHunks.length > 0) {
      reasons.push("jev:state-truncated");
      decision = maxTier(decision, "human-review");
    }
  }

  let xray: XraySection | null = null;
  if (params.xray === "on-risk") {
    if (decision === "auto-merge-safe") {
      xray = { status: "skipped", reason: "decision is auto-merge-safe" };
    } else if (deterministic.hardDeny) {
      xray = { status: "skipped", reason: "deterministic hard deny already pinpoints offending lines" };
    } else if (jev.status !== "ok" || jev.band === null || jev.band.band === "clear") {
      xray = { status: "skipped", reason: "no Jev behavioral risk to attribute" };
    } else if (params.runner === null) {
      xray = { status: "skipped", reason: "no Jev runner configured" };
    } else {
      xray = await runXray(params.runner, collectHunks(files, deterministic.findings), built.changeKind, config);
    }
  } else if (params.xray) {
    xray =
      params.runner === null
        ? { status: "skipped", reason: "no Jev runner configured" }
        : await runXray(params.runner, collectHunks(files, deterministic.findings), built.changeKind, config);
  }

  const clearedBy = decision === "human-review" ? (params.approval ?? null) : null;
  if (clearedBy !== null) reasons.push(`maintainer:approved:${clearedBy.login}`);

  return {
    schemaVersion: 1,
    tool: "@goodhunch/supply-chain",
    mode: params.mode,
    decision,
    exitCode: clearedBy !== null ? 0 : EXIT_CODES[decision],
    reasons,
    clearedBy,
    pullRequest,
    deterministic,
    jev,
    xray,
  };
}
