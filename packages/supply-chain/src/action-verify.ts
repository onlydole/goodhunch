import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isValidSourceMap } from "./data-blobs.ts";
import { addedLines, parseUnifiedDiff, removedLines, unquoteGitPath, type DiffFile } from "./diff.ts";
import { compareWorkflowsDetailed, gitBlobHash, StructureError, workflowModel, type WorkflowModel } from "./structure.ts";

const execFileAsync = promisify(execFile);

const FULL_SHA = /^[0-9a-f]{40}$/;
const SAFE_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const SAFE_REF_NAME = /^[A-Za-z0-9._/-]+$/;
const MAX_RELEASE_TAGS_TO_CHECK = 15;
const MAX_COMPARE_FILES = 300;
const MAX_DIFF_BYTES = 16 * 1024 * 1024;
const MAX_SOURCE_MAPS = 20;
const MAX_TAG_PEEL_DEPTH = 5;

export type ExactGitRef = `refs/heads/${string}` | `refs/tags/${string}`;

export interface ActionEvidence {
  /** `owner/repo` (first two path segments of the GitHub Action reference). */
  readonly repo: string;
  readonly from: string;
  readonly to: string;
  /** How `to` was proven reachable in `repo`, e.g. `default-branch:main` or `release-tag:v4.2.2`. */
  readonly reachableFrom: string;
  /** True only when a non-truncated compare diff for `from...to` was collected and included. */
  readonly diffIncluded: boolean;
  /** Validated source maps keyed by prefixed diff path and bound to their full Git blob SHA. */
  readonly verifiedDataBlobs?: Readonly<Record<string, string>>;
  /**
   * Set only by the gate when it fetched and reconciled the compare diff in this run. Records read
   * from `--action-evidence` never carry it, so they also need the compare diff in this run's input.
   */
  readonly fetchedInRun?: true;
  /**
   * Set only by the gate. One entry per Action metadata file (`action.yml` or `action.yaml`) the
   * compare diff adds, changes, or renames into place, with the structural findings for that file.
   */
  readonly metadataChecks?: readonly ActionMetadataCheck[];
}

export interface ActionMetadataFinding {
  readonly rule: "SC003" | "SC020";
  readonly severity: "deny" | "review";
  readonly evidence: string;
}

/** Structural results for one Action metadata file, keyed by its prefixed `actions/<owner>/<repo>/` path. */
export interface ActionMetadataCheck {
  readonly path: string;
  readonly findings: readonly ActionMetadataFinding[];
}

/** True for a path GitHub reads as Action metadata, at the repo root or in a subdirectory action. */
export function isActionMetadataPath(path: string): boolean {
  return /(?:^|\/)action\.ya?ml$/i.test(path);
}

export interface ActionCompareFile {
  readonly filename: string;
  readonly previousFilename?: string;
  readonly sha?: string;
  readonly status: string;
  readonly additions: number;
  readonly deletions: number;
  readonly changes: number;
}

export interface ActionCompareResult {
  readonly status: string;
  readonly totalCommits: number;
  readonly fileCount: number;
  readonly truncated: boolean;
  readonly files: readonly ActionCompareFile[];
}

export interface ActionFetcher {
  getCommitSha(repo: string, sha: string): Promise<string | null>;
  getDefaultBranch(repo: string): Promise<string | null>;
  getReleaseTags(repo: string, hintedTag?: string | null): Promise<readonly string[]>;
  /** Resolve an exact `refs/heads/<name>` or `refs/tags/<name>` ref (peeling annotated tags) to a 40-char commit SHA. */
  resolveRefCommitSha(repo: string, ref: ExactGitRef): Promise<string | null>;
  compareMeta(repo: string, base: string, head: string): Promise<ActionCompareResult | null>;
  compareDiff(repo: string, base: string, head: string): Promise<string | null>;
  getBlob?(repo: string, sha: string): Promise<Uint8Array | null>;
}

