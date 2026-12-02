import { describe, expect, test } from "bun:test";
import { createStubJevRunner, type JevRunner } from "@goodhunch/core";
import { indexRepo, parseReport, verifyReport } from "../src/deterministic.ts";
import { stubAnswer } from "../src/stub.ts";
import { triageReport } from "../src/triage.ts";
import { answering, fastTrack, gitRepo, load, replacing } from "./helpers.ts";

describe("answers must be Noul probabilities", () => {
  test("an answer with the wrong type fails closed", async () => {
    for (const bad of [
      { type: "score", score: 0.4, confidence: 0.6 },
      { type: "box", box: {} },
      { type: "choice", choice: "yes", confidence: 1 },
    ]) {
      const result = await triageReport(load("10-header-crlf-injection.md"), { runner: replacing("shown", bad), mode: "stub" });
      expect(result.decidedBy).toBe("fail-closed");
      expect(result.reasons[0]?.code).toBe("jev-malformed-response");
    }
  });

  test("a missing or out-of-range probability fails closed", async () => {
    for (const bad of [undefined, null, { type: "noul" }, { type: "noul", noul: -0.1 }, { type: "noul", noul: 1.5 }, { type: "noul", noul: Number.NaN }, { type: "noul", noul: "0.9" }]) {
      const result = await triageReport(load("01-static-path-traversal.md"), { runner: replacing("repro_steps", bad), mode: "stub" });
      expect(result.decidedBy).toBe("fail-closed");
    }
  });

  test("a definition window without its defines answer fails closed", async () => {
    const runner = createStubJevRunner((req) => {
      const base = stubAnswer(req);
      const answers = { ...(base.answers as Record<string, unknown>) };
      delete answers.defines;
      return { ...base, answers: answers as never };
    });
    const result = await triageReport(load("04-parsequery-recursion-crash.md"), { runner, mode: "stub" });
    expect(result.decidedBy).toBe("fail-closed");
  });

  test("a well-formed answer still routes", async () => {
    const result = await triageReport(load("01-static-path-traversal.md"), { runner: answering(), mode: "stub" });
    expect(result.lane).toBe("fast-track-maintainer");
  });
});

describe("synchronous runner throws fail closed", () => {
  test("returns escalate-deep-review", async () => {
    const runner: JevRunner = {
      evaluate: () => {
        throw new Error("offline synchronous failure");
      },
    };
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "live" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(result.failure?.error).toBe("offline synchronous failure");
  });

  test("a runner that resolves to nothing fails closed", async () => {
    const runner = { evaluate: () => Promise.resolve(undefined) } as unknown as JevRunner;
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "live" });
    expect(result.decidedBy).toBe("fail-closed");
  });
});

describe("an incomplete success envelope fails closed", () => {
  test("{ ok: true } without result or meta", async () => {
    const runner = { evaluate: () => Promise.resolve({ ok: true }) } as unknown as JevRunner;
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "live" });
    expect(result.decidedBy).toBe("fail-closed");
    expect(result.reasons[0]?.code).toBe("jev-malformed-response");
  });
});

describe("the success envelope needs real metadata", () => {
  test("a response without a model or with bad usage fails closed", async () => {
    const root = gitRepo();
    if (root === null) return;
    const idx = indexRepo(root);
    const report = parseReport("`handle()` in src/app.ts:1 trusts any HTTP request.\n\n```sh\ncurl -s http://localhost/\n```", { id: "x" });
    const facts = verifyReport(report, idx, null);
    for (const opts of [{ omitModel: true }, { model: "   " }, { usage: {} }, { usage: [] }, { usage: { input_tokens: -1, output_tokens: 0 } }]) {
      const bad = await triageReport({ report, facts, policy: null, repo: idx }, { runner: fastTrack(opts), mode: "live" });
      expect(bad.decidedBy).toBe("fail-closed");
    }
    const nullTokens = await triageReport(
      { report, facts, policy: null, repo: idx },
      { runner: fastTrack({ usage: { input_tokens: null, output_tokens: null } }), mode: "live" },
    );
    expect(nullTokens.decidedBy).toBe("jev");
    expect(nullTokens.cost.inputTokens).toBeNull();
  });
});
