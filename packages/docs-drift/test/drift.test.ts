import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createStubJevRunner } from "@goodhunch/core";
import { Image } from "@typesafe-ai/sdk";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { Canvas, encodePng } from "../src/png.ts";
import { loadFixtureCase } from "../src/replay.ts";
import { createDocsDriftStubRunner } from "../src/stub.ts";
import { evaluateTextDrift, TEXT_MODEL, type TextDriftInput } from "../src/text-drift.ts";
import { buildBoxRequest, evaluateVisualDrift, readImageSize, VISUAL_MODEL, type VisualDriftInput } from "../src/visual-drift.ts";
import { CASES, noulAnswers, recordingRunner } from "./helpers.ts";

const thresholds = { low: 0.3, high: 0.7 };

function textInput(id: string, doc: string): TextDriftInput {
  const fixture = loadFixtureCase(join(CASES, id));
  const analysis = analyzeDeterministic(fixture.diff, fixture.repo);
  const candidate = analysis.candidates.find((c) => c.path === doc);
  if (candidate === undefined) throw new Error(`${id} has no candidate ${doc}`);
  return {
    docPath: doc,
    docContent: fixture.repo.readText(doc)!,
    factChecks: candidate.factChecks,
    signals: candidate.reasons,
  };
}

function visualInput(id: string, imagePath: string, doc: string): VisualDriftInput {
  const fixture = loadFixtureCase(join(CASES, id));
  return { doc, line: 1, imagePath, stored: fixture.repo.readBytes(imagePath)!, fresh: fixture.fresh!.readBytes(imagePath)! };
}

describe("text drift rubric", () => {
  test("sends one atomic fact-section request per doc on jev-1.14.0 without raw diffs", async () => {
    const { runner, calls } = recordingRunner((req) => {
      const probs: Record<string, number> = {};
      for (const key of Object.keys(req.questions)) {
        probs[key] = key.endsWith("__uses_old_command") ? 0.81 : 0.12;
      }
      return noulAnswers(probs);
    });
    const result = await evaluateTextDrift(textInput("lantern-agents-scripts", "AGENTS.md"), { runner, thresholds });
    expect(calls).toHaveLength(1);
    const request = calls[0]!.request;
    expect(request.model).toBe(TEXT_MODEL);
    for (const q of Object.values(request.questions)) {
      expect(q.type).toBe("noul");
      if (q.type === "noul") {
        expect(q.criteria).toBeTruthy();
      }
    }
    const state = request.state as { doc_path: string; items: Record<string, { doc_section: string; change: Record<string, unknown> }> };
    expect(state.doc_path).toBe("AGENTS.md");
    expect("pr_diff" in state).toBe(false);
    expect(state.items.c0!.doc_section).toContain("npm run lint");
    expect(state.items.c0!.change.kind).toBe("script_or_command_changed");
    expect(result.status).toBe("scored");
    expect(result.topCheck).toBe("script_or_command_changed");
    expect(result.probability).toBe(0.81);
    expect(result.decision.band).toBe("flag");
    expect(result.meta?.estimatedCostUsd).toBeCloseTo(0.000042, 9);
  });

  test("routes into the uncertain band between thresholds", async () => {
    const { runner } = recordingRunner((req) => {
      const probs: Record<string, number> = {};
      for (const key of Object.keys(req.questions)) probs[key] = 0.5;
      return noulAnswers(probs);
    });
    const result = await evaluateTextDrift(textInput("beacon-port-default", "docs/metrics.md"), { runner, thresholds });
    expect(result.decision.band).toBe("uncertain");
  });

  test("fails open on a Jev error and logs the reason", async () => {
    const logs: string[] = [];
    const { runner } = recordingRunner(() => {
      throw new Error("upstream timeout");
    });
    const result = await evaluateTextDrift(textInput("beacon-port-default", "README.md"), {
      runner,
      thresholds,
      log: (m) => logs.push(m),
    });
    expect(result.status).toBe("failed");
    expect(result.decision.band).toBe("clear");
    expect(result.decision.reason).toContain("failed open");
    expect(result.error).toBe("upstream timeout");
    expect(logs).toEqual(["text README.md: Jev check failed open (upstream timeout)"]);
  });

  test("treats an out-of-range probability as a failure instead of routing it", async () => {
    const { runner } = recordingRunner((req) => {
      const probs: Record<string, number> = {};
      for (const key of Object.keys(req.questions)) probs[key] = 1.7;
      return noulAnswers(probs);
    });
    const result = await evaluateTextDrift(textInput("beacon-port-default", "README.md"), { runner, thresholds });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("invalid probability for c0__states_old_default");
  });

  test("xray ablates doc sections and ranks the section that moved the probability", async () => {
    const runner = createDocsDriftStubRunner();
    const result = await evaluateTextDrift(textInput("beacon-port-default", "README.md"), { runner, thresholds, xray: true });
    expect(result.decision.band).toBe("flag");
    expect(result.xray?.ok).toBe(true);
    if (result.xray?.ok !== true) return;
    expect(result.xray.check).toBe("default_changed");
    expect(result.xray.sections[0]!.section).toBe("README.md#configuration");
    expect(result.xray.sections[0]!.delta!).toBeGreaterThan(0.3);
    expect(result.xray.calls).toBe(4);
  });

  test("xray failure fails open without hiding the main result", async () => {
    let n = 0;
    const { runner } = recordingRunner((req) => {
      n += 1;
      if (n > 1) throw new Error("rate limited");
      const probs: Record<string, number> = {};
      for (const key of Object.keys(req.questions)) probs[key] = 0.9;
      return noulAnswers(probs);
    });
    const result = await evaluateTextDrift(textInput("beacon-port-default", "README.md"), { runner, thresholds, xray: true });
    expect(result.decision.band).toBe("flag");
    expect(result.xray).toEqual({ ok: false, check: "default_changed", error: "Baseline Jev evaluation failed: rate limited" });
  });

  test("partial xray failures are logged and shown, and xray cost is reported separately", async () => {
    const { runDocsDrift } = await import("../src/pipeline.ts");
    const { renderMarkdown } = await import("../src/report.ts");
    const fixture = loadFixtureCase(join(CASES, "beacon-port-default"));
    let calls = 0;
    const runner = createStubJevRunner((req) => {
      calls += 1;
      if (calls === 3) throw new Error("ablation timeout");
      const answers: Record<string, { type: "noul"; noul: number }> = {};
      for (const key of Object.keys(req.questions)) answers[key] = { type: "noul", noul: 0.9 };
      return { model: "m", answers, usage: { input_tokens: 1000, output_tokens: 0 } } as never;
    });
    const report = await runDocsDrift({ diff: fixture.diff, repo: fixture.repo, mode: "stub", runner, xray: true, concurrency: 1 });
    expect(report.log.some((l) => l.includes("failed open (ablation timeout)"))).toBe(true);
    expect(renderMarkdown(report)).toContain("1 of 3 ablations failed open");
    const c = report.cost;
    expect(c.calls).toBe(2);
    expect(c.callsWithUsage).toBe(2);
    expect(c.reportedInputTokens).toBe(2000);
    expect(c.reportedCostUsd).toBeCloseTo(0.000084, 9);
    expect(c.xrayCalls).toBeGreaterThan(0);
    expect(c.xrayCostUsd).toBeGreaterThan(0);
  });
});