export type ActionVerifyOutcome =
  | { readonly ok: true; readonly evidence: ActionEvidence; readonly diff: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Parse `owner/repo` from a GitHub Action reference name (including subpath actions such as
 * `github/codeql-action/init`). Returns null for local (`./`) or Docker (`docker://`) actions.
 */
export function parseActionRepo(name: string): string | null {
  const trimmed = name.trim();
  if (trimmed.startsWith("./") || trimmed.startsWith("docker://")) return null;
  const parts = trimmed.split("/");
  if (parts.length < 2) return null;
  const owner = parts[0] ?? "";
  const repo = parts[1] ?? "";
  if (!SAFE_SEGMENT.test(owner) || !SAFE_SEGMENT.test(repo)) return null;
  if (owner === "." || owner === ".." || repo === "." || repo === "..") return null;
  return `${owner}/${repo}`;
}

function prefixDiffPathToken(token: string, side: "a" | "b", prefix: string): { prefixed: string; rawPath: string } | null {
  if (token.startsWith(`"${side}/`) && token.endsWith('"') && token.length >= 4) {
    const inner = token.slice(3, -1);
    return { prefixed: `"${side}/${prefix}${inner}"`, rawPath: unquoteGitPath(`"${inner}"`) };
  }
  if (token.startsWith(`${side}/`)) {
    const inner = token.slice(2);
    return { prefixed: `${side}/${prefix}${inner}`, rawPath: inner };
  }
  return null;
}

function prefixBareOrQuoted(rest: string, prefix: string): string {
  if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
    return `"${prefix}${rest.slice(1, -1)}"`;
  }
  return `${prefix}${rest}`;
}

export function prefixActionDiff(repo: string, rawDiff: string, verifiedDataBlobs: Readonly<Record<string, string>> = {}): string {
  const prefix = `actions/${repo}/`;
  const lines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let verifiedSha: string | undefined;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      verifiedSha = undefined;
      const body = line.slice("diff --git ".length);
      const m = /^("a\/(?:[^"\\]|\\.)*"|a\/\S+) ("b\/(?:[^"\\]|\\.)*"|b\/\S+)$/.exec(body) ?? /^a\/(.+) b\/(.+)$/.exec(body);
      if (m?.[1] !== undefined && m[2] !== undefined) {
        const left = prefixDiffPathToken(m[1], "a", prefix) ?? { prefixed: `a/${prefix}${m[1]}`, rawPath: m[1] };
        const right = prefixDiffPathToken(m[2], "b", prefix) ?? { prefixed: `b/${prefix}${m[2]}`, rawPath: m[2] };
        verifiedSha = verifiedDataBlobs[`${prefix}${right.rawPath}`];
        out.push(`diff --git ${left.prefixed} ${right.prefixed}`);
        continue;
      }
    } else if (verifiedSha !== undefined && line.startsWith("index ")) {
      const index = /^(index [0-9a-f]+\.\.)([0-9a-f]{7,40})( [0-7]+)?$/.exec(line);
      if (index?.[2] !== undefined && FULL_SHA.test(verifiedSha) && verifiedSha.startsWith(index[2])) {
        out.push(`${index[1]}${verifiedSha}${index[3] ?? ""}`);
        continue;
      }
    } else if (line.startsWith("--- a/") || line.startsWith('--- "a/')) {
      const p = prefixDiffPathToken(line.slice(4), "a", prefix);
      if (p !== null) {
        out.push(`--- ${p.prefixed}`);
        continue;
      }
    } else if (line.startsWith("+++ b/") || line.startsWith('+++ "b/')) {
      const p = prefixDiffPathToken(line.slice(4), "b", prefix);
      if (p !== null) {
        out.push(`+++ ${p.prefixed}`);
        continue;
      }
    } else if (line.startsWith("rename from ")) {
      out.push(`rename from ${prefixBareOrQuoted(line.slice(12), prefix)}`);
      continue;
    } else if (line.startsWith("rename to ")) {
      out.push(`rename to ${prefixBareOrQuoted(line.slice(10), prefix)}`);
      continue;
    } else if (line.startsWith("copy from ")) {
      out.push(`copy from ${prefixBareOrQuoted(line.slice(10), prefix)}`);
      continue;
    } else if (line.startsWith("copy to ")) {
      out.push(`copy to ${prefixBareOrQuoted(line.slice(8), prefix)}`);
      continue;
    } else if (line.startsWith("Binary files ")) {
      const m = /^Binary files ("a\/(?:[^"\\]|\\.)*"|a\/.+|\/dev\/null) and ("b\/(?:[^"\\]|\\.)*"|b\/.+|\/dev\/null) differ$/.exec(line);
      if (m?.[1] !== undefined && m[2] !== undefined) {
        const left = m[1] === "/dev/null" ? m[1] : (prefixDiffPathToken(m[1], "a", prefix)?.prefixed ?? m[1]);
        const right = m[2] === "/dev/null" ? m[2] : (prefixDiffPathToken(m[2], "b", prefix)?.prefixed ?? m[2]);
        out.push(`Binary files ${left} and ${right} differ`);
        continue;
      }
    }
    out.push(line);
  }
  return out.join("\n");
}

