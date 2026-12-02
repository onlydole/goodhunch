import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asRecord } from "@goodhunch/core";
import { indexRepo, parseReport, verifyReport, type RepoIndex } from "../src/deterministic.ts";
import { buildCodeWindows, evidencePlan, impactStatement, isNonHarmDisclaimer, planTriage, triageReport } from "../src/triage.ts";
import { byHarm, git, type NoulValues } from "./helpers.ts";

const codes = (r: { reasons: readonly { code: string }[] }) => r.reasons.map((x) => x.code);

function trackedRepo(files: Record<string, string>): RepoIndex {
  const root = mkdtempSync(join(tmpdir(), "sec-triage-binding-"));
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

const stub = byHarm;

/** Reachable code and no observed run, so only the strong-code path can fast-track. */
const CODE_ONLY: NoulValues = { repro_steps: 0.1, repro_output: 0.1, reaches: 0.9, impact: 0.1 };
const AGAINST: NoulValues = { matches: 0.05, repro_steps: 0.1, repro_output: 0.1 };

describe("every harm the report states must be shown", () => {
  const idx = trackedRepo({
    "src/records.ts": [
      "export function listRecords(req: { query: Record<string, string> }, db: { all(): string[] }): string[] {",
      "  const label = req.query.label ?? '';",
      "  return db.all().filter((r) => r.includes(label));",
      "}",
      "",
    ].join("\n"),
  });
  const claim = "The `listRecords()` handler in src/records.ts:3 filters records by the request's label without checking the caller.";
  const harmsOf = (text: string) => impactStatement(parseReport(text, { id: "probe" })).harms;
  const impactQuestions = (text: string) =>
    planTriage(probe(idx, text))
      .requests.filter((r) => r.key !== "report")
      .map((r) => ({ ids: Object.keys(r.questions).filter((q) => q.startsWith("impact")), impacts: asRecord(r.state.citation as never)?.impacts }));

  test("code that shows only a harmless first effect doesn't fast-track a severe second one", async () => {
    const text = [
      "# Record listing leaks data",
      "",
      claim,
      "",
      "## Impact",
      "",
      "The handler allows callers to see their own label in the response. It also exposes every private record.",
    ].join("\n");
    expect(harmsOf(text)).toHaveLength(2);
    expect(harmsOf(text)[0]).toContain("see their own label");
    const result = await triageReport(probe(idx, text), { runner: stub(CODE_ONLY, [{ impact: "see their own label", values: { impact: 0.9 } }]), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-impact");
    expect(codes(result)).not.toContain("fast-track-ambiguous-impact");
  });

  test("each of up to three stated harms gets its own impact question on every evidence window", () => {
    const text = [
      "# Record listing leaks data",
      "",
      claim,
      "",
      "## Impact",
      "",
      "An attacker can read every private record. An attacker can also rewrite any stored label. This allows hiding records from their owner.",
    ].join("\n");
    const asked = impactQuestions(text);
    expect(asked.length).toBeGreaterThan(0);
    for (const w of asked) {
      expect(w.ids).toEqual(["impact_0", "impact_1", "impact_2"]);
      expect(w.impacts).toHaveLength(3);
      expect(String((w.impacts as unknown[])[0])).toContain("read every private record");
    }
  });

  test("four stated harms close the strong-code path and ask no impact questions", async () => {
    const text = [
      "# Record listing leaks data",
      "",
      claim,
      "",
      "## Impact",
      "",
      "An attacker can read every private record. An attacker can also rewrite any stored label. This allows hiding records from their owner. This also lets an attacker fill the disk with copies.",
    ].join("\n");
    expect(harmsOf(text)).toHaveLength(4);
    for (const w of impactQuestions(text)) {
      expect(w.ids).toEqual([]);
      expect(w.impacts).toBeUndefined();
    }
    const result = await triageReport(probe(idx, text), { runner: stub({ ...CODE_ONLY, impact: 0.9 }), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-ambiguous-impact");
  });

  test.each([
    ["a plain Impact: label line", "Impact:\n\nAn attacker can read every private record."],
    ["a bold Impact label line", "**Impact**\n\nAn attacker can read every private record."],
    ["a bold Impact: label line", "**Impact:**\n\nAn attacker can read every private record."],
    ["an inline Impact: label", "Impact: An attacker can read every private record."],
    ["an inline bold Impact label", "**Impact:** An attacker can read every private record."],
    ["a Markdown Impact heading", "## Impact\n\nAn attacker can read every private record."],
  ])("%s supplies the stated harm instead of a summary clause", (_name, impact) => {
    const text = ["# Record listing leaks data", "", `${claim} The response echoes the label, which lets callers see their own label.`, "", impact].join("\n");
    const harms = harmsOf(text);
    expect(harms).toHaveLength(1);
    expect(harms[0]).toContain("read every private record");
  });

  test("an Impact section with one harm still fast-tracks on code evidence", async () => {
    const text = ["# Record listing leaks data", "", claim, "", "## Impact", "", "An attacker can read every private record."].join("\n");
    const result = await triageReport(probe(idx, text), { runner: stub(CODE_ONLY, [{ impact: "every private record", values: { impact: 0.9 } }]), mode: "stub" });
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).toContain("fast-track-strong-code-evidence");
  });

  test("a summary that states two harms without an Impact section needs both shown", async () => {
    const text = [
      "# Record listing leaks data",
      "",
      `${claim} This lets an attacker read every private record.`,
      "",
      "The same response echoes the label, which allows callers to see their own label.",
    ].join("\n");
    const p = probe(idx, text);
    expect(impactStatement(p.report).harms).toHaveLength(2);
    const one = await triageReport(p, { runner: stub(CODE_ONLY, [{ impact: "every private record", values: { impact: 0.9 } }]), mode: "stub" });
    expect(one.lane).toBe("escalate-deep-review");
    expect(codes(one)).toContain("fast-track-needs-impact");
    const both = await triageReport(p, { runner: stub({ ...CODE_ONLY, impact: 0.9 }), mode: "stub" });
    expect(both.lane).toBe("fast-track-maintainer");
  });

  test("two harms in one Impact sentence count as two", () => {
    const text = [
      "# Record listing leaks data",
      "",
      claim,
      "",
      "## Impact",
      "",
      "The handler exposes every private record, which allows callers to see their own label.",
    ].join("\n");
    expect(harmsOf(text)).toHaveLength(2);
  });

  test("an Impact section ends at the next section label", () => {
    const text = ["# Leak", "", claim, "", "**Impact**", "", "An attacker can read every private record.", "", "**Credits**", "", "Thanks to the reporter who found the issue."].join("\n");
    expect(harmsOf(text)).toHaveLength(1);
  });

  test("a subheading inside an Impact section stays part of it", () => {
    const text = ["# Leak", "", claim, "", "## Impact", "", "An attacker can read every private record.", "", "### Integrity", "", "An attacker can also rewrite any record."].join("\n");
    expect(harmsOf(text)).toHaveLength(2);
  });
});

describe("an advisory that adds a consequence to an authentication bypass", () => {
  // Shaped like GHSA-w5cv-pw74-4rxc. The receiver skips the header check, and the pipeline then
  // records whatever the webhook sent.
  const idx = trackedRepo({
    "src/receiver.ts": [
      "export function handleReq(req: { headers: Record<string, string>; body: string }, emit: (b: string) => void): void {",
      "  const payload = req.body;",
      "  emit(payload);",
      "}",
      "",
    ].join("\n"),
    "src/pipeline.ts": [
      "export function emitTraces(payload: string, sink: string[]): void {",
      "  sink.push(JSON.parse(payload).trace);",
      "}",
      "",
    ].join("\n"),
  });
  const text = [
    "# webhook receiver ignores required headers",
    "",
    "The `handleReq()` handler in src/receiver.ts:3 forwards the webhook request body without checking the configured required headers.",
    "",
    "The `emitTraces()` function in src/pipeline.ts:2 records every trace from the webhook request body.",
    "",
    "## Impact",
    "",
    "An attacker can send arbitrary webhook payloads to the receiver endpoint, bypassing the operator configured authentication. This allows injecting fake CI/CD trace data into the observability pipeline.",
  ].join("\n");
  const BYPASS = { code: "function handleReq", impact: "bypassing the operator configured authentication", values: { impact: 0.9 } };
  const FAKE_DATA = { code: "function emitTraces", impact: "fake CI/CD trace data", values: { impact: 0.9 } };

  test("the bypass and its consequence are both stated harms", () => {
    const harms = impactStatement(parseReport(text, { id: "probe" })).harms;
    expect(harms).toHaveLength(2);
    expect(harms[0]).toContain("bypassing the operator configured authentication");
    expect(harms[1]).toContain("fake CI/CD trace data");
  });

  test("fast-tracks when some unit shows each harm", async () => {
    const result = await triageReport(probe(idx, text), { runner: stub(CODE_ONLY, [BYPASS, FAKE_DATA]), mode: "stub" });
    expect(result.jev?.evidence.length).toBe(2);
    expect(result.jev?.evidence.map((u) => u.impacts)).toEqual([
      [0.9, 0.1],
      [0.1, 0.9],
    ]);
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).toContain("fast-track-strong-code-evidence");
  });

  test("escalates when no unit shows the consequence", async () => {
    const result = await triageReport(probe(idx, text), { runner: stub(CODE_ONLY, [BYPASS]), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-impact");
    expect(codes(result)).not.toContain("fast-track-ambiguous-impact");
  });
});

describe("absent code pairs only with a contradiction of the claim that cites it", () => {
  test("a contradiction of another sentence about the same file doesn't send a genuine report back", async () => {
    // Version 1 had the draft check at line 60. In this release the file is shorter and line 2
    // does something a separate sentence describes.
    const idx = trackedRepo({
      "src/status.ts": [
        "export function statusLabel(label: string): string {",
        "  return label.trim();",
        "}",
        "",
      ].join("\n"),
    });
    const text = [
      "# Private drafts exposed",
      "",
      "The status endpoint at src/status.ts:60 returns a private draft to anonymous users.",
      "",
      "The label code at src/status.ts:2 lowercases every label before it renders the status page.",
    ].join("\n");
    const p = probe(idx, text);
    expect(p.facts.paths.find((x) => x.line === 60)?.lineInRange).toBe(false);
    const result = await triageReport(p, { runner: stub(AGAINST), mode: "stub" });
    expect(result.jev?.citations.some((c) => c.verdict === "contradicts")).toBe(true);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-needs-contradicting-window");
  });

  test("a short claim joined with the next sentence doesn't pair with that sentence's absent file", async () => {
    const idx = trackedRepo({ "src/export.ts": "export function exportRows(rows: string[]): string {\n  return rows.join(',');\n}\n" });
    const text = "# Export leak\n\nThe export code at src/export.ts:2 skips the access check. The legacy parser in src/legacy/rows.ts trusts every row.";
    const p = probe(idx, text);
    expect(p.facts.paths.find((x) => x.path === "src/legacy/rows.ts")?.status).toBe("missing");
    const window = buildCodeWindows(p.report, p.facts, idx).windows[0];
    expect(window?.claim).toContain("src/legacy/rows.ts");
    const result = await triageReport(p, { runner: stub(AGAINST), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-needs-contradicting-window");
  });

  test("the absent line must be the one the contradicted sentence cites", async () => {
    const idx = trackedRepo({ "src/status.ts": "export function statusLabel(label: string): string {\n  return label.trim();\n}\n" });
    const text = "# Private drafts exposed\n\nThe status code at src/status.ts:2 returns a private draft, and the check that should stop it sits at src/status.ts:60.";
    const result = await triageReport(probe(idx, text), { runner: stub(AGAINST), mode: "stub" });
    expect(result.lane).toBe("request-repro-template");
  });
});

describe("a definition window's own claim stays required evidence", () => {
  const filler = Array.from({ length: 22 }, (_, i) => `export const pad${i + 3} = ${i + 3};`);
  const body = [
    "export function readLabel(req: { query: Record<string, string> }): string {",
    "  return req.query.label ?? '';",
    ...filler,
    "",
    "export function applyLabel(label: string, rows: string[]): string[] {",
    "  return rows.map((r) => `${label}:${r}`);",
    "}",
    "",
  ];
  const idx = trackedRepo({ "src/labels.ts": body.join("\n") });
  const text = [
    "# Label injection",
    "",
    "The request reader at src/labels.ts:9 returns the label from the query string unchanged.",
    "",
    "The `applyLabel()` function writes that label into every row without escaping it.",
  ].join("\n");

  test("two shared lines with a cited window don't make a distinct definition claim supplementary", async () => {
    const p = probe(idx, text);
    const windows = buildCodeWindows(p.report, p.facts, idx).windows;
    const cited = windows.find((w) => w.kind === "cited-line");
    const definition = windows.find((w) => w.kind === "definition");
    expect(cited?.end).toBe(24);
    expect(definition?.start).toBe(23);
    expect(evidencePlan(windows).roles.get(definition?.id ?? "")).toBe("required");
    const runner = stub({ repro_steps: 0.9, repro_output: 0.9 }, [{ code: "function applyLabel(", values: { shown: 0.1, defines: 0.1 } }]);
    const result = await triageReport(p, { runner, mode: "stub" });
    expect(result.jev?.evidence.some((u) => u.windows.includes(definition?.id ?? "") && u.support === null)).toBe(true);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("band-partial-evidence");
  });
});

describe("disclaimers and conditions inside an Impact section aren't harms", () => {
  const harmsOf = (impact: string) =>
    impactStatement(parseReport(["# Leak", "", "The `listRecords()` handler filters by label.", "", "## Impact", "", impact].join("\n"), { id: "probe" })).harms;

  test.each([
    "This is not an authentication bypass.",
    "The data plane is not affected.",
    "An attacker cannot read records that belong to other tenants.",
    "An attacker could not write to the database.",
    "There is no security impact on single-tenant installs.",
    "This issue does not affect deployments without the plugin.",
  ])("%s states no harm", (sentence) => {
    expect(harmsOf(`${sentence} An attacker can read every private record.`)).toEqual(["read every private record"]);
  });

  test.each([
    ["Legitimate users cannot connect while the worker is stuck.", "Legitimate users cannot connect while the worker is stuck"],
    ["The server does not validate the record owner before returning it.", "The server does not validate the record owner before returning it"],
  ])("%s is still a harm", (sentence, harm) => {
    expect(harmsOf(sentence)).toEqual([harm]);
  });

  test("a contrast keeps the harm after a disclaimer", () => {
    expect(harmsOf("The data plane is not affected, but the control plane accepts forged writes from any tenant.")).toEqual([
      "the control plane accepts forged writes from any tenant",
    ]);
    expect(harmsOf("This is not an authentication bypass, but an attacker can read every private record.")).toEqual(["read every private record"]);
    expect(harmsOf("Although this is not a remote attack, local users can read every private record.")).toEqual([
      "local users can read every private record",
    ]);
  });

  test("a contrast without a disclaimer stays one harm", () => {
    expect(harmsOf("The handler leaks the record owner, but only for archived records.")).toEqual([
      "The handler leaks the record owner, but only for archived records",
    ]);
  });

  test.each([
    "When TLS is enabled, a remote attacker can exhaust memory on the server.",
    "In multi-tenant clusters, when the plugin is on, an attacker can exhaust memory on the server.",
    "By default on Linux hosts, an attacker can exhaust memory on the server.",
    "Assuming network access to the port, an attacker can exhaust memory on the server.",
  ])("the condition in %s isn't a second harm", (sentence) => {
    expect(harmsOf(sentence)).toEqual(["exhaust memory on the server"]);
  });

  test("a harm between a condition and a cue still counts", () => {
    expect(harmsOf("When TLS is enabled, the server crashes on every request, leading to a denial of service for all users.")).toHaveLength(2);
  });

  test("a condition without a cue stays the harm", () => {
    expect(harmsOf("When TLS is enabled the server exposes every private record.")).toHaveLength(1);
  });

  test("isNonHarmDisclaimer stays narrow", () => {
    expect(isNonHarmDisclaimer("However, this is not a remote code execution")).toBe(true);
    expect(isNonHarmDisclaimer("Attackers can't escalate to root")).toBe(true);
    expect(isNonHarmDisclaimer("There is no rate limit on login attempts")).toBe(false);
    expect(isNonHarmDisclaimer("The token is not a random value")).toBe(false);
  });
});
