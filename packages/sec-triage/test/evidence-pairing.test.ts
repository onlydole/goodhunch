import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asRecord } from "@goodhunch/core";
import { indexRepo, loadSecurityPolicy, parseReport, verifyReport, type RepoIndex } from "../src/deterministic.ts";
import { buildCodeWindows, claimProse, impactSection, planTriage, strongAbsenceEvidence, triageReport } from "../src/triage.ts";
import { byHarm, FIXTURES, git, type NoulValues } from "./helpers.ts";

const codes = (r: { reasons: readonly { code: string }[] }) => r.reasons.map((x) => x.code);

function trackedRepo(files: Record<string, string>): RepoIndex {
  const root = mkdtempSync(join(tmpdir(), "sec-triage-pairing-"));
  if (git(root, "init", "-q").status !== 0) throw new Error("git init failed in test fixture");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
    git(root, "add", rel);
  }
  return indexRepo(root);
}

function probe(idx: RepoIndex, text: string, withPolicy = false) {
  const report = parseReport(text, { id: "probe" });
  const policy = withPolicy ? loadSecurityPolicy(idx) : null;
  return { report, facts: verifyReport(report, idx, policy), policy, repo: idx };
}

const stub = byHarm;

const AGAINST: NoulValues = { matches: 0.05, repro_steps: 0.1, repro_output: 0.1 };

describe("absent code and a contradicting window must address the same claim", () => {
  // The recursion advisory, unchanged, against a release that moved `src/query.ts` and rewrote `handleRequest()`.
  const advisory = readFileSync(join(FIXTURES, "reports", "04-parsequery-recursion-crash.md"), "utf8");
  const idx = trackedRepo({
    "src/server.ts": [
      "import { route } from './routes';",
      "",
      "export function handleRequest(req: { url: string }): string {",
      "  try {",
      "    return route(req.url);",
      "  } catch {",
      "    return 'error';",
      "  }",
      "}",
      "",
    ].join("\n"),
    "src/routes.ts": "export function route(url: string): string {\n  return url;\n}\n",
  });

  test("a genuine advisory whose cited file moved and whose other code was rewritten escalates", async () => {
    const p = probe(idx, advisory);
    expect(p.facts.paths.find((x) => x.path === "src/query.ts")?.status).toBe("missing");
    expect(strongAbsenceEvidence(p.facts).length).toBeGreaterThan(0);
    const result = await triageReport(p, { runner: stub(AGAINST), mode: "stub" });
    expect(result.jev?.citations.some((c) => c.verdict === "contradicts")).toBe(true);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-needs-contradicting-window");
  });

  test("a contradicting window whose claim names the absent file still reaches the reporter", async () => {
    const p = probe(
      idx,
      "# Crash\n\nThe `handleRequest()` function in src/server.ts:5 passes the URL to `parseNested()` in src/query/nested.ts, which recurses without a limit.",
    );
    const result = await triageReport(p, { runner: stub(AGAINST), mode: "stub" });
    expect(result.lane).toBe("request-repro-template");
  });
});

