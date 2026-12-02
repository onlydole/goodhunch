import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createStubJevRunner, type JevRunner } from "@goodhunch/core";
import { indexRepo, parseReport, readReportFile, verifyReport } from "../src/deterministic.ts";
import { createFactsStubRunner, stubAnswer } from "../src/stub.ts";
import { planTriage, triageReport } from "../src/triage.ts";
import { answering, fastTrack, FIXTURES, fromText, git, gitRepo, load, policy, repo } from "./helpers.ts";

describe("a low model answer alone can't send a verified genuine report to the reporter", () => {
  test("verified report with repro, rated out of scope by Jev only, escalates", async () => {
    const result = await triageReport(load("02-accept-language-redos.md"), {
      runner: answering({ matches: 0.1, repro_steps: 0.1, scope: 0.9 }),
      mode: "stub",
    });
    expect(result.lane).toBe("escalate-deep-review");
    expect(result.reasons.map((r) => r.code)).toContain("reporter-lane-needs-deterministic-support");
  });

  test("verified terse report without repro escalates on a low answer", async () => {
    const result = await triageReport(load("04-parsequery-recursion-crash.md"), { runner: answering({ matches: 0.05 }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
  });
});

describe("a stale line on a real file still reaches Jev", () => {
  test("Jev sees the rest of the report", async () => {
    let calls = 0;
    const runner = createStubJevRunner((req) => {
      calls += 1;
      return stubAnswer(req);
    });
    const probe = fromText("# Bug\n\nThe join in src/static.ts:220 is unsafe.\n\n1. Request /static/..%2fetc%2fpasswd\n2. See the file.");
    expect(probe.facts.summary.allCitationsMissing).toBe(true);
    const result = await triageReport(probe, { runner, mode: "stub" });
    expect(calls).toBeGreaterThan(0);
    expect(result.decidedBy).toBe("jev");
  });

  test("a truncated index never reaches the reporter lane", async () => {
    const probe = fromText("See src/missing/thing.ts and `ghostFn()`.");
    const facts = { ...probe.facts, repo: { ...probe.facts.repo, indexTruncated: true } };
    const result = await triageReport({ ...probe, facts }, { runner: answering({ matches: 0.05, repro_steps: 0.05 }), mode: "stub" });
    expect(result.decidedBy).toBe("jev");
    expect(result.lane).toBe("escalate-deep-review");
    expect(result.reasons.map((r) => r.code)).toContain("incomplete-repository-index");
  });
});

describe("evidence Jev couldn't see escalates", () => {
  test("a cited line in a file that can't be read is uncovered and blocks both automatic lanes", async () => {
    const unreadable = { ...repo, read: (p: string) => (p === "src/static.ts" ? null : repo.read(p)) };
    const loaded = load("01-static-path-traversal.md");
    const facts = verifyReport(loaded.report, repo, policy);
    const result = await triageReport({ report: loaded.report, facts, policy, repo: unreadable }, { runner: answering(), mode: "stub" });
    expect(result.context?.uncoveredCitations).toContain("src/static.ts:6");
    expect(result.lane).toBe("escalate-deep-review");
    expect(result.reasons.map((r) => r.code)).toContain("cited-evidence-omitted");
  });
});

describe("citations outside the index are unknown, never evidence against the reporter", () => {
  test("a gitlink path is unindexed and blocks the reporter lane", async () => {
    const root = gitRepo();
    if (root === null) return;
    const add = git(root, "update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,vendorlib");
    expect(add.status).toBe(0);
    const idx = indexRepo(root);
    const report = parseReport("The bug is in vendorlib/src/parse.ts:10 and `ghostHelper()`.", { id: "x" });
    const facts = verifyReport(report, idx, null);
    expect(facts.paths[0]?.status).toBe("unindexed");
    expect(facts.summary.allCitationsMissing).toBe(false);
    const result = await triageReport({ report, facts, policy: null, repo: idx }, { runner: createFactsStubRunner(), mode: "stub" });
    expect(result.decidedBy).toBe("jev");
    expect(result.lane).not.toBe("request-repro-template");
  });

  test("a truncated index marks unresolved citations unindexed", async () => {
    const small = indexRepo(join(FIXTURES, "repo"), { maxFiles: 2 });
    expect(small.truncated).toBe(true);
    const report = readReportFile(join(FIXTURES, "reports", "02-accept-language-redos.md"));
    const facts = verifyReport(report, small, null);
    expect(facts.paths.some((p) => p.status === "unindexed")).toBe(true);
    const result = await triageReport({ report, facts, policy: null, repo: small }, { runner: answering({ matches: 0.05, repro_steps: 0.05 }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
  });
});

describe("symbol evidence reaches Jev as a small window", () => {
  test("a cited symbol in a huge file is windowed at its definition, not dropped", async () => {
    const content = `export function bigHandler(req) { return req.url; }\n${"// filler\n".repeat(50_000)}`;
    const bigRepo = { ...repo, files: [...repo.files, "src/big.ts"], read: (p: string) => (p === "src/big.ts" ? content : repo.read(p)) };
    const report = parseReport("The `bigHandler()` function trusts its input. Any HTTP request reaches it.", { id: "x" });
    const facts = verifyReport(report, bigRepo, null);
    expect(facts.symbols[0]?.status).toBe("found");
    const plan = planTriage({ report, facts, policy: null, repo: bigRepo });
    expect(plan.uncovered).toEqual([]);
    const w = plan.windows.find((x) => x.symbol === "bigHandler");
    expect(w?.kind).toBe("definition");
    expect(w !== undefined && w.end - w.start + 1).toBeLessThanOrEqual(60);
    expect(plan.longContext).toBe(false);
  });

  test("a qualified symbol windows the file that has every segment", async () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `// filler ${i + 1}`);
    lines[0] = "export class Router {";
    lines[2499] = "  handle() { return 1; }";
    const content = `${lines.join("\n")}\n`;
    const big = {
      root: "/virtual",
      files: ["src/router.ts"],
      extensions: new Set([".ts"]),
      truncated: false,
      source: "directory-walk" as const,
      symbolSearchComplete: true,
      opaqueFiles: [],
      opaqueDirs: [],
      isOpaque: () => false,
      read: (p: string) => (p === "src/router.ts" ? content : null),
    };
    const report = parseReport("`Router.handle()` at src/router.ts:2500 trusts any HTTP request.", { id: "x" });
    const facts = verifyReport(report, big, null);
    expect(facts.symbols[0]?.status).toBe("found");
    const plan = planTriage({ report, facts, policy: null, repo: big });
    expect(plan.windows[0]?.citation).toBe("src/router.ts:2500");
    expect(plan.windows[0]?.code).toContain("2500|   handle() { return 1; }");
    const result = await triageReport({ report, facts, policy: null, repo: big }, { runner: fastTrack({}), mode: "stub" });
    expect(result.decidedBy).toBe("jev");
  });
});

describe("xray has its own deadline", () => {
  test("a hung ablation call returns the lane with an advisory error", async () => {
    const base = createFactsStubRunner();
    const runner: JevRunner = {
      evaluate: (req, opts) => (typeof req.state === "string" ? new Promise(() => undefined) : base.evaluate(req, opts)),
    };
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "stub", xray: true, xrayDeadlineMs: 30 });
    expect(result.lane).toBe("fast-track-maintainer");
    expect(result.xray?.ok).toBe(false);
    expect(result.xray?.error).toContain("deadline");
  });
});