function isSafeRefName(name: string): boolean {
  return name !== "" && !name.startsWith("/") && !name.endsWith("/") && !name.includes("..") && SAFE_REF_NAME.test(name);
}

function extractHintedTag(label: string | undefined): string | null {
  if (label === undefined) return null;
  const first = label.trim().split(/\s+/, 1)[0] ?? "";
  if (first === "" || first.startsWith("-")) return null;
  return isSafeRefName(first) ? first : null;
}

function reconcileCompareDiff(repo: string, compare: ActionCompareResult, rawDiff: string, parsed: readonly DiffFile[]): string | null {
  if (!Array.isArray(compare.files) || compare.files.length !== compare.fileCount) {
    return `${repo} compare metadata file list does not match fileCount (${compare.fileCount})`;
  }
  if (compare.fileCount === 0) {
    return rawDiff.trim() === "" ? null : `${repo} compare metadata reported 0 files, but raw diff is non-empty`;
  }
  if (rawDiff.trim() === "") {
    return `empty compare diff for ${repo} despite ${compare.fileCount} changed files`;
  }

  if (parsed.length !== compare.files.length) {
    return `${repo} compare diff has ${parsed.length} file records, expected ${compare.files.length}`;
  }

  const byPath = new Map<string, (typeof parsed)[number]>();
  for (const file of parsed) {
    if (file.incomplete) {
      return `${repo} compare diff has truncated or malformed hunk in ${file.path}`;
    }
    if (byPath.has(file.path)) {
      return `${repo} compare diff has duplicate file record for ${file.path}`;
    }
    byPath.set(file.path, file);
  }

  const seenMeta = new Set<string>();
  for (const meta of compare.files) {
    if (seenMeta.has(meta.filename)) {
      return `${repo} compare metadata has duplicate entry for ${meta.filename}`;
    }
    seenMeta.add(meta.filename);
    if (
      !Number.isInteger(meta.additions) ||
      !Number.isInteger(meta.deletions) ||
      !Number.isInteger(meta.changes) ||
      meta.additions < 0 ||
      meta.deletions < 0 ||
      meta.additions + meta.deletions !== meta.changes
    ) {
      return `${repo} compare metadata has invalid change counts for ${meta.filename}`;
    }
    const diffFile = byPath.get(meta.filename);
    if (diffFile === undefined) {
      return `${repo} compare diff is missing file ${meta.filename}`;
    }
    if (meta.previousFilename !== undefined && diffFile.oldPath !== meta.previousFilename) {
      return `${repo} compare diff rename mismatch for ${meta.filename}`;
    }
    if (meta.status === "added" && diffFile.status !== "added") {
      return `${repo} compare diff status mismatch for added file ${meta.filename}`;
    }
    if (meta.status === "removed" && diffFile.status !== "deleted") {
      return `${repo} compare diff status mismatch for removed file ${meta.filename}`;
    }
    if (meta.status === "renamed" && diffFile.status !== "renamed") {
      return `${repo} compare diff status mismatch for renamed file ${meta.filename}`;
    }
    if (meta.sha !== undefined && diffFile.status !== "deleted" && diffFile.newBlob !== null && !meta.sha.startsWith(diffFile.newBlob)) {
      return `${repo} compare diff blob mismatch for ${meta.filename}`;
    }
    const parsedAdds = addedLines(diffFile).length;
    const parsedDels = removedLines(diffFile).length;
    if (parsedAdds !== meta.additions || parsedDels !== meta.deletions) {
      return `${repo} compare diff line counts for ${meta.filename} (+${parsedAdds}/-${parsedDels}) do not match metadata (+${meta.additions}/-${meta.deletions})`;
    }
  }
  return null;
}

