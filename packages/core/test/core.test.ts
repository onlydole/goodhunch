import { describe, expect, test } from "bun:test";
import {
  buildDangerZoneHeaders,
  createStubJevRunner,
  decideBand,
  decideOnFailure,
  detectTieCollapse,
  estimateJevCostUsd,
  evaluateShadowReplay,
  noul,
  runChunkAblation,
  withDeadline,
} from "../src/index.ts";

describe("@goodhunch/core routing", () => {
  test("splits probabilities into clear, uncertain, and flag bands", () => {
    const cfg = { low: 0.3, high: 0.75 };
    expect(decideBand(0.12, cfg).band).toBe("clear");
    expect(decideBand(0.45, cfg).band).toBe("uncertain");
    expect(decideBand(0.88, cfg).band).toBe("flag");
  });

  test("honors fail-closed vs fail-open policies on API failure", () => {
    const closed = decideOnFailure("timeout", "fail-closed");
    expect(closed.band).toBe("uncertain");
    expect(closed.escalatedDueToFailure).toBe(true);

    const open = decideOnFailure("timeout", "fail-open");
    expect(open.band).toBe("clear");
    expect(open.escalatedDueToFailure).toBe(false);
  });
});

describe("@goodhunch/core shadow replay and tie collapse", () => {
  test("computes recall outside clear, clear rate, precision, and Brier score", () => {
    const report = evaluateShadowReplay(
      [
        { id: "1", probability: 0.05, groundTruthPositive: false },
        { id: "2", probability: 0.1, groundTruthPositive: false },
        { id: "3", probability: 0.25, groundTruthPositive: true },
        { id: "4", probability: 0.55, groundTruthPositive: true },
        { id: "5", probability: 0.92, groundTruthPositive: true },
      ],
      0.3,
      0.75,
    );

    expect(report.clearedCount).toBe(3);
    expect(report.uncertainCount).toBe(1);
    expect(report.flaggedCount).toBe(1);
    expect(report.missedPositivesInClear).toBe(1);
    expect(report.recallOutsideClear).toBeCloseTo(2 / 3, 5);
    expect(report.flagPrecision).toBe(1);
    expect(report.brierScore).toBeGreaterThan(0);
    expect(report.tieCollapse.warning).toBe(false);
  });

  test("flags tie collapse when most scores collapse to one rounded value", () => {
    const report = detectTieCollapse([0.5, 0.501, 0.499, 0.5, 0.502, 0.9]);
    expect(report.warning).toBe(true);
    expect(report.mostCommonRoundedScore).toBe(0.5);
    expect(report.tiedCount).toBe(5);
  });
});

describe("@goodhunch/core headers, cost, and xray chunk ablation", () => {
  test("builds Danger Zone headers and estimates input-only cost", () => {
    expect(buildDangerZoneHeaders({ enableImages: true, enableLongContext: true })).toEqual({
      "TypeSafe-Danger-Zone-Images": "true",
      "TypeSafe-Danger-Zone-Long-Context": "true",
    });
    expect(estimateJevCostUsd(1_000_000)).toBeCloseTo(0.042, 6);
  });

  test("ranks the chunk whose removal moves probability most", async () => {
    const runner = createStubJevRunner((req) => {
      const text = String(req.state);
      const p = text.includes("postinstall") ? 0.91 : 0.14;
      return {
        model: "jev-1.14.0",
        answers: {
          target: { type: "noul", noul: p },
        },
        usage: { input_tokens: 500, output_tokens: 0 },
      };
    });

    const result = await runChunkAblation({
      runner,
      chunks: [
        { id: "readme", text: "Updated version bump notes" },
        { id: "scripts", text: "Added postinstall curl script" },
        { id: "tests", text: "Adjusted snapshot timestamp" },
      ],
      question: noul("Does this change introduce a risky install lifecycle script?"),
    });

    expect(result.baselineProbability).toBeCloseTo(0.91, 5);
    expect(result.attributions[0]?.chunkId).toBe("scripts");
    expect(result.attributions[0]?.delta).toBeCloseTo(0.77, 5);
  });
});

describe("@goodhunch/core withDeadline", () => {
  test("work that settles after the deadline is discarded", async () => {
    const value = await withDeadline(
      async () => {
        const until = performance.now() + 25;
        while (performance.now() < until) {
          // busy wait to stall the event loop
        }
        return "late";
      },
      1,
      (error) => `failed: ${error}`,
    );
    expect(value).toContain("deadline");
  });
});
