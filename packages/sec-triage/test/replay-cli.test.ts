import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubJevRunner } from "@goodhunch/core";
import { main } from "../src/cli.ts";
import { DEFAULT_FIXTURES_DIR, formatReplay, loadManifest, runReplay } from "../src/replay.ts";
import { createFactsStubRunner, stubAnswer } from "../src/stub.ts";
import { FIXTURES, PAIRED_ABSENCE_REPORT } from "./helpers.ts";

function capture() {
  let stdout = "";
  let stderr = "";
  return {
    io: { stdout: (t: string) => void (stdout += t), stderr: (t: string) => void (stderr += t) },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
  };
}

describe("fixture manifest", () => {
  test("mixes genuine, out-of-scope, and slop reports", () => {
    const manifest = loadManifest(DEFAULT_FIXTURES_DIR);
    const categories = new Set(manifest.reports.map((r) => r.category));
    expect(categories).toEqual(new Set(["genuine", "out-of-scope", "slop"]));
    expect(manifest.reports.length).toBeGreaterThanOrEqual(12);
  });
});

describe("shadow replay", () => {
  test("stub replay keeps every genuine report out of the reporter lane", async () => {
    const summary = await runReplay({ fixturesDir: DEFAULT_FIXTURES_DIR, runner: createFactsStubRunner(), mode: "stub" });
    expect(summary.endToEnd.genuineSentToReporter).toBe(0);
    expect(summary.endToEnd.recallOutsideRequestRepro).toBe(1);
    expect(summary.shadow?.recallOutsideClear).toBe(1);
    expect(summary.endToEnd.shortCircuited).toBe(0);
    expect(summary.cost.tokenSource).toBe("stub-estimate");
    expect(summary.cost.costPer1000Reports).toBeGreaterThan(0);
    const text = formatReplay(summary);
    expect(text).toContain("recall outside clear");
    expect(text).toContain("tie collapse");
    expect(text).toContain("per 1,000 reports");
    expect(text).toContain("stub mode answers come from text rules");
  });

  test("a Jev outage escalates every Jev-routed report and nothing reaches the reporter lane by default", async () => {
    const runner = createStubJevRunner(() => {
      throw new Error("timeout");
    });
    const summary = await runReplay({ fixturesDir: DEFAULT_FIXTURES_DIR, runner, mode: "stub" });
    expect(summary.endToEnd.failClosed).toBe(summary.total - summary.endToEnd.shortCircuited);
    expect(summary.endToEnd.genuineSentToReporter).toBe(0);
    expect(summary.shadow).toBeNull();
  });

  test("flags tie collapse when Jev returns the same answer for everything", async () => {
    const constant = createStubJevRunner((req) => {
      const answers: Record<string, unknown> = {};
      // Every window shows the claimed code, and every other answer sits at 0.5.
      for (const name of Object.keys(req.questions)) answers[name] = { type: "noul", noul: name === "shown" || name === "defines" ? 0.9 : 0.5 };
      return { model: "jev-1.14.0", answers: answers as never, usage: { input_tokens: 100, output_tokens: 0 } };
    });
    const summary = await runReplay({ fixturesDir: DEFAULT_FIXTURES_DIR, runner: constant, mode: "stub" });
    expect(summary.shadow?.tieCollapse.warning).toBe(true);
    expect(formatReplay(summary)).toContain("WARNING");
  });
});

describe("cli", () => {
  test("refuses live mode without TYPESAFE_API_KEY instead of falling back to the stub", async () => {
    const c = capture();
    const code = await main(["replay"], {}, c.io);
    expect(code).toBe(2);
    expect(c.stderr).toContain("TYPESAFE_API_KEY is not set");
    expect(c.stdout).toBe("");
  });

  test("smoke refuses --stub", async () => {
    const c = capture();
    expect(await main(["smoke", "--stub"], { TYPESAFE_API_KEY: "x" }, c.io)).toBe(2);
    expect(c.stderr).toContain("live API");
  });

  test("triage --stub writes JSON and Markdown outputs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sec-triage-cli-"));
    writeFileSync(join(dir, "report.md"), PAIRED_ABSENCE_REPORT);
    const c = capture();
    const code = await main(
      [
        "triage",
        join(dir, "report.md"),
        "--repo",
        join(DEFAULT_FIXTURES_DIR, "repo"),
        "--stub",
        "--out",
        join(dir, "triage.json"),
        "--template-out",
        join(dir, "reply.md"),
        "--format",
        "summary",
      ],
      {},
      c.io,
    );
    expect(code).toBe(0);
    expect(c.stdout).toContain("lane=request-repro-template");
    const json = JSON.parse(readFileSync(join(dir, "triage.json"), "utf8"));
    expect(json.result.schemaVersion).toBe(2);
    expect(json.result.mode).toBe("stub");
    expect(json.template.audience).toBe("reporter");
    expect(readFileSync(join(dir, "reply.md"), "utf8")).toContain("`writeSafeHeader` was not found");
  });

  test("rejects bad thresholds", async () => {
    const c = capture();
    expect(await main(["replay", "--stub", "--low", "0.9", "--high", "0.1"], {}, c.io)).toBe(2);
    expect(await main(["replay", "--stub", "--low", "abc"], {}, c.io)).toBe(2);
  });

  test("runs as a subprocess", () => {
    const proc = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli.ts"), "replay", "--stub", "--format", "summary"], {
      env: { ...process.env, TYPESAFE_API_KEY: "" },
    });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toContain("Shadow calibration");
  });
});

describe("the CLI exits non-zero after a fail-closed triage", () => {
  test("exit code 3 with output written", async () => {
    let stdout = "";
    const code = await main(
      ["triage", join(FIXTURES, "reports", "01-static-path-traversal.md"), "--repo", join(FIXTURES, "repo"), "--format", "summary"],
      { TYPESAFE_API_KEY: "test-key", TYPESAFE_BASE_URL: "http://127.0.0.1:9" },
      { stdout: (t) => void (stdout += t), stderr: () => undefined },
    );
    expect(code).toBe(3);
    expect(stdout).toContain("decidedBy=fail-closed");
  });
});

describe("replay cost reflects usage coverage", () => {
  test("an outage reports cost as unavailable", async () => {
    const runner = createStubJevRunner(() => {
      throw new Error("down");
    });
    const summary = await runReplay({ fixturesDir: DEFAULT_FIXTURES_DIR, runner, mode: "live" });
    expect(summary.cost.meteredCalls).toBe(0);
    expect(summary.cost.costPer1000Reports).toBeNull();
  });
});

describe("metered calls count usage even on malformed answers", () => {
  test("coverage matches the token total", async () => {
    const runner = createStubJevRunner((req) => ({ ...stubAnswer(req), answers: {} as never }));
    const summary = await runReplay({ fixturesDir: DEFAULT_FIXTURES_DIR, runner, mode: "live" });
    expect(summary.endToEnd.failClosed).toBe(12);
    expect(summary.cost.meteredCalls).toBe(summary.cost.jevCalls);
    expect(summary.cost.totalInputTokens).toBeGreaterThan(0);
  });
});
