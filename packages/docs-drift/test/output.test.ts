import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubJevRunner } from "@goodhunch/core";
import { writeVisualArtifacts } from "../src/artifacts.ts";
import { main } from "../src/cli.ts";
import { annotatePng, overlayBoxes, renderSvgOverlay } from "../src/overlay.ts";
import { runDocsDrift, type DocsDriftReport } from "../src/pipeline.ts";
import { Canvas, decodePng, encodePng } from "../src/png.ts";
import { caseSamples, formatReplay, loadFixtureCase, loadFixtureCases, runReplay } from "../src/replay.ts";
import { renderAnnotations, renderMarkdown } from "../src/report.ts";
import { createDocsDriftStubRunner } from "../src/stub.ts";
import { evaluateVisualDrift, type VisualDriftResult } from "../src/visual-drift.ts";
import { CASES } from "./helpers.ts";

const thresholds = { low: 0.3, high: 0.7 };

async function stubVisual(id: string, imagePath: string): Promise<{ result: VisualDriftResult; fresh: Uint8Array }> {
  const fixture = loadFixtureCase(join(CASES, id));
  const fresh = fixture.fresh!.readBytes(imagePath)!;
  const result = await evaluateVisualDrift(
    { doc: "docs/x.md", line: 3, imagePath, stored: fixture.repo.readBytes(imagePath)!, fresh },
    { runner: createDocsDriftStubRunner(), thresholds },
  );
  return { result, fresh };
}

async function stubReport(id: string): Promise<DocsDriftReport> {
  const fixture = loadFixtureCase(join(CASES, id));
  return runDocsDrift({
    diff: fixture.diff,
    repo: fixture.repo,
    mode: "stub",
    runner: createDocsDriftStubRunner(),
    ...(fixture.fresh ? { freshCaptures: (p: string) => fixture.fresh!.readBytes(p) } : {}),
  });
}

