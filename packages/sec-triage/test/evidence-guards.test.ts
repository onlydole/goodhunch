import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asRecord, createStubJevRunner, type JevRunner } from "@goodhunch/core";
import { indexRepo, parseReport, verifyReport, type RepoIndex } from "../src/deterministic.ts";
import { buildCodeWindows, claimFor, claimProse, isMetadataLine, planTriage, strongAbsenceEvidence, triageReport } from "../src/triage.ts";
import { git, load, noulFor, type NoulValues } from "./helpers.ts";

const codes = (r: { reasons: readonly { code: string }[] }) => r.reasons.map((x) => x.code);

function trackedRepo(files: Record<string, string>): RepoIndex {
  const root = mkdtempSync(join(tmpdir(), "sec-triage-evidence-"));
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

/** Answers every Noul from `values`, with overrides for windows whose code contains a marker. */
function byCode(values: NoulValues, overrides: readonly { readonly marker: string; readonly values: NoulValues }[] = []): JevRunner {
  return createStubJevRunner((req) => {
    const code = asRecord(asRecord(req.state)?.citation)?.code;
    const hit = overrides.find((o) => typeof code === "string" && code.includes(o.marker));
    const out: Record<string, unknown> = {};
    for (const id of Object.keys(req.questions)) out[id] = { type: "noul", noul: noulFor(id, { ...values, ...hit?.values }) };
    return { model: "jev-1.14.0", answers: out as never, usage: { input_tokens: 100, output_tokens: 0 } };
  });
}

/** A maintainer-style advisory with no reproduction, whose cited code Jev supports and shows outside input reaching. */
const CODE_ONLY: NoulValues = { repro_steps: 0.2, repro_output: 0.1, reaches: 0.9 };

describe("the strong-code path needs the cited code to show the claimed impact", () => {
  test("accurate, reachable parsing code with an impact the code can't have doesn't fast-track", async () => {
    const result = await triageReport(load("04-parsequery-recursion-crash.md"), { runner: byCode({ ...CODE_ONLY, impact: 0.1 }), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.jev?.evidence.every((u) => u.supported && (u.reach ?? 0) >= 0.7)).toBe(true);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-impact");
    expect(codes(result)).not.toContain("fast-track-strong-code-evidence");
  });

  test("the same report fast-tracks when its units show the impact", async () => {
    const result = await triageReport(load("04-parsequery-recursion-crash.md"), { runner: byCode({ ...CODE_ONLY, impact: 0.9 }), mode: "stub" });
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).toContain("fast-track-strong-code-evidence");
  });

  test("one unit showing the impact is enough when a second unit cites correct contrasting code", async () => {
    const runner = byCode({ ...CODE_ONLY, impact: 0.9 }, [{ marker: "function handleRequest", values: { impact: 0.1 } }]);
    const result = await triageReport(load("04-parsequery-recursion-crash.md"), { runner, mode: "stub" });
    expect(result.jev?.evidence.length).toBe(2);
    expect(result.jev?.evidence.filter((u) => (u.impacts[0] ?? 0) >= 0.7).length).toBe(1);
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).toContain("fast-track-strong-code-evidence");
  });

  test("a unit showing the impact can't stand in for a unit outside input doesn't reach", async () => {
    const runner = byCode({ ...CODE_ONLY, impact: 0.9 }, [{ marker: "function handleRequest", values: { impact: 0.1, reaches: 0.2 } }]);
    const result = await triageReport(load("04-parsequery-recursion-crash.md"), { runner, mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-reachability");
    expect(codes(result)).not.toContain("fast-track-needs-impact");
  });

  test("the reproduction path still fast-tracks without the impact answer", async () => {
    const result = await triageReport(load("01-static-path-traversal.md"), { runner: byCode({ reaches: 0.5, impact: 0.1 }), mode: "stub" });
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).toContain("fast-track-observed-reproduction");
  });

  test("observed output doesn't fast-track a report whose cited code outside input doesn't reach", async () => {
    // A constant copied into a buffer that fits it, with search output standing in for a run.
    const repo = trackedRepo({
      "src/progress.c": [
        "#include <string.h>",
        "",
        "static void progress_label(void) {",
        "  char label[9];",
        '  strcpy(label, "--:--:--");',
        "  (void)label;",
        "}",
        "",
      ].join("\n"),
    });
    const report = probe(
      repo,
      [
        "# Buffer overflow in progress_label",
        "",
        "The `progress_label()` function in src/progress.c:3-7 calls `strcpy` into a fixed buffer, so an attacker can overflow the stack.",
        "",
        "## Steps to reproduce",
        "",
        "```sh",
        'grep -n "strcpy" src/progress.c',
        "# OUTPUT: 5:  strcpy(label, \"--:--:--\");",
        "```",
      ].join("\n"),
    );
    const result = await triageReport(report, { runner: byCode({ repro_steps: 0.75, repro_output: 0.71, reaches: 0.12 }), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.jev?.evidence.every((u) => u.supported)).toBe(true);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-reachability");
    expect(codes(result)).not.toContain("fast-track-observed-reproduction");
    expect(codes(result)).not.toContain("fast-track-needs-reproduction");
  });

  const idx = trackedRepo({
    "src/query.ts": "export function parseQuery(url: string) {\n  const q = new URL(url).searchParams.get('q') ?? '';\n  return q.split('&');\n}\n",
  });

  test("each window carries the harm the summary states, and asks one impact question", () => {
    const p = probe(
      idx,
      "# Query parsing\n\nThe `parseQuery()` function in src/query.ts:3 splits the `q` parameter from the request URL on `&`, which allows an attacker to execute arbitrary commands on the server.",
    );
    const plan = planTriage(p);
    const window = plan.requests.find((r) => r.key !== "report");
    expect(Object.keys(window?.questions ?? {}).filter((q) => q.startsWith("impact"))).toEqual(["impact_0"]);
    const citation = asRecord(window?.state.citation as never);
    expect(citation?.impacts).toHaveLength(1);
    expect(String((citation?.impacts as unknown[])[0])).toContain("execute arbitrary commands on the server");
    expect(String((citation?.impacts as unknown[])[0])).not.toContain("splits the");
  });

  test("an Impact section supplies the harm", () => {
    const p = probe(
      idx,
      "# Query parsing\n\nThe `parseQuery()` function in src/query.ts:3 splits the `q` parameter from the request URL on `&`.\n\n## Impact\n\nRemote attackers can read any file on the host.",
    );
    const citation = asRecord(planTriage(p).requests.find((r) => r.key !== "report")?.state.citation as never);
    expect(citation?.impacts).toEqual(["read any file on the host"]);
  });

  test("without any harm phrase the title is the impact", () => {
    const p = probe(idx, "# Query parsing\n\nThe `parseQuery()` function in src/query.ts:3 splits the `q` parameter from the request URL on `&` without a limit.");
    const citation = asRecord(planTriage(p).requests.find((r) => r.key !== "report")?.state.citation as never);
    expect(citation?.impacts).toEqual(["Query parsing"]);
  });
});

describe("the parts of one split cited range must agree before the reporter lane", () => {
  const body = Array.from({ length: 400 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n");
  const idx = trackedRepo({ "src/big.ts": `${body}\n` });
  const report = probe(
    idx,
    "# Bug\n\nThe code in src/big.ts:100-200 passes the request body to `legacyHelper()` in src/legacy/router.ts without a check.",
  );
  const AGAINST: NoulValues = { matches: 0.05, repro_steps: 0.1, repro_output: 0.1 };
  const NOT_SHOWN: NoulValues = { defines: 0.05, shown: 0.05, matches: 0.1 };

  test("one contradicting part and one not-shown part never reach request-repro-template", async () => {
    const plan = buildCodeWindows(report.report, report.facts, idx);
    expect(plan.windows.filter((w) => w.kind === "cited-line")).toHaveLength(2);
    expect(strongAbsenceEvidence(report.facts).length).toBeGreaterThan(0);
    const result = await triageReport(report, { runner: byCode(AGAINST, [{ marker: "v120 =", values: NOT_SHOWN }]), mode: "stub" });
    expect(result.lane).not.toBe("request-repro-template");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-split-range-disagrees");
  });

  test("an unclear part also keeps the report with a maintainer", async () => {
    const result = await triageReport(report, { runner: byCode(AGAINST, [{ marker: "v120 =", values: { matches: 0.5 } }]), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
  });

  test("every part contradicting the claim still reaches the reporter", async () => {
    const result = await triageReport(report, { runner: byCode(AGAINST), mode: "stub" });
    expect(result.lane).toBe("request-repro-template");
  });
});

describe("a symbol cited through a usage file keeps its implementation window", () => {
  const goFunc = "export function formatValue(v: string): string {\n  return `<b>${v}</b>`;\n}\n";
  const demo = "import { formatValue } from '../src/format';\n\nconsole.log(formatValue(process.argv[2] ?? ''));\n";

  test("a citation to examples/demo.ts adds the definition in src/format.ts next to the usage window", () => {
    const idx = trackedRepo({ "src/format.ts": goFunc, "examples/demo.ts": demo });
    const p = probe(idx, "# XSS\n\nThe `formatValue()` call in `examples/demo.ts` passes request input into HTML without escaping it.");
    const plan = buildCodeWindows(p.report, p.facts, idx);
    const files = plan.windows.map((w) => `${w.kind}:${w.file}`);
    expect(files).toContain("usage:examples/demo.ts");
    expect(files).toContain("definition:src/format.ts");
  });

  test("two product files that define the symbol leave placement ambiguous and escalate", async () => {
    const idx = trackedRepo({ "src/format.ts": goFunc, "lib/format.ts": goFunc, "examples/demo.ts": demo });
    const p = probe(idx, "# XSS\n\nThe `formatValue()` call in `examples/demo.ts` passes request input into HTML without escaping it.");
    const result = await triageReport(p, { runner: byCode({ impact: 0.9 }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("citation-ambiguous");
  });
});

describe("only explicit section labels start a fix section", () => {
  const report = (lines: string[]) => parseReport(lines.join("\n"), { id: "probe" });

  test("a prose line that mentions a proposal stays in the claims", () => {
    const { claims, fixes } = claimProse(
      report(["# Bug", "", "The proposal parser drops fields", "", "It copies the `body` field into a fixed buffer without a length check."]),
    );
    expect(claims).toContain("The proposal parser drops fields");
    expect(claims).toContain("copies the `body` field");
    expect(fixes.trim()).toBe("");
  });

  test.each(["Remediation", "Recommended fix:", "**Patch**", "## Suggested fix", "Workarounds:"])("the label %s still starts a fix section", (label) => {
    const { claims, fixes } = claimProse(report(["# Bug", "", "The parser copies the body unchecked.", "", label, "", "Add a length check before the copy."]));
    expect(fixes).toContain("Add a length check");
    expect(claims).not.toContain("Add a length check");
  });
});

describe("runtime paths and product names need source-citation context to count as absent", () => {
  const idx = trackedRepo({ "src/app.go": "package main\n\nfunc main() {}\n", "cmd/dex/config.go": "package dex\n" });

  test("an absolute runtime path outside the usual roots isn't absence evidence", () => {
    const p = probe(idx, "# Bug\n\nThe daemon reads `/opt/demo/preferences.yaml` at startup and trusts every key in it.");
    expect(strongAbsenceEvidence(p.facts)).toEqual([]);
    expect(p.facts.summary.absent).toBe(0);
  });

  test("a backticked product name such as `Node.js` isn't foreign-language evidence", () => {
    const p = probe(idx, "# Bug\n\nThe proxy runs on `Node.js` and forwards the request unchanged.");
    expect(p.facts.signals.map((s) => s.code)).not.toContain("foreign-language");
    expect(strongAbsenceEvidence(p.facts)).toEqual([]);
  });

  test("an absolute path in the repository's language with a line number still counts", () => {
    const p = probe(idx, "# Bug\n\nThe crash is at /srv/build/server/handler.go:42 when the header is empty.");
    expect(strongAbsenceEvidence(p.facts).length).toBeGreaterThan(0);
  });

  test("a bare foreign source file with a function name next to it still counts", () => {
    const p = probe(idx, "# Bug\n\nThe overflow is in `parse_header()` in `http_parser.c`.");
    expect(p.facts.signals.map((s) => s.code)).toContain("foreign-language");
  });
});

describe("the line bonus needs a parsed reference to the cited file and line", () => {
  test("a number that happens to equal the cited line doesn't pick the sentence", () => {
    const prose = [
      "The client in src/net.ts waits 10 seconds before it gives up on any slow peer.",
      "The handler at src/net.ts:10 copies the header into a fixed buffer without a length check.",
    ].join(" ");
    const claim = claimFor(prose, { symbols: [], files: ["src/net.ts"], line: 10 }, "fallback");
    expect(claim.startsWith("The handler at src/net.ts:10")).toBe(true);
  });

  test("line N of the file counts as a reference to that line", () => {
    const prose = [
      "The client in src/net.ts waits 10 seconds before it gives up on any slow peer.",
      "Line 10 of src/net.ts copies the header into a fixed buffer without a length check.",
    ].join(" ");
    expect(claimFor(prose, { symbols: [], files: ["src/net.ts"], line: 10 }, "fallback").startsWith("Line 10 of")).toBe(true);
  });
});

describe("metadata headers, tables, and pasted log lines never become a window's claim", () => {
  const needles = { symbols: ["readFrame", "readFrame()"], files: ["src/net.ts"] };
  const PROSE = "The `readFrame()` function in src/net.ts copies the peer's length field into a fixed buffer.";

  test("a metadata header doesn't run into the sentence after it", () => {
    const prose = ["**File:** `src/net.ts`", "**CWE:** CWE-787", "**CVSS:** 9.8", PROSE].join("\n");
    expect(claimFor(prose, needles, "fallback")).toBe(PROSE);
  });

  test("a symbol named only in a metadata line falls back to the title", () => {
    expect(claimFor("**File:** `src/net.ts`\n**Function:** `readFrame()`", needles, "fallback")).toBe("fallback");
  });

  test("labeled Impact and Summary prose still counts", () => {
    const impact = "**Impact:** The `readFrame()` function lets an attacker overflow the buffer in src/net.ts.";
    expect(claimFor(impact, needles, "fallback")).toBe(impact);
    const summary = "**Summary:** The `readFrame()` function trusts the length the peer sends.";
    expect(claimFor(summary, needles, "fallback")).toBe(summary);
  });

  test("table rows are skipped", () => {
    const prose = ["| Field | Value |", "|---|---|", "| File | `src/net.ts` |", "| Function | `readFrame()` |", PROSE].join("\n");
    expect(claimFor(prose, needles, "fallback")).toBe(PROSE);
    expect(claimFor("| File | `src/net.ts` |\n| Function | `readFrame()` reads the frame header |", needles, "fallback")).toBe("fallback");
  });

  test.each([
    "[CALLSITE_HIT] `readFrame()` reached in src/net.ts with an attacker-controlled length value",
    "2024-05-01T10:00:00Z [ERROR] `readFrame()` in src/net.ts overflowed the frame buffer while parsing",
    "[+] `readFrame()` in src/net.ts accepted the oversized frame from the remote peer",
    "level=error msg=overflow fn=readFrame file=src/net.ts len=4096 while reading the frame",
  ])("the log line %s is skipped", (log) => {
    expect(claimFor(`${log}\n\n${PROSE}`, needles, "fallback")).toBe(PROSE);
  });

  test("a log line pasted under a sentence stands alone instead of joining it", () => {
    const prose = `Running the PoC against src/net.ts prints\n[CALLSITE_HIT] readFrame len=4096\n\n${PROSE}`;
    expect(claimFor(prose, needles, "fallback")).toBe(PROSE);
  });

  test.each([
    "[CVE-2024-1234] The `readFrame()` function in src/net.ts trusts the peer's length field.",
    "[Note] The `readFrame()` function in src/net.ts trusts the peer's length field.",
    "[1] The `readFrame()` function in src/net.ts trusts the peer's length field.",
  ])("a reference tag is still prose: %s", (sentence) => {
    expect(claimFor(sentence, needles, "fallback")).toBe(sentence);
  });

  test("isMetadataLine reads keys, not prose", () => {
    expect(isMetadataLine("**File:** lib/url.c")).toBe(true);
    expect(isMetadataLine("- **Severity**: High")).toBe(true);
    expect(isMetadataLine("CVSS: 9.8 (Critical)")).toBe(true);
    expect(isMetadataLine("**CWE** CWE-787")).toBe(true);
    expect(isMetadataLine("**Impact:** An attacker can read files.")).toBe(false);
    expect(isMetadataLine("Type: The parser trusts the length field and reads past the end of the buffer")).toBe(false);
    expect(isMetadataLine("**Type** confusion in the parser lets attackers write memory")).toBe(false);
  });
});

describe("fast track needs support from product code", () => {
  const HANDLER = "export function handleUpload(req: { body: string }): string {\n  return eval(req.body);\n}\n";
  const SUPPORT_ALL: NoulValues = { defines: 0.95, shown: 0.95, matches: 0.95, reaches: 0.95, repro_steps: 0.95, repro_output: 0.95 };
  const report = (file: string) =>
    `# Code execution\n\nThe \`handleUpload()\` handler at ${file}:2 passes the request body to eval, which allows an attacker to run code.\n\n## Reproduction\n\n\`\`\`sh\ncurl -d 'process.exit(1)' http://localhost:8080/upload\n\`\`\`\n`;

  test("support only from a test file escalates", async () => {
    const idx = trackedRepo({ "test/upload.test.ts": HANDLER });
    const result = await triageReport(probe(idx, report("test/upload.test.ts")), { runner: byCode(SUPPORT_ALL), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-product-code");
  });

  test("the same support from product code fast-tracks", async () => {
    const idx = trackedRepo({ "src/upload.ts": HANDLER });
    const result = await triageReport(probe(idx, report("src/upload.ts")), { runner: byCode(SUPPORT_ALL), mode: "stub" });
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).not.toContain("fast-track-needs-product-code");
  });
});