describe("every unit's impact question asks about the report's primary harm", () => {
  const idx = trackedRepo({
    "src/parse.ts": "export function parseHeader(req: { headers: Record<string, string> }): string {\n  return req.headers['x-token'] ?? '';\n}\n",
    "src/errors.ts": "export function sendError(res: { end(s: string): void }, value: string): void {\n  res.end(`bad ${value}`);\n}\n",
  });
  const text = [
    "# Token parser discloses private data",
    "",
    "The `parseHeader()` function in src/parse.ts:2 reads the `x-token` header from the incoming request.",
    "",
    "The `sendError()` helper in src/errors.ts:2 writes the parsed value back, which causes the request to fail with an error page.",
    "",
    "## Impact",
    "",
    "An attacker can read the private data of every other user.",
  ].join("\n");
  const CODE_ONLY: NoulValues = { repro_steps: 0.1, repro_output: 0.1, reaches: 0.9, impact: 0.1 };

  test("a claim's own minor harm clause isn't the impact a window is asked about", () => {
    const states = planTriage(probe(idx, text)).requests.filter((r) => r.key !== "report");
    expect(states.length).toBe(2);
    for (const r of states) expect(asRecord(r.state.citation as never)?.impacts).toEqual(["read the private data of every other user"]);
  });

  test("reachable code that shows only a failed request doesn't fast-track a private data claim", async () => {
    const result = await triageReport(probe(idx, text), { runner: stub(CODE_ONLY, [{ impact: "request to fail", values: { impact: 0.9 } }]), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-impact");
  });

  test("without an Impact section the summary's first stated harm is every window's impact", () => {
    const noSection = text.replace(/\n## Impact[\s\S]*$/, "").replace("reads the `x-token` header from the incoming request.", "reads the `x-token` header, which lets an attacker read any user's session.");
    const states = planTriage(probe(idx, noSection)).requests.filter((r) => r.key !== "report");
    for (const r of states) expect(String((asRecord(r.state.citation as never)?.impacts as unknown[] | undefined)?.[0])).toContain("read any user's session");
  });
});

describe("both reporter routes need every part of a split range to contradict", () => {
  const body = Array.from({ length: 80 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n");
  const security = [
    "# Security policy",
    "",
    "## Threat model",
    "",
    "### Out of scope",
    "",
    "- Missing browser security headers such as `Content-Security-Policy` or `X-Frame-Options` on the development server.",
    "",
  ].join("\n");
  const idx = trackedRepo({ "src/a.ts": `${body}\n`, "SECURITY.md": security });
  const text =
    "# Missing browser security headers\n\nThe code in src/a.ts:1-75 never sets browser security headers such as `Content-Security-Policy` or `X-Frame-Options` on the development server.";

  test("a fully supported split range with matching scope answers escalates", async () => {
    const p = probe(idx, text, true);
    expect(p.facts.threatModel.outOfScopeMatches.length).toBe(1);
    expect(buildCodeWindows(p.report, p.facts, idx).windows.filter((w) => w.range !== undefined)).toHaveLength(2);
    const result = await triageReport(p, { runner: stub({ repro_steps: 0.1, scope: 0.9 }), mode: "stub" });
    expect(result.jev?.citations.every((c) => c.verdict === "supports")).toBe(true);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-split-range-disagrees");
  });

  test("a split range whose parts all contradict can still take the scope route", async () => {
    const result = await triageReport(probe(idx, text, true), { runner: stub({ ...AGAINST, scope: 0.9 }), mode: "stub" });
    expect(result.lane).toBe("request-repro-template");
    expect(codes(result)).toContain("reporter-out-of-scope");
  });
});

describe("a cited call site doesn't hide the symbol's definition", () => {
  test("citing a call to formatValue() at src/handler.ts:2 adds the definition in src/format.ts", () => {
    const idx = trackedRepo({
      "src/handler.ts": "export function handle(input: string): string {\n  return formatValue(input);\n}\n",
      "src/format.ts": "export function formatValue(v: string): string {\n  return `<b>${v}</b>`;\n}\n",
    });
    const p = probe(idx, "# XSS\n\nThe `formatValue()` call at src/handler.ts:2 writes request input into HTML without escaping it.");
    const files = buildCodeWindows(p.report, p.facts, idx).windows.map((w) => `${w.kind}:${w.file}`);
    expect(files).toContain("cited-line:src/handler.ts");
    expect(files).toContain("definition:src/format.ts");
  });

  test("a cited window that already holds the definition line gets no second window", () => {
    const idx = trackedRepo({
      "src/format.ts": "export function formatValue(v: string): string {\n  return `<b>${v}</b>`;\n}\n",
    });
    const p = probe(idx, "# XSS\n\nThe `formatValue()` function at src/format.ts:2 writes request input into HTML without escaping it.");
    const windows = buildCodeWindows(p.report, p.facts, idx).windows;
    expect(windows.map((w) => w.kind)).toEqual(["cited-line"]);
  });
});

describe("a file's claim must name its complete path", () => {
  test("a sentence about src/legacy/net.ts doesn't become the claim for src/net.ts", () => {
    const lines = Array.from({ length: 20 }, (_, i) => `export const n${i + 1} = ${i + 1};`).join("\n");
    const idx = trackedRepo({ "src/legacy/net.ts": `${lines}\n`, "src/net.ts": `${lines}\n` });
    const p = probe(
      idx,
      "# Overflow\n\nThe legacy wrapper in src/legacy/net.ts:10 only logs the frame size and returns early.\n\nThe frame reader in src/net.ts:10 copies the frame into a fixed buffer without a length check.",
    );
    const window = buildCodeWindows(p.report, p.facts, idx).windows.find((w) => w.file === "src/net.ts");
    expect(window?.claim.startsWith("The frame reader in src/net.ts:10")).toBe(true);
  });
});

describe("one section classifier decides fix and impact headings", () => {
  const report = (lines: string[]) => parseReport(lines.join("\n"), { id: "probe" });

  test("a heading that uses Patch as an HTTP verb keeps its claims", () => {
    const { claims, fixes } = claimProse(
      report(["# Audit gaps", "", "## Patch endpoint drops audit events", "", "The PATCH handler skips the audit log when the body is empty."]),
    );
    expect(claims).toContain("skips the audit log");
    expect(fixes.trim()).toBe("");
  });

  test("an Impact of the proposed fix heading doesn't supply the impact", () => {
    const r = report([
      "# Bug",
      "",
      "The parser copies the body unchecked.",
      "",
      "## Impact of the proposed fix",
      "",
      "An attacker can no longer crash the server once the check lands.",
    ]);
    expect(impactSection(r)).toBeNull();
  });

  test.each(["## Fix", "## Proposed fix", "## Suggested Remediation", "**Mitigation**", "Workarounds:"])("the label %s still starts a fix section", (label) => {
    const { claims, fixes } = claimProse(report(["# Bug", "", "The parser copies the body unchecked.", "", label, "", "Add a length check before the copy."]));
    expect(fixes).toContain("Add a length check");
    expect(claims).not.toContain("Add a length check");
  });

  test("a new path under a Suggested fix heading isn't absence evidence", async () => {
    const idx = trackedRepo({ "src/server.ts": "export function handle(req: string) {\n  return req.trim();\n}\n" });
    const p = probe(
      idx,
      "# Bug\n\nThe request handler in src/server.ts:2 passes the request through without a length check.\n\n## Suggested fix\n\nAdd a guard in src/guards/length.ts:1 before the trim.",
    );
    expect(p.facts.paths.find((x) => x.path === "src/guards/length.ts")?.status).toBe("missing");
    expect(strongAbsenceEvidence(p.facts, p.report)).toEqual([]);
    const result = await triageReport(p, { runner: stub(AGAINST), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
  });
});