describe("overlays", () => {
  test("SVG embeds the fresh capture and draws boxes at the fractional coordinates", async () => {
    const { result, fresh } = await stubVisual("lantern-region-truncated", "docs/img/deploy-form.png");
    const svg = renderSvgOverlay(fresh, result, { caption: "mode stub <test>" });
    expect(svg).toContain(`href="data:image/png;base64,${Buffer.from(fresh).toString("base64")}"`);
    expect(svg).toContain('width="480" height="330"');
    const truncated = result.checks!.find((c) => c.key === "truncated_text")!;
    const x = Math.round(truncated.box!.left * 480) - 3;
    expect(svg).toContain(`<rect x="${x}" `);
    expect(svg).toContain("FLAG Truncated text p 0.79");
    expect(svg).toContain("mode stub &lt;test&gt;");
    expect(svg).not.toContain("<test>");
  });

  test("overlay boxes omit pixel-diff clutter when model boxes exist, and deduplicate overlaps", async () => {
    const { result } = await stubVisual("beacon-muted-contrast", "docs/img/status.png");
    expect(overlayBoxes(result).map((b) => b.kind)).toEqual(["flag"]);
    const withDiff = overlayBoxes(result, { includePixelDiff: true }).map((b) => b.kind);
    expect(withDiff.filter((k) => k === "pixel-diff").length).toBe(result.deterministic.pixelDiff!.regions.length);
    expect(withDiff.filter((k) => k !== "pixel-diff")).toEqual(["flag"]);
  });

  test("overlay boxes suppress secondary uncertain boxes and overlapping same-band duplicates", () => {
    const synthetic = {
      imagePath: "docs/img/overview.png",
      status: "scored",
      decision: { band: "flag", probability: 1, reason: "flag", escalatedDueToFailure: false },
      probability: 1,
      deterministic: { pixelDiff: { regions: [{ box: { top: 0.1, left: 0.1, bottom: 0.2, right: 0.2 }, changedPixels: 50 }] } },
      checks: [
        { key: "layout_shift", probability: 1.0, box: { top: 0.1, left: 0.25, bottom: 0.45, right: 0.95 }, boxConfidence: 0.18, decision: { band: "flag" } },
        { key: "changed_label", probability: 0.97, box: { top: 0.11, left: 0.26, bottom: 0.44, right: 0.94 }, boxConfidence: 0.25, decision: { band: "flag" } },
        { key: "contrast_regression", probability: 0.44, box: { top: 0.12, left: 0.25, bottom: 0.4, right: 0.95 }, boxConfidence: 0.06, decision: { band: "uncertain" } },
      ],
    } as unknown as VisualDriftResult;
    const boxes = overlayBoxes(synthetic);
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.kind).toBe("flag");
    expect(boxes[0]!.label).toBe("Layout shift p 1.00");
    expect(overlayBoxes(synthetic, { includeUncertain: true }).map((b) => b.kind)).toEqual(["uncertain", "flag"]);
  });

  test("coarse model boxes snap cleanly to overlapping deterministic pixel-diff regions", () => {
    const synthetic = {
      imagePath: "docs/img/cluster-settings.png",
      status: "scored",
      decision: { band: "flag", probability: 0.99, reason: "flag", escalatedDueToFailure: false },
      probability: 0.99,
      deterministic: {
        pixelDiff: {
          regions: [
            { box: { top: 0.608, left: 0.688, bottom: 0.672, right: 0.945 }, changedPixels: 5671 },
            { box: { top: 0.608, left: 0.669, bottom: 0.672, right: 0.677 }, changedPixels: 61 },
          ],
        },
      },
      checks: [
        { key: "changed_label", probability: 0.99, box: { top: 0.595, left: 0.697, bottom: 0.673, right: 0.832 }, boxConfidence: 0.32, decision: { band: "flag" } },
      ],
    } as unknown as VisualDriftResult;
    const boxes = overlayBoxes(synthetic);
    expect(boxes).toHaveLength(1);
    expect(boxes[0]!.box).toEqual({ top: 0.608, left: 0.688, bottom: 0.672, right: 0.945 });
  });

  test("annotated PNG keeps the capture size and burns in red box edges", async () => {
    const { result, fresh } = await stubVisual("lantern-region-truncated", "docs/img/deploy-form.png");
    const out = decodePng(annotatePng(fresh, result));
    expect([out.width, out.height]).toEqual([480, 300]);
    const box = result.checks!.find((c) => c.key === "truncated_text")!.box!;
    const x = Math.round(box.left * 480) - 3;
    const y = Math.round(((box.top + box.bottom) / 2) * 300);
    const i = (y * 480 + x) * 4;
    expect([out.data[i], out.data[i + 1], out.data[i + 2]]).toEqual([0xe5, 0x13, 0x2b]);
  });

  test("a truncated PNG becomes invalid-image and failed annotation does not abort", async () => {
    const good = encodePng(new Canvas(4, 4));
    const result = await evaluateVisualDrift(
      { doc: "d.md", line: 1, imagePath: "a.png", stored: good, fresh: good.subarray(0, 12) },
      { runner: createDocsDriftStubRunner(), thresholds },
    );
    expect(result.status).toBe("invalid-image");

    const fixture = loadFixtureCase(join(CASES, "lantern-settings-label"));
    const scored = await evaluateVisualDrift(
      { doc: "d.md", line: 1, imagePath: "docs/img/settings.png", stored: fixture.repo.readBytes("docs/img/settings.png")!, fresh: fixture.fresh!.readBytes("docs/img/settings.png")! },
      { runner: createDocsDriftStubRunner(), thresholds },
    );
    const dir = mkdtempSync(join(tmpdir(), "docs-drift-output-"));
    const logs: string[] = [];
    // A 1-bit grayscale PNG header: valid size, unsupported by the decoder.
    const oneBit = new Uint8Array(good);
    oneBit[24] = 1;
    oneBit[25] = 0;
    const written = writeVisualArtifacts([scored], () => oneBit, dir, { png: true, log: (m) => logs.push(m) });
    expect(written[0]!.png).toBeNull();
    expect(existsSync(written[0]!.svg)).toBe(true);
    expect(logs[0]).toContain("annotated PNG skipped");
    rmSync(dir, { recursive: true, force: true });
  });

  test("a failed PNG write does not report a path", async () => {
    const fixture = loadFixtureCase(join(CASES, "lantern-settings-label"));
    const p = "docs/img/settings.png";
    const result = await evaluateVisualDrift(
      { doc: "d.md", line: 1, imagePath: p, stored: fixture.repo.readBytes(p)!, fresh: fixture.fresh!.readBytes(p)! },
      { runner: createDocsDriftStubRunner(), thresholds },
    );
    const dir = mkdtempSync(join(tmpdir(), "docs-drift-png-write-"));
    mkdirSync(join(dir, "docs__img__settings.annotated.png"));
    const written = writeVisualArtifacts([result], () => fixture.fresh!.readBytes(p), dir, { png: true, log: () => {} });
    expect(written[0]!.png).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("template output", () => {
  test("Markdown is deterministic and free of generated prose markers", async () => {
    const a = renderMarkdown(await stubReport("quarry-flag-rename"));
    const b = renderMarkdown(await stubReport("quarry-flag-rename"));
    expect(a).toBe(b);
    expect(a).toContain("- [ ] ERROR `README.md:14` documents removed flag `--out-dir`");
    expect(a).toContain("`README.md` Jev skipped · deterministic error already reported");
    expect(a).not.toMatch(/[—;]/);
  });

  test("Markdown lists screenshot results with overlay links and the cost lines", async () => {
    const md = renderMarkdown(await stubReport("lantern-settings-label"), { overlays: { "docs/img/settings.png": "o/settings.svg" } });
    expect(md).toContain("### Screenshot drift");
    expect(md).toContain("[overlay](o/settings.svg)");
    expect(md).toContain("- Jev calls 3 · with reported usage 0");
  });

  test("annotations escape workflow command syntax", async () => {
    const lines = renderAnnotations(await stubReport("lantern-image-moved"));
    expect(lines).toEqual([
      "::error file=docs/ui.md,line=5,title=docs-drift::image img/old-dashboard.png not found (renamed to docs/assets/dashboard.png in this PR)",
    ]);
  });

  test("deterministic-only mode lists candidates for review without calling Jev", async () => {
    const fixture = loadFixtureCase(join(CASES, "lantern-settings-label"));
    const report = await runDocsDrift({
      diff: fixture.diff,
      repo: fixture.repo,
      mode: "deterministic-only",
      freshCaptures: (p) => fixture.fresh!.readBytes(p),
    });
    expect(report.cost.calls).toBe(0);
    expect(report.text.map((t) => [t.doc, t.status, t.decision.band])).toEqual([["docs/settings.md", "skipped", "uncertain"]]);
    expect(report.visualSkipped).toEqual([
      expect.objectContaining({ imagePath: "docs/img/settings.png", reason: "jev-not-run" }),
    ]);
    expect(renderMarkdown(report)).toContain("not scored · jev-not-run");
  });

  test("URLs in untrusted messages render as code, never as links", () => {
    const report = {
      mode: "live",
      models: [],
      thresholds: { low: 0.3, high: 0.7 },
      summary: { deterministicErrors: 0, deterministicNotices: 0, flagged: 0, uncertain: 0, clear: 0, failedOpen: 1, candidates: 0, docsScanned: 1, screenshotPairs: 0 },
      deterministic: { findings: [], candidates: [] },
      text: [],
      textSkipped: [],
      visual: [],
      visualSkipped: [],
      log: ["text docs/a.md failed open: see https://evil.example/x"],
      cost: { calls: 0, callsWithUsage: 0, reportedInputTokens: 0, reportedCostUsd: 0, xrayCalls: 0, xrayCostUsd: 0, projectedTextInputTokens: 0, projectedTextCostUsd: 0, usdPerMillionInputTokens: 0.042 },
    } as unknown as DocsDriftReport;
    const line = renderMarkdown(report).split("\n").find((l) => l.includes("evil.example"))!;
    expect(line).toBe("- `text docs/a.md failed open: see https://evil.example/x`");
  });
});

describe("shadow replay", () => {
  test("stub replay over the fixture dataset reports metrics, tie collapse, and cost honestly", async () => {
    const result = await runReplay(loadFixtureCases(CASES), { runner: createDocsDriftStubRunner(), mode: "stub", thresholds });
    expect(result.cases).toBe(13);
    expect(result.models).toEqual(["stub-heuristic"]);
    expect(result.text.metrics.total).toBe(21);
    expect(result.visual.metrics.total).toBe(5);
    expect(result.text.metrics.recallOutsideClear).toBe(1);
    expect(result.visual.metrics.recallOutsideClear).toBe(1);
    expect(result.text.modelTieCollapse.totalCount).toBe(result.text.modelScored);
    expect(result.failedOpen).toBe(0);
    expect(result.cost.callsWithUsage).toBe(0);
    expect(result.cost.reportedCostUsd).toBe(0);
    expect(result.cost.projectedTextInputTokens).toBeGreaterThan(0);
    const sources = new Set(result.samples.map((s) => s.source));
    expect(sources).toEqual(new Set(["deterministic", "model", "not-candidate", "unchanged"]));
    const text = formatReplay(result);
    expect(text).toContain("recall outside clear 100.0%");
    expect(text).toContain("not from Jev");
  });

  test("Jev failures count as failed open, not as silent clears", async () => {
    const { createStubJevRunner } = await import("@goodhunch/core");
    const failing = createStubJevRunner(() => {
      throw new Error("down");
    });
    const result = await runReplay([loadFixtureCase(join(CASES, "beacon-port-default"))], { runner: failing, mode: "stub", thresholds });
    expect(result.failedOpen).toBe(2);
    expect(result.samples.every((s) => s.source === "failed-open")).toBe(true);
  });

  test("replay rejects low = 0 because unscored docs carry probability 0", async () => {
    const failing = createStubJevRunner(() => {
      throw new Error("down");
    });
    await expect(
      runReplay([loadFixtureCase(join(CASES, "beacon-port-default"))], { runner: failing, mode: "stub", thresholds: { low: 0, high: 0.7 } }),
    ).rejects.toThrow(/low must be greater than 0/);
  });

  test("replay refuses a labeled screenshot pair that is not a valid image", async () => {
    const fixture = loadFixtureCase(join(CASES, "beacon-muted-contrast"));
    const report = { thresholds, deterministic: { findings: [] }, text: [], visual: [{ imagePath: "docs/img/status.png", status: "invalid-image" }] };
    expect(() => caseSamples(fixture, report as never)).toThrow(/not a valid image/);
  });
});

describe("cli", () => {
  let dir: string;
  let savedKey: string | undefined;
  const writeStderr = process.stderr.write.bind(process.stderr);
  beforeAll(() => {
    process.stderr.write = (() => true) as typeof process.stderr.write;
    dir = mkdtempSync(join(tmpdir(), "docs-drift-cli-"));
    savedKey = process.env.TYPESAFE_API_KEY;
    delete process.env.TYPESAFE_API_KEY;
  });
  afterAll(() => {
    process.stderr.write = writeStderr;
    rmSync(dir, { recursive: true, force: true });
    if (savedKey !== undefined) process.env.TYPESAFE_API_KEY = savedKey;
  });

  test("refuses to run live without TYPESAFE_API_KEY instead of faking output", async () => {
    const c = join(CASES, "beacon-port-default");
    expect(await main(["check", "--repo", join(c, "repo"), "--diff", join(c, "pr.diff")])).toBe(2);
    expect(await main(["smoke"])).toBe(2);
    expect(await main(["replay"])).toBe(2);
  });

  test("check --stub writes JSON, Markdown, and overlays, and honors --fail-on", async () => {
    const c = join(CASES, "lantern-settings-label");
    const args = [
      "check",
      "--repo", join(c, "repo"),
      "--diff", join(c, "pr.diff"),
      "--fresh", join(c, "fresh"),
      "--stub",
      "--json", join(dir, "report.json"),
      "--markdown", join(dir, "report.md"),
      "--overlays", join(dir, "overlays"),
      "--png",
    ];
    expect(await main(args)).toBe(0);
    expect(await main([...args, "--fail-on", "flag"])).toBe(1);
    const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8")) as DocsDriftReport;
    expect(report.mode).toBe("stub");
    expect(report.summary.flagged).toBe(2);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain("[overlay](overlays/docs__img__settings.overlay.svg)");
    expect(existsSync(join(dir, "overlays", "docs__img__settings.annotated.png"))).toBe(true);
  });

  test("rejects bad thresholds and unknown commands", async () => {
    expect(await main(["replay", "--stub", "--low", "0.9", "--high", "0.2"])).toBe(2);
    expect(await main(["bogus"])).toBe(2);
  });
});
