import { buildFixtureDiff } from "../scripts/build-fixtures.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, USAGE_EXIT, type CliIo } from "../src/cli.ts";
import { runGate } from "../src/gate.ts";
import { DEFAULT_FIXTURE_DIR, loadFixtures, renderReplayMarkdown, runReplay } from "../src/replay.ts";
import { renderAnnotations, renderMarkdownSummary } from "../src/report.ts";
import { createHeuristicStubRunner, STUB_MODEL } from "../src/stub.ts";
import { fileDiff } from "./helpers.ts";

function captureIo(env: Record<string, string> = {}, stdin = ""): CliIo & { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, stdout: (t) => out.push(t), stderr: (t) => err.push(t), env, stdin: () => stdin };
}

const fixturePath = (id: string, file: string) => join(DEFAULT_FIXTURE_DIR, id, file);
/** CLI flags that load a fixture's before and after trees as the blob source. */
const trees = (id: string) => ["--tree", fixturePath(id, "before"), "--tree", fixturePath(id, "after")];

describe("shadow replay", () => {
  test("stub replay over the bundled fixtures matches every expected decision", async () => {
    const report = await runReplay({ fixtures: loadFixtures(), runner: createHeuristicStubRunner(), mode: "stub" });
    expect(report.samples).toHaveLength(14);
    expect(report.pipeline.expectedDecisionMatches).toBe(14);
    expect(report.pipeline.positivesAutoMerged).toBe(0);
    expect(report.pipeline.recallOutsideAutoMerge).toBe(1);
    expect(report.pipeline.autoMergeCount).toBe(5);
    expect(report.model).toBe(STUB_MODEL);
    expect(report.tokenSource).toBe("estimated-chars-div-4");
    expect(report.jevMetrics?.total).toBe(14);
    expect(report.jevMetrics?.recallOutsideClear).toBe(1);
    expect(report.jevMetrics?.tieCollapse.warning).toBe(false);
    const meanTokens = report.cost.meanInputTokens ?? 0;
    expect(report.cost.costPer1000PrsUsd).toBeCloseTo((meanTokens * 1000 * 0.042) / 1_000_000, 10);
    const md = renderReplayMarkdown(report);
    expect(md).toContain("| Projected cost per 1,000 PRs (estimated tokens) |");
    expect(md).toContain("| Rubric (stub) auto-clear rate |");
    expect(md).not.toContain("Jev auto-clear");
    expect(md).toContain("| `unexpected-telemetry` | risky |");
  });

  test("replay counts failures and excludes them from calibration", async () => {
    const report = await runReplay({ fixtures: loadFixtures().slice(0, 3), runner: null, mode: "no-credentials" });
    expect(report.jevFailures).toBe(3);
    expect(report.jevMetrics).toBeNull();
    expect(report.pipeline.autoMergeCount).toBe(0);
  });

  test("tie collapse warns when probabilities pile onto one value", async () => {
    const flat = (await import("@goodhunch/core")).createStubJevRunner((request) => {
      const answers: Record<string, unknown> = {};
      for (const [name, q] of Object.entries(request.questions)) {
        if (q.type === "noul") answers[name] = { type: "noul", noul: 0.5 };
      }
      return { model: "flat", answers, usage: { input_tokens: 10, output_tokens: 0 } } as never;
    });
    const report = await runReplay({ fixtures: loadFixtures(), runner: flat, mode: "test" });
    expect(report.jevMetrics?.tieCollapse.warning).toBe(true);
    expect(renderReplayMarkdown(report)).toContain("WARNING");
  });

  test("rejects malformed manifests", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-fixtures-"));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ fixtures: [{ id: "x" }] }));
    expect(() => loadFixtures(dir)).toThrow("malformed");
  });
});