describe("visual drift", () => {
  test("skips Jev entirely for byte-identical and below-noise captures", async () => {
    const { runner, calls } = recordingRunner(() => noulAnswers({}));
    const identical = await evaluateVisualDrift(visualInput("tidepool-docs-identical", "docs/img/quickstart.png", "docs/guide.md"), { runner, thresholds });
    const noise = await evaluateVisualDrift(visualInput("lantern-capture-noise", "docs/img/overview.png", "docs/overview.md"), { runner, thresholds });
    expect(calls).toHaveLength(0);
    expect(identical.status).toBe("unchanged");
    expect(identical.decision.reason).toContain("byte-identical");
    expect(noise.status).toBe("unchanged");
    expect(noise.deterministic.identical).toBe(false);
    expect(noise.deterministic.pixelDiff!.changedPixels).toBe(4);
  });

  test("sends both images once with the Danger Zone header on jev-preview, then boxes only non-clear checks", async () => {
    const { runner, calls } = recordingRunner((request) => {
      if (Object.values(request.questions).some((q) => q.type === "box")) {
        return {
          model: "jev-preview",
          answers: { changed_label: { type: "box", box: { top: 0.7, bottom: 0.8, left: 0.3, right: 0.5 }, confidence: 0.66 } },
          usage: { input_tokens: 2000, output_tokens: 0 },
        } as never;
      }
      return noulAnswers({ layout_shift: 0.1, changed_label: 0.92, truncated_text: 0.05, contrast_regression: 0.02 }, "jev-preview");
    });
    const input = visualInput("lantern-settings-label", "docs/img/settings.png", "docs/settings.md");
    const result = await evaluateVisualDrift(input, { runner, thresholds });

    expect(calls).toHaveLength(2);
    const [checks, boxes] = calls;
    expect(checks!.request.model).toBe(VISUAL_MODEL);
    expect(checks!.options).toMatchObject({ enableImages: true });
    const state = checks!.request.state as unknown as { text: string; assets: Image[] };
    expect(state.assets).toHaveLength(2);
    expect(state.assets.every((a) => a instanceof Image)).toBe(true);
    expect(state.text).toContain(String(state.assets[0]));
    expect(state.text).toContain(String(state.assets[1]));
    expect(Object.keys(checks!.request.questions)).toEqual(["layout_shift", "changed_label", "truncated_text", "contrast_regression"]);

    expect(boxes!.request.model).toBe(VISUAL_MODEL);
    expect(boxes!.options).toMatchObject({ enableImages: true });
    expect(boxes!.request.state).toBeInstanceOf(Image);
    expect(Object.keys(boxes!.request.questions)).toEqual(["changed_label"]);
    const hint = boxes!.request.questions.changed_label!.instructions as Record<string, unknown>;
    expect(hint.check).toBe("changed_label");
    expect(Array.isArray(hint.changed_regions)).toBe(true);

    expect(result.status).toBe("scored");
    expect(result.decision.band).toBe("flag");
    const label = result.checks!.find((c) => c.key === "changed_label")!;
    expect(label.box).toEqual({ top: 0.7, bottom: 0.8, left: 0.3, right: 0.5 });
    expect(label.boxConfidence).toBe(0.66);
    expect(result.checks!.find((c) => c.key === "layout_shift")!.box).toBeNull();
  });

  test("a failed box call fails open and keeps the noul results", async () => {
    const logs: string[] = [];
    const { runner } = recordingRunner((request) => {
      if (Object.values(request.questions).some((q) => q.type === "box")) throw new Error("box unavailable");
      return noulAnswers({ layout_shift: 0.8, changed_label: 0.1, truncated_text: 0.1, contrast_regression: 0.1 });
    });
    const result = await evaluateVisualDrift(visualInput("lantern-settings-label", "docs/img/settings.png", "docs/settings.md"), {
      runner,
      thresholds,
      log: (m) => logs.push(m),
    });
    expect(result.decision.band).toBe("flag");
    expect(result.checks!.find((c) => c.key === "layout_shift")!.boxError).toBe("box unavailable");
    expect(logs[0]).toContain("box localization failed open");
  });

  test("a failed check call fails open with the error recorded", async () => {
    const { runner } = recordingRunner(() => {
      throw new Error("503");
    });
    const result = await evaluateVisualDrift(visualInput("beacon-muted-contrast", "docs/img/status.png", "docs/dashboard.md"), { runner, thresholds });
    expect(result.status).toBe("failed");
    expect(result.decision.band).toBe("clear");
    expect(result.decision.reason).toContain("failed open");
  });

  test("rejects files that are not PNG or JPEG without calling Jev", async () => {
    const { runner, calls } = recordingRunner(() => noulAnswers({}));
    const result = await evaluateVisualDrift(
      { doc: "d.md", line: 1, imagePath: "a.png", stored: encodePng(new Canvas(2, 2)), fresh: new TextEncoder().encode("GIF89a") },
      { runner, thresholds },
    );
    expect(calls).toHaveLength(0);
    expect(result.status).toBe("invalid-image");
    expect(result.decision.band).toBe("uncertain");
  });

  test("reads JPEG dimensions from the SOF marker", () => {
    const jpeg = Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0xe0, 0x03);
    expect(readImageSize(jpeg)).toEqual({ format: "jpeg", width: 480, height: 300 });
  });

  test("the stub localizes each check to a pixel-diff region", async () => {
    const result = await evaluateVisualDrift(visualInput("lantern-region-truncated", "docs/img/deploy-form.png", "docs/deploy.md"), {
      runner: createDocsDriftStubRunner(),
      thresholds,
    });
    const truncated = result.checks!.find((c) => c.key === "truncated_text")!;
    expect(truncated.decision.band).toBe("flag");
    expect(result.meta.checks?.model).toBe("stub-heuristic");
    expect(result.meta.checks?.inputTokens).toBeNull();
    const region = result.deterministic.pixelDiff!.regions[0]!.box;
    expect(truncated.box!.left).toBeCloseTo(region.left, 2);
    expect(truncated.box!.right).toBeCloseTo(region.right, 2);
  });

  test("truncated PNGs are invalid-image even when both sides match", async () => {
    const good = encodePng(new Canvas(4, 4));
    const { runner, calls } = recordingRunner(() => noulAnswers({}));
    const prefix24 = await evaluateVisualDrift(
      { doc: "d.md", line: 1, imagePath: "a.png", stored: good, fresh: good.subarray(0, 24) },
      { runner, thresholds },
    );
    const same12 = await evaluateVisualDrift(
      { doc: "d.md", line: 1, imagePath: "a.png", stored: good.subarray(0, 12), fresh: good.subarray(0, 12) },
      { runner, thresholds },
    );
    const cutIdat = await evaluateVisualDrift(
      { doc: "d.md", line: 1, imagePath: "a.png", stored: good, fresh: good.subarray(0, good.length - 20) },
      { runner, thresholds },
    );
    expect([prefix24.status, same12.status, cutIdat.status]).toEqual(["invalid-image", "invalid-image", "invalid-image"]);
    expect(calls).toHaveLength(0);
  });

  test("missing IEND is invalid, and each side is validated on its own", async () => {
    const { runner, calls } = recordingRunner(() => noulAnswers({}));
    const good = encodePng(new Canvas(4, 4));
    const noEnd = good.subarray(0, good.length - 12);
    const a = await evaluateVisualDrift({ doc: "d.md", line: 1, imagePath: "a.png", stored: good, fresh: noEnd }, { runner, thresholds });
    const b = await evaluateVisualDrift({ doc: "d.md", line: 1, imagePath: "a.png", stored: noEnd, fresh: noEnd }, { runner, thresholds });
    const oneBit = new Uint8Array(good);
    oneBit[24] = 1;
    oneBit[25] = 0;
    const c = await evaluateVisualDrift(
      { doc: "d.md", line: 1, imagePath: "a.png", stored: oneBit, fresh: good.subarray(0, 33) },
      { runner, thresholds },
    );
    expect([a.status, b.status, c.status]).toEqual(["invalid-image", "invalid-image", "invalid-image"]);
    expect(calls).toHaveLength(0);
  });

  test("without pixel regions, comparative checks are not localized", async () => {
    // JPEG pair: no pixel diff, so layout and label boxes would point at an arbitrary element.
    const jpeg = (w: number) =>
      Uint8Array.of(0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, (w >> 8) & 0xff, w & 0xff, 0x03, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0);
    const { runner, calls } = recordingRunner((req) => {
      if (Object.values(req.questions).some((q) => q.type === "box")) {
        const answers: Record<string, unknown> = {};
        for (const k of Object.keys(req.questions)) answers[k] = { type: "box", box: { top: 0, left: 0, bottom: 1, right: 1 }, confidence: null };
        return { model: "m", answers, usage: { input_tokens: 1, output_tokens: 0 } } as never;
      }
      return noulAnswers({ layout_shift: 0.9, changed_label: 0.9, truncated_text: 0.9, contrast_regression: 0.1 });
    });
    const result = await evaluateVisualDrift({ doc: "d.md", line: 1, imagePath: "a.jpg", stored: jpeg(480), fresh: jpeg(481) }, { runner, thresholds });
    expect(result.decision.band).toBe("flag");
    expect(Object.keys(calls[1]!.request.questions)).toEqual(["truncated_text"]);
    expect(result.checks!.find((c) => c.key === "layout_shift")!.box).toBeNull();
    expect(result.checks!.find((c) => c.key === "layout_shift")!.boxError).toBeNull();
  });

  test("a size change alone does not unlock comparative boxes", async () => {
    const { runner, calls } = recordingRunner((req) => {
      if (Object.values(req.questions).some((q) => q.type === "box")) {
        const answers: Record<string, unknown> = {};
        for (const k of Object.keys(req.questions)) answers[k] = { type: "box", box: { top: 0, left: 0, bottom: 1, right: 1 }, confidence: null };
        return { model: "m", answers, usage: { input_tokens: 1, output_tokens: 0 } } as never;
      }
      return noulAnswers({ layout_shift: 0.9, changed_label: 0.9, truncated_text: 0.1, contrast_regression: 0.1 });
    });
    const result = await evaluateVisualDrift(
      { doc: "d.md", line: 1, imagePath: "a.png", stored: encodePng(new Canvas(4, 4)), fresh: encodePng(new Canvas(5, 4)) },
      { runner, thresholds },
    );
    expect(result.decision.band).toBe("flag");
    expect(calls).toHaveLength(1);
  });

  test("buildBoxRequest normalizes non-finite coordinates to null and -0 to 0", () => {
    const fresh = encodePng(new Canvas(4, 4));
    const req = buildBoxRequest(fresh, ["changed_label"], {
      sameDimensions: true,
      changedPixels: 1,
      changedRatio: 0.1,
      regions: [
        {
          box: { top: Number.NaN, left: -0, bottom: Number.POSITIVE_INFINITY, right: -0.0001 },
          pixelBox: { x: 0, y: 0, width: 1, height: 1 },
          changedPixels: 1,
        },
      ],
    });
    const instructions = req.questions.changed_label!.instructions as {
      changed_regions: { top: number | null; left: number | null; bottom: number | null; right: number | null }[];
    };
    expect(instructions.changed_regions).toEqual([{ top: null, left: 0, bottom: null, right: 0 }]);
    expect(Object.is(instructions.changed_regions[0]!.left, 0)).toBe(true);
    expect(Object.is(instructions.changed_regions[0]!.right, 0)).toBe(true);
  });
});
