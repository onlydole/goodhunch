import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createLiveJevRunner } from "@goodhunch/core";
import { analyzeDeterministic } from "../src/deterministic.ts";
import { loadFixtureCase } from "../src/replay.ts";
import { evaluateTextDrift } from "../src/text-drift.ts";
import { evaluateVisualDrift } from "../src/visual-drift.ts";
import { CASES } from "./helpers.ts";

/*
 * Hits api.typesafe.ai for real. Runs only when TYPESAFE_API_KEY is set, and asserts on the
 * shape of real responses (usage, latency, valid probabilities), never on fixed values.
 */
const live = (process.env.TYPESAFE_API_KEY ?? "").trim() !== "";
const thresholds = { low: 0.3, high: 0.7 };

describe.skipIf(!live)("live Jev smoke", () => {
  const fixture = loadFixtureCase(join(CASES, "lantern-settings-label"));

  test(
    "text drift call returns valid probabilities and reported usage",
    async () => {
      const analysis = analyzeDeterministic(fixture.diff, fixture.repo);
      const candidate = analysis.candidates.find((c) => c.path === "docs/settings.md")!;
      const result = await evaluateTextDrift(
        {
          docPath: candidate.path,
          docContent: fixture.repo.readText(candidate.path)!,
          factChecks: candidate.factChecks,
          signals: candidate.reasons,
        },
        { runner: createLiveJevRunner(), thresholds, timeoutMs: 30_000 },
      );
      expect(result.error).toBeNull();
      expect(result.status).toBe("scored");
      expect(result.meta!.latencyMs).toBeGreaterThan(0);
      expect(result.meta!.inputTokens).toBeGreaterThan(0);
      for (const fc of result.factChecks!) expect(fc.probability).toBeGreaterThanOrEqual(0);
    },
    60_000,
  );

  test(
    "screenshot call accepts Composable Images on jev-preview",
    async () => {
      const imagePath = "docs/img/settings.png";
      const result = await evaluateVisualDrift(
        { doc: "docs/settings.md", line: 5, imagePath, stored: fixture.repo.readBytes(imagePath)!, fresh: fixture.fresh!.readBytes(imagePath)! },
        { runner: createLiveJevRunner(), thresholds },
      );
      expect(result.error).toBeNull();
      expect(result.status).toBe("scored");
      expect(result.meta.checks!.latencyMs).toBeGreaterThan(0);
      expect((result.checks ?? []).filter((c) => c.boxError !== null)).toEqual([]);
    },
    90_000,
  );

  test(
    "box localization returns fractional coordinates on jev-preview",
    async () => {
      const imagePath = "docs/img/settings.png";
      const { buildBoxRequest } = await import("../src/visual-drift.ts");
      const outcome = await createLiveJevRunner().evaluate(
        buildBoxRequest(fixture.fresh!.readBytes(imagePath)!, ["changed_label"], null),
        { enableImages: true, timeoutMs: 30_000 },
      );
      expect(outcome.ok).toBe(true);
      if (!outcome.ok) return;
      const answer = outcome.result.answers.changed_label!;
      expect(answer.type).toBe("box");
      if (answer.type !== "box") return;
      for (const v of [answer.box.top, answer.box.bottom, answer.box.left, answer.box.right]) {
        expect(v).toBeGreaterThanOrEqual(0);
        expect(v).toBeLessThanOrEqual(1);
      }
    },
    60_000,
  );
});