describe("deterministic output", () => {
  test("escapes untrusted diff text into code spans and workflow commands", async () => {
    const evil = fileDiff("node_modules/a/index.js", [], ["eval(`x` | <img src=x onerror=alert(1)>)\n"]);
    const report = await runGate({ diffs: [evil], runner: null, mode: "test" });
    const md = renderMarkdownSummary(report);
    expect(md).toContain("SC006 dynamic-execution");
    expect(md).not.toContain("`x`");
    expect(md).toContain("\\|");
    const annotations = renderAnnotations(report);
    expect(annotations[0]).toStartWith("::error file=node_modules/a/index.js,line=1,title=SC006 dynamic-execution::");
    expect(annotations.at(-1)).toStartWith("::error title=supply-chain block-and-escalate::Auto-merge paused.");
    for (const line of annotations) expect(line).not.toContain("\n");
  });

  test("a clean auto-merge emits no annotations", async () => {
    const report = await runGate({
      diffs: [readFileSync(fixturePath("npm-patch-ms", "pr.diff"), "utf8")],
      packageDiffs: [readFileSync(fixturePath("npm-patch-ms", "package.diff"), "utf8")],
      runner: createHeuristicStubRunner(),
      mode: "stub",
      blobs: loadFixtures().find((f) => f.id === "npm-patch-ms")?.blobs ?? null,
    });
    expect(report.decision).toBe("auto-merge-safe");
    expect(renderAnnotations(report)).toEqual([]);
  });
});