async function verifySourceMapBlobs(
  repo: string,
  files: readonly DiffFile[],
  metadata: readonly ActionCompareFile[],
  fetcher: ActionFetcher,
): Promise<Record<string, string>> {
  const verified: Record<string, string> = {};
  if (fetcher.getBlob === undefined) return verified;
  const byPath = new Map(metadata.map((file) => [file.filename, file.sha]));
  let attempts = 0;
  for (const file of files) {
    if (file.status === "deleted" || file.binary || !/\.map$/i.test(file.path)) continue;
    const sha = byPath.get(file.path);
    if (sha === undefined || !FULL_SHA.test(sha) || file.newBlob === null || file.newBlob.length < 7 || !sha.startsWith(file.newBlob)) continue;
    if (attempts >= MAX_SOURCE_MAPS) break;
    attempts += 1;
    try {
      const bytes = await fetcher.getBlob(repo, sha);
      if (bytes === null || bytes.length > MAX_DIFF_BYTES || bytes.includes(0) || gitBlobHash(bytes) !== sha) continue;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (isValidSourceMap(text)) verified[`actions/${repo}/${file.path}`] = sha;
    } catch {
    }
  }
  return verified;
}

function reverseApply(after: string, file: DiffFile): string[] | null {
  const hadFinalNewline = after.endsWith("\n");
  const lines = after.split("\n");
  if (hadFinalNewline) lines.pop();
  const out: string[] = [];
  let pos = 0;
  for (const hunk of file.hunks) {
    const start = hunk.newLines === 0 ? hunk.newStart : hunk.newStart - 1;
    if (start < pos || start > lines.length) return null;
    while (pos < start) out.push(lines[pos++]!);
    for (const line of hunk.lines) {
      if (line.kind === "del") {
        out.push(line.text);
        continue;
      }
      if (lines[pos] !== line.text) return null;
      if (line.kind === "ctx") out.push(line.text);
      pos += 1;
    }
  }
  while (pos < lines.length) out.push(lines[pos++]!);
  const joined = out.join("\n");
  return out.length === 0 ? [""] : [`${joined}\n`, joined];
}

