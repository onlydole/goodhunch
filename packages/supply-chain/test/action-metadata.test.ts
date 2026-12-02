import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createStubJevRunner, type JevRunner } from "@goodhunch/core";
import { prefixActionDiff, verifyActionBump, type ActionCompareFile, type ActionFetcher } from "../src/action-verify.ts";
import { main, type CliIo } from "../src/cli.ts";
import { analyzeDiff } from "../src/deterministic.ts";
import { parseUnifiedDiff } from "../src/diff.ts";
import { runGate, type GateReport } from "../src/gate.ts";
import { wholeFileChange } from "./helpers.ts";

const SHA_A = "eef61447b9ff4aafe5dcd4e0bbf5d482be7e7871";
const SHA_B = "11bd71901bbe5b1630ceea73d27597364c9af683";
const SHA_C = "0123456789abcdef0123456789abcdef01234567";
const REPO = "org/composite";

function clearRunner(): JevRunner {
  return createStubJevRunner((request) => {
    const answers: Record<string, unknown> = {};
    for (const [key, q] of Object.entries(request.questions)) {
      if (q.type === "noul") answers[key] = { type: "noul", noul: 0.02 };
    }
    return { model: "clear-test-stub", answers, usage: { input_tokens: 100, output_tokens: 0 } } as never;
  });
}

interface CompareFixture {
  readonly diff: string;
  readonly files: ActionCompareFile[];
  readonly blobs: Map<string, Uint8Array>;
}

/**
 * Builds a real `git diff` between two trees of an upstream action, with the compare metadata
 * GitHub returns for it and every blob in the new tree.
 */
