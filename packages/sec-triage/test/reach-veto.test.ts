import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asRecord, createStubJevRunner, type JevRunner } from "@goodhunch/core";
import { indexRepo, parseReport, verifyReport, type RepoIndex } from "../src/deterministic.ts";
import { DEFAULT_THRESHOLDS, planTriage, routeFromAnswers, triageReport } from "../src/triage.ts";
import { git, load, noulFor, type NoulValues } from "./helpers.ts";

const codes = (r: { reasons: readonly ({ code: string } | string)[] }) => r.reasons.map((x) => (typeof x === "string" ? x : x.code));

/** Answers every Noul from `values`, with overrides for windows whose file matches. */
function byFile(values: NoulValues, overrides: Readonly<Record<string, NoulValues>>): JevRunner {
  return createStubJevRunner((req) => {
    const citation = asRecord(asRecord(req.state)?.citation);
    const file = typeof citation?.file === "string" ? citation.file : "";
    const out: Record<string, unknown> = {};
    for (const id of Object.keys(req.questions)) out[id] = { type: "noul", noul: noulFor(id, { ...values, ...overrides[file] }) };
    return { model: "jev-1.14.0", answers: out as never, usage: { input_tokens: 100, output_tokens: 0 } };
  });
}

function trackedRepo(files: Record<string, string>): RepoIndex {
  const root = mkdtempSync(join(tmpdir(), "sec-triage-reach-"));
  if (git(root, "init", "-q").status !== 0) throw new Error("git init failed in test fixture");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
    git(root, "add", rel);
  }
  return indexRepo(root);
}

function probe(idx: RepoIndex, text: string) {
  const report = parseReport(text, { id: "probe" });
  return { report, facts: verifyReport(report, idx, null), policy: null, repo: idx };
}

const OBSERVED: NoulValues = { repro_steps: 0.95, repro_output: 0.95, matches: 0.95, shown: 0.95, defines: 0.95, impact: 0.95 };

const REPRO = [
  "## Steps to reproduce",
  "",
  "```sh",
  "curl -s 'http://localhost:8080/page?lang=x'",
  "```",
  "",
  "Observed output:",
  "",
  "```",
  "HTTP/1.1 500 Internal Server Error",
  "```",
].join("\n");

const UNRELATED = {
  "src/header.ts": [
    "export function parseHeader(raw: string): string[] {",
    "  const parts = raw.split(',');",
    "  return parts.map((p) => p.trim());",
    "}",
    "",
  ].join("\n"),
  "src/render.ts": [
    "export function renderBanner(title: string): string {",
    "  const safe = title.slice(0, 40);",
    "  return `<h1>${safe}</h1>`;",
    "}",
    "",
  ].join("\n"),
};

describe("observed reproduction keeps each unit's reachability veto", () => {
  test("a claim at 0.95 reach can't carry an unrelated claim at 0.05", async () => {
    const idx = trackedRepo(UNRELATED);
    const report = probe(
      idx,
      [
        "# Two crashes",
        "",
        "`parseHeader()` in src/header.ts:2 splits the header without a limit, so a long header exhausts memory.",
        "",
        "`renderBanner()` in src/render.ts:2 slices the title, so a crafted title crashes the page.",
        "",
        REPRO,
      ].join("\n"),
    );
    const runner = byFile(OBSERVED, { "src/header.ts": { reaches: 0.95 }, "src/render.ts": { reaches: 0.05 } });
    const result = await triageReport(report, { runner, mode: "stub" });
    expect(result.band).toBe("flag");
    const reaches = (result.jev?.evidence ?? []).map((u) => u.reach);
    expect(reaches).toContain(0.95);
    expect(reaches).toContain(0.05);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-reachability");
    expect(codes(result)).not.toContain("fast-track-observed-reproduction");
  });

  test("a helper at 0.05 reach passes when the reachable caller's window calls it", async () => {
    const idx = trackedRepo({
      ...UNRELATED,
      "src/server.ts": [
        'import { renderBanner } from "./render.ts";',
        "",
        "export function handlePage(query: URLSearchParams): string {",
        "  const title = query.get('title') ?? '';",
        "  return renderBanner(title);",
        "}",
        "",
      ].join("\n"),
    });
    const report = probe(
      idx,
      [
        "# Crafted title crashes the page",
        "",
        "`handlePage()` in src/server.ts:5 passes the `title` query parameter to `renderBanner()`.",
        "",
        "`renderBanner()` in src/render.ts:2 slices the title, so a crafted title crashes the page.",
        "",
        REPRO,
      ].join("\n"),
    );
    const runner = byFile(OBSERVED, { "src/server.ts": { reaches: 0.95 }, "src/render.ts": { reaches: 0.05 } });
    const result = await triageReport(report, { runner, mode: "stub" });
    expect((result.jev?.evidence ?? []).map((u) => u.reach)).toContain(0.05);
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).toContain("fast-track-observed-reproduction");
  });

  test("the static traversal fixture fast-tracks through its handleRequest -> readStaticFile -> resolveStaticPath chain", async () => {
    const runner = byFile(OBSERVED, { "src/server.ts": { reaches: 0.95 }, "src/static.ts": { reaches: 0.05 } });
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "stub" });
    expect((result.jev?.evidence ?? []).filter((u) => u.reach === 0.05).length).toBeGreaterThan(0);
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).toContain("fast-track-observed-reproduction");
  });

  test("the same chain escalates when no unit reaches high", async () => {
    const runner = byFile(OBSERVED, { "src/server.ts": { reaches: 0.5 }, "src/static.ts": { reaches: 0.05 } });
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-reachability");
  });

  test("a unit with no reach score escalates even beside a unit at 0.95", async () => {
    const input = load("01-static-path-traversal.md");
    const runner = byFile(OBSERVED, { "src/server.ts": { reaches: 0.95 }, "src/static.ts": { reaches: 0.05 } });
    const result = await triageReport(input, { runner, mode: "stub" });
    const answers = result.jev!;
    expect(result.lane).toBe("fast-track-maintainer");
    const plan = planTriage(input);
    const context = { uncoveredCitations: plan.uncovered, ambiguousSymbols: plan.ambiguous, report: input.report, windows: plan.windows };
    const missing = { ...answers, evidence: answers.evidence.map((u) => (u.reach === 0.05 ? { ...u, reach: null } : u)) };
    const routed = routeFromAnswers(missing, input.facts, DEFAULT_THRESHOLDS, context);
    expect(routed.lane).toBe("escalate-deep-review");
    expect(codes(routed)).toContain("fast-track-needs-reachability");
  });
});