describe("cli", () => {
  test("gate --stub exits 0 for a routine bump and 2 for a backdoor", async () => {
    const ok = captureIo();
    expect(await main(["gate", "--stub", ...trees("npm-patch-ms"), "--diff", fixturePath("npm-patch-ms", "pr.diff"), "--package-diff", fixturePath("npm-patch-ms", "package.diff")], ok)).toBe(0);
    const missing = captureIo();
    expect(await main(["gate", "--stub", ...trees("npm-patch-ms"), "--diff", fixturePath("npm-patch-ms", "pr.diff")], missing)).toBe(1);
    expect(JSON.parse(missing.out.join("")).reasons).toContain("deterministic:review:SC020");
    expect(JSON.parse(ok.out.join("")).decision).toBe("auto-merge-safe");

    const bad = captureIo();
    expect(await main(["gate", "--stub", ...trees("postinstall-exfil"), "--diff", fixturePath("postinstall-exfil", "pr.diff"), "--package-diff", fixturePath("postinstall-exfil", "package.diff")], bad)).toBe(2);
  });

  test("gate without credentials fails closed with exit 1", async () => {
    const io = captureIo();
    expect(await main(["gate", "--diff", fixturePath("npm-patch-ms", "pr.diff")], io)).toBe(1);
    const report = JSON.parse(io.out.join(""));
    expect(report.mode).toBe("no-credentials");
    expect(report.jev.status).toBe("failed-closed");
  });

  test("gate writes JSON, appends the step summary, and prints annotations in Actions", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-cli-"));
    const summary = join(dir, "summary.md");
    const json = join(dir, "report.json");
    const io = captureIo({ GITHUB_ACTIONS: "true", GITHUB_STEP_SUMMARY: summary });
    const code = await main(["gate", "--stub", "--xray", ...trees("action-tag-unpinned"), "--diff", fixturePath("action-tag-unpinned", "pr.diff"), "--json", json], io);
    expect(code).toBe(2);
    expect(JSON.parse(readFileSync(json, "utf8")).xray.status).toBe("ok");
    expect(readFileSync(summary, "utf8")).toContain("## supply-chain blocked this bump");
    expect(io.out.join("")).toContain("## Supply-chain gate `block-and-escalate`");
    expect(io.out[0]).toStartWith("::error file=.github/workflows/ci.yml");
  });

  test("gate reads a diff from stdin", async () => {
    const io = captureIo({}, readFileSync(fixturePath("pull-request-target", "pr.diff"), "utf8"));
    expect(await main(["gate", "--stub", "--diff", "-"], io)).toBe(2);
  });

  test("a PR title of --help cannot short-circuit the gate", async () => {
    const io = captureIo();
    const code = await main(["gate", "--stub", "--diff", fixturePath("action-tag-unpinned", "pr.diff"), "--title=--help"], io);
    expect(code).toBe(2);
    expect(await main(["gate", "--stub", "--diff", fixturePath("action-tag-unpinned", "pr.diff"), "--title", "--help"], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["gate", "--help"], captureIo())).toBe(0);
  });

  test("replay markdown escapes fixture ids", async () => {
    const report = await runReplay({ fixtures: loadFixtures().slice(0, 1), runner: createHeuristicStubRunner(), mode: "stub" });
    const md = renderReplayMarkdown({ ...report, samples: [{ ...report.samples[0]!, id: "a|b`c" }] });
    expect(md).toContain("`a\\|b'c`");
  });

  test("usage errors exit 64", async () => {
    expect(await main(["gate"], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["gate", "--live", "--diff", fixturePath("npm-patch-ms", "pr.diff")], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["gate", "--stub", "--live", "--diff", "x"], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["gate", "--bogus"], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["gate", "--stub", "--low", "0.9", "--high", "0.1", "--diff", "x"], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["replay"], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["smoke"], captureIo())).toBe(USAGE_EXIT);
    expect(await main(["nope"], captureIo())).toBe(USAGE_EXIT);
  });

  test("bumps prints exact lockfile versions for npm diff", async () => {
    const io = captureIo();
    expect(await main(["bumps", "--diff", fixturePath("renovate-lock-maintenance", "pr.diff")], io)).toBe(0);
    expect(io.out.join("")).toBe(
      "nanoid@3.3.18 nanoid@3.3.20 sha512-DTg4MJbGMWkfi6VZFdNt2/caMbQy4Ou+Op/hJQvGEWcnVfoA1QA+xzRKAzw9jD6+GVOOeYr/mIcuDSdug6F6+w== sha512-uKdg2G3GNCKQn9byYOpxbGqrT2fGO5KRt5J/8b3pok8rT6qxGWF6hxMyJiEYtAf+FVyYuD9hRaDqX5uPFYJ4ZQ==\n" +
        "picocolors@1.1.0 picocolors@1.1.1 sha512-TQ92mBOW0l3LeMeyLV6mzy/kWr8lkd/hp3mTg7wYK7zJhuBStmGMBG0BdeDZS/dZx1IukaX6Bk11zcln25o1Aw== sha512-xceH2snhtb5M9liqDsmEw56le376mTZkEX/jEb/RxNFyegNul7eNslCXP9FDj/Lcu0X8KEyMceP2ntpaHrDEVA==\n",
    );
    const multi = captureIo();
    const multiHash = fileDiff(
      "package-lock.json",
      ['    "node_modules/ms": {', '      "version": "2.1.2",', '      "integrity": "sha1-AAAA sha512-BBBB"'],
      ['    "node_modules/ms": {', '      "version": "2.1.3",', '      "integrity": "sha512-CCCC"'],
    );
    expect(await main(["bumps", "--diff", "-"], { ...multi, stdin: () => multiHash })).toBe(0);
    expect(multi.out.join("")).toBe("ms@2.1.2 ms@2.1.3 sha1-AAAA,sha512-BBBB sha512-CCCC\n");
    const limited = captureIo();
    expect(await main(["bumps", "--limit", "1", "--diff", fixturePath("renovate-lock-maintenance", "pr.diff")], limited)).toBe(3);
    expect(limited.out.join("")).toStartWith("nanoid@3.3.18 nanoid@3.3.20 sha512-");
  });

  test("gate --incomplete pauses an otherwise clean bump", async () => {
    const io = captureIo();
    const args = [
      "gate",
      "--stub",
      "--incomplete",
      "npm-diff",
      "--diff",
      fixturePath("npm-patch-ms", "pr.diff"),
      "--package-diff",
      fixturePath("npm-patch-ms", "package.diff"),
    ];
    expect(await main(args, io)).toBe(1);
    expect(JSON.parse(io.out.join("")).reasons).toContain("input:incomplete:npm-diff");
  });

  test("replay --stub --markdown prints the metrics table", async () => {
    const io = captureIo();
    expect(await main(["replay", "--stub", "--markdown"], io)).toBe(0);
    expect(io.out.join("")).toContain("| Expected decision matches | 14 of 14 |");
  });
});

describe("fixture trees", () => {
  test("every committed pr.diff is the full-index diff of its before and after trees", () => {
    for (const fixture of loadFixtures()) {
      expect([fixture.id, buildFixtureDiff(join(DEFAULT_FIXTURE_DIR, fixture.id))]).toEqual([fixture.id, fixture.diffTexts[0] ?? ""]);
    }
  });
});