function decodeUtf8(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

async function checkActionMetadata(
  repo: string,
  files: readonly DiffFile[],
  metadata: readonly ActionCompareFile[],
  fetcher: ActionFetcher,
): Promise<ActionMetadataCheck[]> {
  const checks: ActionMetadataCheck[] = [];
  const byPath = new Map(metadata.map((file) => [file.filename, file.sha]));
  for (const file of files) {
    if (file.status === "deleted" || !isActionMetadataPath(file.path)) continue;
    const path = `actions/${repo}/${file.path}`;
    const unavailable = (why: string): void => {
      checks.push({ path, findings: [{ rule: "SC020", severity: "review", evidence: `action metadata ${path} has no structural check: ${why}` }] });
    };
    const modelPath = file.path.replace(/action\.(ya?ml)$/i, (_m, ext: string) => `action.${ext.toLowerCase()}`);
    const sha = byPath.get(file.path);
    if (file.binary) {
      unavailable("the diff shows it as binary");
      continue;
    }
    if (fetcher.getBlob === undefined || sha === undefined || !FULL_SHA.test(sha)) {
      unavailable("the complete new blob isn't available");
      continue;
    }
    let after: string | null = null;
    try {
      const bytes = await fetcher.getBlob(repo, sha);
      if (bytes !== null && bytes.length <= MAX_DIFF_BYTES && gitBlobHash(bytes) === sha) after = decodeUtf8(bytes);
    } catch {
      after = null;
    }
    if (after === null) {
      unavailable(`blob ${sha} couldn't be fetched and verified`);
      continue;
    }
    let before: string | null = null;
    if (file.status === "modified") {
      const oldBlob = file.oldBlob;
      const candidates = reverseApply(after, file);
      before = candidates?.find((text) => oldBlob !== null && oldBlob.length >= 7 && gitBlobHash(new TextEncoder().encode(text)).startsWith(oldBlob)) ?? null;
      if (before === null) {
        unavailable("the old side couldn't be rebuilt and bound to its blob id");
        continue;
      }
    }
    let afterModel: WorkflowModel;
    let beforeModel: WorkflowModel | null = null;
    try {
      afterModel = workflowModel(after, modelPath);
      if (before !== null) beforeModel = workflowModel(before, modelPath);
    } catch (err) {
      unavailable(err instanceof StructureError ? `strict YAML parse failed (${err.message})` : "strict YAML parse failed");
      continue;
    }
    const findings: ActionMetadataFinding[] = compareWorkflowsDetailed(beforeModel, afterModel, true)
      .findings.filter((f) => f.rule === "SC003")
      .map((f) => ({ rule: "SC003", severity: "deny", evidence: `${path} ${f.evidence}` }));
    checks.push({ path, findings });
  }
  return checks;
}

/**
 * Verify provenance and fetch the source diff for one pinned GitHub Action bump:
 * 1. Both `from` and `to` resolve to exact commits in the same `owner/repo`.
 * 2. `to` is reachable from `repo`'s exact `refs/heads/<defaultBranch>` or a peeled non-draft
 *    `refs/tags/<tag>` commit SHA, comparing full 40-character SHAs only.
 * 3. Comparing `from...to` succeeds with `ahead` or `identical` status, is not truncated,
 *    and its unified diff reconciles every file path and change count against the metadata.
 * 4. Every Action metadata file the diff touches gets a structural `runs.steps[].uses` check.
 */
export async function verifyActionBump(
  bump: {
    readonly name: string;
    readonly from: string;
    readonly to: string;
    readonly toLabel?: string;
  },
  fetcher: ActionFetcher,
): Promise<ActionVerifyOutcome> {
  const repo = parseActionRepo(bump.name);
  if (repo === null) {
    return { ok: false, reason: `${bump.name} is not a GitHub owner/repo action` };
  }
  if (!FULL_SHA.test(bump.from) || !FULL_SHA.test(bump.to)) {
    return { ok: false, reason: `${repo} bump is not pinned to full 40-character SHAs` };
  }

  let fromSha: string | null;
  let toSha: string | null;
  try {
    [fromSha, toSha] = await Promise.all([fetcher.getCommitSha(repo, bump.from), fetcher.getCommitSha(repo, bump.to)]);
  } catch (err) {
    return { ok: false, reason: `commit lookup failed for ${repo}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (fromSha !== bump.from) {
    return { ok: false, reason: `old commit ${bump.from} not found in ${repo}` };
  }
  if (toSha !== bump.to) {
    return { ok: false, reason: `new commit ${bump.to} not found in ${repo}` };
  }

  let reachableFrom: string | null = null;
  try {
    const defaultBranch = await fetcher.getDefaultBranch(repo);
    if (defaultBranch !== null && isSafeRefName(defaultBranch)) {
      const branchSha = await fetcher.resolveRefCommitSha(repo, `refs/heads/${defaultBranch}`);
      if (branchSha !== null && FULL_SHA.test(branchSha)) {
        if (branchSha === bump.to) {
          reachableFrom = `default-branch:${defaultBranch}`;
        } else {
          const cmp = await fetcher.compareMeta(repo, bump.to, branchSha);
          if (cmp !== null && (cmp.status === "identical" || cmp.status === "ahead")) {
            reachableFrom = `default-branch:${defaultBranch}`;
          }
        }
      }
    }
    if (reachableFrom === null) {
      const hinted = extractHintedTag(bump.toLabel);
      const tags = await fetcher.getReleaseTags(repo, hinted);
      const seen = new Set<string>();
      for (const tag of tags) {
        if (seen.has(tag) || !isSafeRefName(tag)) continue;
        seen.add(tag);
        if (seen.size > MAX_RELEASE_TAGS_TO_CHECK) break;
        const tagSha = await fetcher.resolveRefCommitSha(repo, `refs/tags/${tag}`);
        if (tagSha === null || !FULL_SHA.test(tagSha)) continue;
        if (tagSha === bump.to) {
          reachableFrom = `release-tag:${tag}`;
          break;
        }
        const cmp = await fetcher.compareMeta(repo, bump.to, tagSha);
        if (cmp !== null && (cmp.status === "identical" || cmp.status === "ahead")) {
          reachableFrom = `release-tag:${tag}`;
          break;
        }
      }
    }
  } catch (err) {
    return { ok: false, reason: `reachability check failed for ${repo}@${bump.to}: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (reachableFrom === null) {
    return { ok: false, reason: `commit ${bump.to} in ${repo} is not reachable from the default branch or a release tag` };
  }

  let compare: ActionCompareResult | null;
  let rawDiff: string | null;
  try {
    compare = await fetcher.compareMeta(repo, bump.from, bump.to);
    if (compare === null) {
      return { ok: false, reason: `could not compare ${repo} ${bump.from}...${bump.to}` };
    }
    if (compare.status !== "ahead" && compare.status !== "identical") {
      return { ok: false, reason: `${repo} compare ${bump.from}...${bump.to} status is ${compare.status}` };
    }
    if (compare.truncated || compare.fileCount >= MAX_COMPARE_FILES) {
      return { ok: false, reason: `${repo} compare ${bump.from}...${bump.to} diff is truncated` };
    }
    rawDiff = await fetcher.compareDiff(repo, bump.from, bump.to);
  } catch (err) {
    return { ok: false, reason: `compare diff failed for ${repo}: ${err instanceof Error ? err.message : String(err)}` };
  }

  if (rawDiff === null) {
    return { ok: false, reason: `could not fetch compare diff for ${repo} ${bump.from}...${bump.to}` };
  }
  const parsed = parseUnifiedDiff(rawDiff, "package");
  const mismatch = reconcileCompareDiff(repo, compare, rawDiff, parsed);
  if (mismatch !== null) {
    return { ok: false, reason: mismatch };
  }
  const verifiedDataBlobs = await verifySourceMapBlobs(repo, parsed, compare.files, fetcher);
  const metadataChecks = await checkActionMetadata(repo, parsed, compare.files, fetcher);

  return {
    ok: true,
    evidence: {
      repo,
      from: bump.from,
      to: bump.to,
      reachableFrom,
      diffIncluded: true,
      fetchedInRun: true,
      ...(Object.keys(verifiedDataBlobs).length > 0 ? { verifiedDataBlobs } : {}),
      metadataChecks,
    },
    diff: rawDiff.trim() === "" ? "" : prefixActionDiff(repo, rawDiff, verifiedDataBlobs),
  };
}

export interface GhActionFetcherOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  /** Optional override for executing `gh api`, used by offline tests. */
  readonly execGh?: (
    args: readonly string[],
    opts: { readonly env: NodeJS.ProcessEnv; readonly timeout: number; readonly maxBuffer: number },
  ) => Promise<{ readonly stdout: string }>;
  /** Optional override for the anonymous public `https://api.github.com` fallback, or `null` to disable. */
  readonly publicFetch?: typeof fetch | null;
}

function isAuthDenialError(err: unknown): boolean {
  const rec = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : null;
  const text = `${typeof rec?.stderr === "string" ? rec.stderr : ""}\n${err instanceof Error ? err.message : String(err)}`;
  return /HTTP 40[13]\b/i.test(text) && !/rate limit/i.test(text);
}

function encodeRefPath(refPath: string): string {
  return refPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * Read-only GitHub API fetcher using `gh api`. Works with `GH_TOKEN: ${{ github.token }}` under
 * standard `contents: read` workflow permissions for public GitHub Action repositories, and falls
 * back to an anonymous public HTTPS request to `api.github.com` only when a github.com token is
 * denied with HTTP 401/403 (cross-repo token restriction). Any error fails closed by returning null.
 */
export function createGhActionFetcher(options: GhActionFetcherOptions = {}): ActionFetcher {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const env = options.env ?? process.env;
  const runGh =
    options.execGh ??
    (async (args, opts) =>
      execFileAsync("gh", [...args], {
        env: opts.env,
        timeout: opts.timeout,
        maxBuffer: opts.maxBuffer,
        encoding: "utf8",
      }));
  const publicFetch = options.publicFetch === undefined ? globalThis.fetch : options.publicFetch;
  const allowPublicFallback =
    publicFetch !== null && (env.GH_HOST === undefined || env.GH_HOST === "" || env.GH_HOST === "github.com");

  const anonymousGet = async (endpoint: string, accept?: string): Promise<string | null> => {
    if (!allowPublicFallback || publicFetch === null) return null;
    try {
      const response = await publicFetch(`https://api.github.com/${endpoint}`, {
        method: "GET",
        redirect: "error",
        headers: {
          Accept: accept ?? "application/vnd.github+json",
          "User-Agent": "goodhunch-supply-chain",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status !== 200) return null;
      const body = await response.text();
      if (Buffer.byteLength(body, "utf8") > MAX_DIFF_BYTES) return null;
      return body;
    } catch {
      return null;
    }
  };

  const ghApi = async (endpoint: string, accept?: string): Promise<string | null> => {
    const args = ["api", "--method", "GET"];
    if (accept !== undefined) args.push("-H", `Accept: ${accept}`);
    args.push(endpoint);
    try {
      const { stdout } = await runGh(args, {
        env,
        timeout: timeoutMs,
        maxBuffer: MAX_DIFF_BYTES,
      });
      return stdout;
    } catch (err) {
      if (isAuthDenialError(err)) {
        return anonymousGet(endpoint, accept);
      }
      return null;
    }
  };

  const ghJson = async (endpoint: string): Promise<Record<string, unknown> | unknown[] | null> => {
    const raw = await ghApi(endpoint);
    if (raw === null) return null;
    try {
      const parsed = JSON.parse(raw) as unknown;
      return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown> | unknown[]) : null;
    } catch {
      return null;
    }
  };

  return {
    async getCommitSha(repo, sha) {
      if (!FULL_SHA.test(sha)) return null;
      const data = await ghJson(`repos/${repo}/commits/${sha}`);
      if (data === null || Array.isArray(data)) return null;
      return typeof data.sha === "string" && FULL_SHA.test(data.sha) ? data.sha : null;
    },
    async getDefaultBranch(repo) {
      const data = await ghJson(`repos/${repo}`);
      if (data === null || Array.isArray(data)) return null;
      return typeof data.default_branch === "string" && isSafeRefName(data.default_branch) ? data.default_branch : null;
    },
    async getReleaseTags(repo, hintedTag) {
      const tags: string[] = [];
      if (hintedTag !== undefined && hintedTag !== null && isSafeRefName(hintedTag)) {
        const one = await ghJson(`repos/${repo}/releases/tags/${encodeURIComponent(hintedTag)}`);
        if (one !== null && !Array.isArray(one) && one.draft !== true && typeof one.tag_name === "string") {
          tags.push(one.tag_name);
        }
      }
      const list = await ghJson(`repos/${repo}/releases?per_page=${MAX_RELEASE_TAGS_TO_CHECK}`);
      if (Array.isArray(list)) {
        for (const item of list) {
          if (typeof item !== "object" || item === null) continue;
          const rec = item as Record<string, unknown>;
          if (rec.draft === true || typeof rec.tag_name !== "string") continue;
          if (!tags.includes(rec.tag_name)) tags.push(rec.tag_name);
        }
      }
      return tags;
    },
    async resolveRefCommitSha(repo, ref) {
      if (!ref.startsWith("refs/heads/") && !ref.startsWith("refs/tags/")) return null;
      const refPath = ref.slice("refs/".length);
      const data = await ghJson(`repos/${repo}/git/ref/${encodeRefPath(refPath)}`);
      if (data === null || Array.isArray(data) || data.ref !== ref) return null;
      let obj: unknown = data.object;
      for (let depth = 0; depth < MAX_TAG_PEEL_DEPTH; depth++) {
        if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return null;
        const rec = obj as Record<string, unknown>;
        const type = rec.type;
        const sha = rec.sha;
        if (typeof type !== "string" || typeof sha !== "string" || !FULL_SHA.test(sha)) return null;
        if (type === "commit") return sha;
        if (type !== "tag") return null;
        const tagData = await ghJson(`repos/${repo}/git/tags/${sha}`);
        if (tagData === null || Array.isArray(tagData) || tagData.sha !== sha) return null;
        obj = tagData.object;
      }
      return null;
    },
    async compareMeta(repo, base, head) {
      if (!FULL_SHA.test(base) || !FULL_SHA.test(head)) return null;
      const data = await ghJson(`repos/${repo}/compare/${base}...${head}`);
      if (data === null || Array.isArray(data)) return null;
      const baseCommit = typeof data.base_commit === "object" && data.base_commit !== null ? (data.base_commit as Record<string, unknown>) : null;
      if (typeof baseCommit?.sha === "string" && baseCommit.sha !== base) return null;
      const status = typeof data.status === "string" ? data.status : "";
      const totalCommits = typeof data.total_commits === "number" ? data.total_commits : 0;
      if (!Array.isArray(data.files)) return null;
      const files: ActionCompareFile[] = [];
      for (const raw of data.files) {
        if (typeof raw !== "object" || raw === null) return null;
        const rec = raw as Record<string, unknown>;
        if (
          typeof rec.filename !== "string" ||
          typeof rec.status !== "string" ||
          typeof rec.additions !== "number" ||
          typeof rec.deletions !== "number" ||
          typeof rec.changes !== "number"
        ) {
          return null;
        }
        files.push({
          filename: rec.filename,
          ...(typeof rec.previous_filename === "string" ? { previousFilename: rec.previous_filename } : {}),
          ...(typeof rec.sha === "string" && FULL_SHA.test(rec.sha) ? { sha: rec.sha } : {}),
          status: rec.status,
          additions: rec.additions,
          deletions: rec.deletions,
          changes: rec.changes,
        });
      }
      const truncated = files.length >= MAX_COMPARE_FILES;
      return { status, totalCommits, fileCount: files.length, truncated, files };
    },
    async compareDiff(repo, base, head) {
      if (!FULL_SHA.test(base) || !FULL_SHA.test(head)) return null;
      return ghApi(`repos/${repo}/compare/${base}...${head}`, "application/vnd.github.v3.diff");
    },
    async getBlob(repo, sha) {
      if (parseActionRepo(repo) !== repo || !FULL_SHA.test(sha)) return null;
      const data = await ghJson(`repos/${repo}/git/blobs/${sha}`);
      if (data === null || Array.isArray(data) || data.sha !== sha || data.encoding !== "base64" || typeof data.content !== "string") return null;
      if (typeof data.size !== "number" || !Number.isInteger(data.size) || data.size < 0 || data.size > MAX_DIFF_BYTES) return null;
      const encoded = data.content.replace(/[\r\n]/g, "");
      if (encoded.length !== 4 * Math.ceil(data.size / 3)) return null;
      const bytes = Buffer.from(encoded, "base64");
      return bytes.length === data.size && bytes.toString("base64") === encoded ? bytes : null;
    },
  };
}