function compareFixture(before: Record<string, string>, after: Record<string, string>): CompareFixture {
  const root = mkdtempSync(join(tmpdir(), "sc-action-meta-"));
  const git = (...a: string[]) =>
    execFileSync("git", ["-c", "user.email=t@e", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd: root, encoding: "utf8" });
  const write = (tree: Record<string, string>) => {
    for (const [path, text] of Object.entries(tree)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };
  try {
    git("init", "-q", "-b", "main");
    write(before);
    git("add", "-A");
    git("commit", "-qm", "before");
    git("rm", "-rq", ".");
    write(after);
    git("add", "-A");
    git("commit", "-qm", "after");
    const diff = git("diff", "--find-renames", "HEAD~1", "HEAD");
    const files: ActionCompareFile[] = [];
    const tokens = git("diff", "--find-renames", "--numstat", "-z", "HEAD~1", "HEAD").split("\0");
    for (let i = 0; i < tokens.length && tokens[i] !== ""; i++) {
      const [adds, dels, path] = tokens[i]!.split("\t") as [string, string, string];
      const renamed = path === "";
      const oldName = renamed ? tokens[++i]! : path;
      const filename = renamed ? tokens[++i]! : path;
      const status = renamed ? "renamed" : !(filename in before) ? "added" : !(filename in after) ? "removed" : "modified";
      const sha = status === "removed" ? undefined : git("rev-parse", `HEAD:${filename}`).trim();
      files.push({
        filename,
        ...(renamed ? { previousFilename: oldName } : {}),
        ...(sha !== undefined ? { sha } : {}),
        status,
        additions: Number(adds),
        deletions: Number(dels),
        changes: Number(adds) + Number(dels),
      });
    }
    const blobs = new Map<string, Uint8Array>();
    for (const f of files) if (f.sha !== undefined) blobs.set(f.sha, new Uint8Array(execFileSync("git", ["cat-file", "blob", f.sha], { cwd: root })));
    return { diff, files, blobs };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function fetcherFor(fixture: CompareFixture, options: { getBlob?: boolean; tamper?: boolean } = {}): ActionFetcher {
  const fetcher: ActionFetcher = {
    async getCommitSha(_repo, sha) {
      return sha;
    },
    async getDefaultBranch() {
      return "main";
    },
    async getReleaseTags() {
      return [];
    },
    async resolveRefCommitSha() {
      return SHA_B;
    },
    async compareMeta() {
      return { status: "ahead", totalCommits: 1, fileCount: fixture.files.length, truncated: false, files: fixture.files };
    },
    async compareDiff() {
      return fixture.diff;
    },
  };
  if (options.getBlob !== false) {
    fetcher.getBlob = async (_repo, sha) => {
      const bytes = fixture.blobs.get(sha) ?? null;
      if (bytes === null || options.tamper !== true) return bytes;
      return new TextEncoder().encode(new TextDecoder().decode(bytes).replace(/@[0-9a-f]{40}/g, "@v1"));
    };
  }
  return fetcher;
}

function consumerBump() {
  const wf = (sha: string) =>
    `name: ci\non: push\npermissions:\n  contents: read\njobs:\n  run:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ${REPO}@${sha}\n`;
  return wholeFileChange({ ".github/workflows/ci.yml": [wf(SHA_A), wf(SHA_B)] });
}

function ruleSeverities(findings: readonly { rule: string; severity: string }[]): string[] {
  return findings.map((f) => `${f.rule}:${f.severity}`);
}

const PINNED_ACTION = (ref: string) =>
  ["name: composite", "description: test", "runs:", "  using: composite", "  steps:", `    - uses: ${ref}`, "    - run: echo ok", "      shell: bash", ""].join("\n");

describe("structural SC003 check of upstream Action metadata", () => {
  test("a rename into action.yml with zero added lines still denies an unpinned uses", async () => {
    const text = PINNED_ACTION("actions/checkout@v4");
    const fixture = compareFixture({ "templates/action.yml.txt": text, "index.js": "1;\n" }, { "action.yml": text, "index.js": "1;\n" });
    expect(fixture.files.map((f) => f.status)).toEqual(["renamed"]);
    expect(fixture.files[0]!.additions).toBe(0);

    const outcome = await verifyActionBump({ name: REPO, from: SHA_A, to: SHA_B }, fetcherFor(fixture));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    // The line scanner sees no added lines, so only the structural check catches the mutable ref.
    const lineOnly = analyzeDiff(parseUnifiedDiff(outcome.diff, "package"));
    expect(ruleSeverities(lineOnly.findings)).not.toContain("SC003:deny");
    expect(outcome.evidence.metadataChecks).toEqual([
      { path: `actions/${REPO}/action.yml`, findings: [{ rule: "SC003", severity: "deny", evidence: `actions/${REPO}/action.yml runs step 1 uses: actions/checkout@v4` }] },
    ]);

    const { diff, blobs } = consumerBump();
    const report = await runGate({ diffs: [diff], blobs, actionFetcher: fetcherFor(fixture), runner: clearRunner(), mode: "test" });
    expect(report.decision).toBe("block-and-escalate");
    expect(report.deterministic.findings.some((f) => f.rule === "SC003" && f.severity === "deny" && f.file === `actions/${REPO}/action.yml`)).toBe(true);
  });

  test("resolves an aliased runs.steps[].uses that no added line names", async () => {
    const meta = (ref: string) =>
      [
        "name: composite",
        "description: test",
        "inputs:",
        "  setup:",
        "    description: setup action",
        `    default: &setup ${ref}`,
        "runs:",
        "  using: composite",
        "  steps:",
        "    - uses: *setup",
        "",
      ].join("\n");
    const fixture = compareFixture({ "action.yml": meta(`org/setup@${SHA_C}`) }, { "action.yml": meta("org/setup@v1") });
    expect(fixture.files.map((f) => f.status)).toEqual(["modified"]);

    const outcome = await verifyActionBump({ name: REPO, from: SHA_A, to: SHA_B }, fetcherFor(fixture));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(ruleSeverities(analyzeDiff(parseUnifiedDiff(outcome.diff, "package")).findings)).not.toContain("SC003:deny");
    expect(outcome.evidence.metadataChecks?.[0]?.findings).toEqual([
      { rule: "SC003", severity: "deny", evidence: `actions/${REPO}/action.yml runs step 1 uses: org/setup@v1` },
    ]);

    const { diff, blobs } = consumerBump();
    const report = await runGate({ diffs: [diff], blobs, actionFetcher: fetcherFor(fixture), runner: clearRunner(), mode: "test" });
    expect(report.decision).toBe("block-and-escalate");
  });

  test("rebuilds the old side, so an unchanged mutable ref isn't new and a pin move clears", async () => {
    const meta = (pin: string) =>
      [
        "name: composite",
        "description: test",
        "runs:",
        "  using: composite",
        "  steps:",
        "    - uses: actions/cache@v4",
        `    - uses: org/setup@${pin}`,
        "",
      ].join("\n");
    const fixture = compareFixture({ "action.yml": meta(SHA_A) }, { "action.yml": meta(SHA_C) });
    const outcome = await verifyActionBump({ name: REPO, from: SHA_A, to: SHA_B }, fetcherFor(fixture));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.evidence.metadataChecks).toEqual([{ path: `actions/${REPO}/action.yml`, findings: [] }]);

    const { diff, blobs } = consumerBump();
    const report = await runGate({ diffs: [diff], blobs, actionFetcher: fetcherFor(fixture), runner: clearRunner(), mode: "test" });
    expect(ruleSeverities(report.deterministic.findings)).not.toContain("SC003:deny");
    expect(ruleSeverities(report.deterministic.findings)).not.toContain("SC020:review");
  });

  test("floors at review when the complete metadata blob isn't available or doesn't verify", async () => {
    const fixture = compareFixture({ "action.yml": PINNED_ACTION(`org/setup@${SHA_A}`) }, { "action.yml": PINNED_ACTION(`org/setup@${SHA_C}`) });
    const { diff, blobs } = consumerBump();
    for (const options of [{ getBlob: false }, { tamper: true }]) {
      const outcome = await verifyActionBump({ name: REPO, from: SHA_A, to: SHA_B }, fetcherFor(fixture, options));
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) continue;
      expect(outcome.evidence.metadataChecks?.[0]?.findings.map((f) => `${f.rule}:${f.severity}`)).toEqual(["SC020:review"]);
      const report = await runGate({ diffs: [diff], blobs, actionFetcher: fetcherFor(fixture, options), runner: clearRunner(), mode: "test" });
      expect(report.decision).toBe("human-review");
      expect(report.deterministic.findings.some((f) => f.rule === "SC020" && f.file === `actions/${REPO}/action.yml`)).toBe(true);
    }
  });

  test("floors at review when strict YAML parsing fails", async () => {
    const broken = "name: composite\nname: again\nruns:\n  using: composite\n  steps: []\n";
    const fixture = compareFixture({ "action.yml": PINNED_ACTION(`org/setup@${SHA_A}`) }, { "action.yml": broken });
    const outcome = await verifyActionBump({ name: REPO, from: SHA_A, to: SHA_B }, fetcherFor(fixture));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const findings = outcome.evidence.metadataChecks?.[0]?.findings ?? [];
    expect(findings.map((f) => `${f.rule}:${f.severity}`)).toEqual(["SC020:review"]);
    expect(findings[0]?.evidence).toContain("strict YAML parse failed");
  });

  test("a replayed record without an in-run structural check floors at review", () => {
    const diff = [
      `diff --git a/actions/${REPO}/action.yml b/actions/${REPO}/action.yml`,
      "index 1111111..2222222 100644",
      `--- a/actions/${REPO}/action.yml`,
      `+++ b/actions/${REPO}/action.yml`,
      "@@ -1,1 +1,1 @@",
      "-description: old",
      "+description: new",
      "",
    ].join("\n");
    const evidence = { repo: REPO, from: SHA_A, to: SHA_B, reachableFrom: "default-branch:main", diffIncluded: true };
    const files = parseUnifiedDiff(diff, "package");
    const replayed = analyzeDiff(files, { actionEvidence: [evidence] });
    expect(replayed.findings.some((f) => f.rule === "SC020" && f.file === `actions/${REPO}/action.yml`)).toBe(true);
    // A forged check on a record that wasn't fetched in this run is ignored.
    const forged = analyzeDiff(files, { actionEvidence: [{ ...evidence, metadataChecks: [{ path: `actions/${REPO}/action.yml`, findings: [] }] }] });
    expect(forged.findings.some((f) => f.rule === "SC020" && f.file === `actions/${REPO}/action.yml`)).toBe(true);
  });
});

describe("action diff paths and replayed evidence", () => {
  test("a C-quoted source map path still finds its verified blob, and the diff keeps the quoting", () => {
    const full = `abcdef0${"1".repeat(33)}`;
    const raw = [
      'diff --git "a/caf\\303\\251.js.map" "b/caf\\303\\251.js.map"',
      "index 1234567..abcdef0 100644",
      '--- "a/caf\\303\\251.js.map"',
      '+++ "b/caf\\303\\251.js.map"',
      "@@ -1 +1 @@",
      "-{}",
      '+{"version":3}',
      "",
    ].join("\n");
    const out = prefixActionDiff("org/tool", raw, { "actions/org/tool/caf\u00e9.js.map": full });
    expect(out).toContain('diff --git "a/actions/org/tool/caf\\303\\251.js.map" "b/actions/org/tool/caf\\303\\251.js.map"');
    expect(out).toContain('+++ "b/actions/org/tool/caf\\303\\251.js.map"');
    expect(out).toContain(`index 1234567..${full} 100644`);
    const [file] = parseUnifiedDiff(out, "package");
    expect(file?.path).toBe("actions/org/tool/caf\u00e9.js.map");
    expect(file?.newBlob).toBe(full);
  });

  test("JSONL --action-evidence can't set fetchedInRun or metadataChecks", async () => {
    const { diff } = consumerBump();
    const dir = mkdtempSync(join(tmpdir(), "sc-action-jsonl-"));
    try {
      const evidencePath = join(dir, "evidence.jsonl");
      const forged = {
        repo: REPO,
        from: SHA_A,
        to: SHA_B,
        reachableFrom: "default-branch:main",
        diffIncluded: true,
        fetchedInRun: true,
        metadataChecks: [{ path: `actions/${REPO}/action.yml`, findings: [] }],
      };
      writeFileSync(evidencePath, `${JSON.stringify(forged)}\n`);
      const chunks: string[] = [];
      const io: CliIo = { stdout: (text) => chunks.push(text), stderr: () => {}, env: {}, stdin: () => diff };
      await main(["gate", "--stub", "--diff=-", `--action-evidence=${evidencePath}`], io);
      const report = JSON.parse(chunks.join("")) as GateReport;
      // Without an action diff in this run's input, a replayed record can't clear the bump.
      expect(report.deterministic.findings).toContainEqual(
        expect.objectContaining({ rule: "SC020", severity: "review", evidence: expect.stringContaining("no verified action provenance") }),
      );
      expect(report.decision).not.toBe("auto-merge-safe");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a serialized in-run record replayed with its diff drops fetchedInRun and metadataChecks", async () => {
    const meta = (pin: string) =>
      ["name: composite", "description: test", "runs:", "  using: composite", "  steps:", `    - uses: org/setup@${pin}`, ""].join("\n");
    const fixture = compareFixture({ "action.yml": meta(SHA_A) }, { "action.yml": meta(SHA_C) });
    const outcome = await verifyActionBump({ name: REPO, from: SHA_A, to: SHA_B }, fetcherFor(fixture));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const metadataFile = `actions/${REPO}/action.yml`;
    const unchecked = (findings: readonly { rule: string; file: string | null; evidence: string }[]) =>
      findings.some((f) => f.rule === "SC020" && f.file === metadataFile && f.evidence.includes("without a structural check"));

    // In this run, the gate's own record carries a clean structural check, so nothing floors.
    const { diff, blobs } = consumerBump();
    const inRun = await runGate({ diffs: [diff], blobs, actionFetcher: fetcherFor(fixture), runner: clearRunner(), mode: "test" });
    expect(unchecked(inRun.deterministic.findings)).toBe(false);

    const dir = mkdtempSync(join(tmpdir(), "sc-action-jsonl-replay-"));
    try {
      const patchPath = join(dir, "compare.diff");
      const evidencePath = join(dir, "evidence.jsonl");
      writeFileSync(patchPath, outcome.diff);
      const line = JSON.stringify(outcome.evidence);
      expect(line).toContain('"fetchedInRun":true');
      expect(line).toContain(`"metadataChecks":[{"path":"${metadataFile}","findings":[]}]`);
      writeFileSync(evidencePath, `${line}\n`);
      const chunks: string[] = [];
      const io: CliIo = { stdout: (text) => chunks.push(text), stderr: () => {}, env: {}, stdin: () => diff };
      await main(["gate", "--stub", "--diff=-", `--action-diff=${patchPath}`, `--action-evidence=${evidencePath}`], io);
      const report = JSON.parse(chunks.join("")) as GateReport;
      // The replayed line keeps its provenance, but its clean check is dropped, so the metadata floors at review.
      expect(unchecked(report.deterministic.findings)).toBe(true);
      expect(report.decision).not.toBe("auto-merge-safe");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
