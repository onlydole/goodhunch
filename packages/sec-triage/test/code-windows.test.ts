import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asRecord, createStubJevRunner, type JevRunner } from "@goodhunch/core";
import { definitionPattern, findDefinitionLine, indexRepo, maskComments, parseReport, verifyReport, type RepoIndex } from "../src/deterministic.ts";
import { renderTemplate } from "../src/templates.ts";
import { MAX_WINDOWS, buildCodeWindows, isDeclarationOnly, locateSymbol, planTriage, strongAbsenceEvidence, triageReport } from "../src/triage.ts";
import { git, noulFor, type NoulValues } from "./helpers.ts";

const codes = (r: { reasons: readonly { code: string }[] }) => r.reasons.map((x) => x.code);

/** A Git checkout with every file tracked, so tracked vendor/ files are indexed like the rest. */
function trackedRepo(files: Record<string, string>, origin?: string): RepoIndex {
  const root = mkdtempSync(join(tmpdir(), "sec-triage-windows-"));
  if (git(root, "init", "-q").status !== 0) throw new Error("git init failed in test fixture");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
    git(root, "add", rel);
  }
  if (origin !== undefined) git(root, "remote", "add", "origin", origin);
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

const SUPPORT: NoulValues = { defines: 0.95, shown: 0.95, matches: 0.95, reaches: 0.95, repro_steps: 0.95, repro_output: 0.95 };
const NOT_SHOWN: NoulValues = { defines: 0.05, shown: 0.05, matches: 0.1 };

const goFunc = (header: string, body = "\treturn nil\n"): string => `${header} {\n${body}}\n`;

describe("a Go method with a receiver and a return type is a definition", () => {
  test.each([
    "func (c *ImageService) PullImage(ctx context.Context, name string) (_ string, err error) {",
    "func (c *ImageService) PullImage(ctx context.Context) error {",
    "func (c ImageService) PullImage() *Result {",
    "func (s *Store[K]) PullImage(key K) (V, bool) {",
  ])("%s", (line) => {
    expect(definitionPattern("PullImage").test(line)).toBe(true);
  });

  test("a call of the method is still not a definition", () => {
    expect(definitionPattern("PullImage").test("\tref, err := c.PullImage(ctx, name)")).toBe(false);
    expect(definitionPattern("PullImage").test("\tif _, err := svc.PullImage(ctx) ; err != nil {")).toBe(false);
  });

  test("the method's file counts as its definition and gets the definition window", () => {
    const idx = trackedRepo({
      "internal/images/pull.go": `package images\n\n${goFunc("func (c *ImageService) PullImage(ctx context.Context, name string) (_ string, err error)", "\treturn fetch(name)\n")}`,
      "internal/images/caller.go": "package images\n\nfunc run(c *ImageService) {\n\tc.PullImage(nil, \"x\")\n}\n",
    });
    const p = probe(idx, "# Bug\n\nDuring the `PullImage` operation, child descriptors have no depth limit.");
    expect(p.facts.symbols.find((s) => s.name === "PullImage")?.definedIn).toEqual(["internal/images/pull.go"]);
    const w = buildCodeWindows(p.report, p.facts, idx).windows[0];
    expect(w?.kind).toBe("definition");
    expect(w?.file).toBe("internal/images/pull.go");
  });
});

describe("a symbol's window goes to product code before tests, vendored, generated, and example files", () => {
  const caller = (name: string): string => `package x\n\nfunc use() {\n\t${name}(nil)\n}\n`;

  test("a usage window skips integration tests, examples, docs, vendor, and generated code listed first", () => {
    const idx = trackedRepo({
      "api/resource.pb.go": caller("ResolveHostPath"),
      "docs_src/tutorial.go": caller("ResolveHostPath"),
      "examples/basic/main.go": caller("ResolveHostPath"),
      "integration/mount_test.go": caller("ResolveHostPath"),
      "server/mount_test.go": caller("ResolveHostPath"),
      "vendor/github.com/lib/join.go": caller("ResolveHostPath"),
      "server/mount.go": caller("ResolveHostPath"),
    });
    const p = probe(idx, "# Bug\n\n`ResolveHostPath` follows an intermediate symlink outside the prefix.");
    const w = buildCodeWindows(p.report, p.facts, idx).windows[0];
    expect(w?.file).toBe("server/mount.go");
  });

  test("CI workflows and data files go after product code", () => {
    const idx = trackedRepo({
      ".github/workflows/e2e.yml": "steps:\n  - run: RefreshKeys now\n",
      "schema/2025.json": '{ "RefreshKeys": true }\n',
      "internal/keys/refresh.go": caller("RefreshKeys"),
    });
    const p = probe(idx, "# Bug\n\n`RefreshKeys` never runs after a key rotation.");
    expect(buildCodeWindows(p.report, p.facts, idx).windows[0]?.file).toBe("internal/keys/refresh.go");
  });

  test("a citation the window cap dropped stays uncovered for a later citation with the same start", () => {
    const body = Array.from({ length: 400 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n");
    const capIdx = trackedRepo({ "src/big.ts": `${body}\n` });
    const cites = Array.from({ length: 8 }, (_, i) => `src/big.ts:${10 + i * 40}`).join(", ");
    const p = probe(capIdx, `# Bug\n\nSee ${cites}, then src/big.ts:370-399 and again src/big.ts:370.`);
    const plan = buildCodeWindows(p.report, p.facts, capIdx);
    expect(plan.windows).toHaveLength(8);
    expect(plan.uncovered).toContain("src/big.ts:370-399");
    expect(plan.uncovered).toContain("src/big.ts:370");
  });

  test("a definition in product code beats one in a test file that sorts first", () => {
    const idx = trackedRepo({
      "a_test/helpers_test.go": `package a\n\n${goFunc("func verifyToken(t string) error")}`,
      "pkg/auth/verify.go": `package auth\n\n${goFunc("func verifyToken(t string) error")}`,
    });
    const p = probe(idx, "# Bug\n\n`verifyToken` accepts an expired token.");
    const s = p.facts.symbols.find((x) => x.name === "verifyToken");
    expect(s?.definedIn[0]).toBe("pkg/auth/verify.go");
    expect(buildCodeWindows(p.report, p.facts, idx).windows[0]?.file).toBe("pkg/auth/verify.go");
  });

  test("among product files, the one whose directory the report names goes first", () => {
    const idx = trackedRepo({
      "receiver/alpha/handler.go": `package alpha\n\n${goFunc("func handleReq(w int)")}`,
      "receiver/beta/handler.go": `package beta\n\n${goFunc("func handleReq(w int)")}`,
    });
    const p = probe(idx, "# Bug\n\nThe beta receiver's `handleReq` never checks the configured headers.");
    expect(buildCodeWindows(p.report, p.facts, idx).windows[0]?.file).toBe("receiver/beta/handler.go");
  });

  test("words of a file name count too, so image pull handlers find images/image_pull.go", () => {
    const idx = trackedRepo({
      "internal/instrument/service.go": `package instrument\n\n${goFunc("func (s *Service) PullImage(ctx context.Context) error", "\treturn s.next.PullImage(ctx)\n")}`,
      "internal/server/images/image_pull.go": `package images\n\n${goFunc("func (c *ImageService) PullImage(ctx context.Context) error", "\treturn walk(ctx)\n")}`,
    });
    const p = probe(idx, "# Image-pull DoS\n\nThe image pull handlers in `PullImage` walk descriptor graphs with no depth limit.");
    expect(buildCodeWindows(p.report, p.facts, idx).windows[0]?.file).toBe("internal/server/images/image_pull.go");
  });

  test("a cited file that uses the name goes first even past the first 20 files that use it", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 25; i++) files[`a/use${String(i).padStart(2, "0")}.go`] = caller("ResolveHostPath");
    files["z/mount.go"] = caller("ResolveHostPath");
    const idx = trackedRepo(files);
    const p = probe(idx, "# Bug\n\nIn z/mount.go, `ResolveHostPath` follows a symlink.");
    expect(p.facts.symbols.find((x) => x.name === "ResolveHostPath")?.foundIn).not.toContain("z/mount.go");
    expect(buildCodeWindows(p.report, p.facts, idx).windows[0]?.file).toBe("z/mount.go");
  });

  test("a file the report cites still goes first, even when it's a test", () => {
    const idx = trackedRepo({
      "server/mount.go": caller("ResolveHostPath"),
      "server/mount_test.go": caller("ResolveHostPath"),
    });
    const p = probe(idx, "# Bug\n\nIn server/mount_test.go, `ResolveHostPath` is called with a symlink.");
    expect(buildCodeWindows(p.report, p.facts, idx).windows[0]?.file).toBe("server/mount_test.go");
  });
});

describe("a suggested fix never supplies a claim", () => {
  const idx = trackedRepo({
    "src/tool_cb_hdr.c": `${Array.from({ length: 40 }, (_, i) => `int pad${i};`).join("\n")}\nstatic int header_cb(char *b) {\n  if(honor_cd_filename) return 0;\n  return 1;\n}\n`,
  });

  test("a Suggested direction section is skipped when picking the claim", () => {
    const p = probe(
      idx,
      [
        "# -J no-clobber bypassed",
        "",
        "## Why it happens",
        "",
        "The early hints path at src/tool_cb_hdr.c:42 opens the output file before the filename decision is final.",
        "",
        "## Suggested direction",
        "",
        "Header display in `header_cb` needs to be held back for as long as `honor_cd_filename` is active.",
      ].join("\n"),
    );
    const claims = buildCodeWindows(p.report, p.facts, idx).windows.map((w) => w.claim);
    expect(claims.length).toBeGreaterThan(0);
    for (const claim of claims) expect(claim).not.toContain("held back");
  });

  test.each(["Remediation", "Suggested Remediation 🩹", "**Proposed fix**", "Workarounds:"])(
    "a plain-line %s heading starts a fix section too",
    (heading) => {
      const p = probe(
        idx,
        [
          "# Header callback trusts the server",
          "",
          "Summary",
          "",
          "The callback at src/tool_cb_hdr.c:42 opens the file before the filename decision is final.",
          "",
          heading,
          "",
          "Change `header_cb` so it waits until `honor_cd_filename` is final.",
          "",
          "Credits",
          "",
          "Thanks to the reporter.",
        ].join("\n"),
      );
      const claims = buildCodeWindows(p.report, p.facts, idx).windows.map((w) => w.claim);
      expect(claims.length).toBeGreaterThan(0);
      for (const claim of claims) expect(claim).not.toContain("waits until");
    },
  );

  test("a title that mentions a fix keeps its section's claims", () => {
    const p = probe(
      idx,
      "# Incomplete fix for header handling\n\nThe `header_cb` function opens the file before `honor_cd_filename` is cleared.\n\n## Credits\n\nThanks to the reporter.",
    );
    const claims = buildCodeWindows(p.report, p.facts, idx).windows.map((w) => w.claim);
    expect(claims[0]).toContain("opens the file before");
  });

  test("a symbol the report names only in its fix gets no window", () => {
    const fixIdx = trackedRepo({
      "server/mount.go": `package server\n\n${goFunc("func mountHostPath(p string) error")}`,
      "vendor/lib/join.go": `package lib\n\n${goFunc("func SecureJoin(root, p string) (string, error)")}`,
    });
    const p = probe(
      fixIdx,
      "# Prefix bypass\n\n### Impact\n\n`mountHostPath` passes an unresolved symlink to the runtime.\n\n### Patches\n\nFixed by resolving the path with `SecureJoin`.",
    );
    const plan = buildCodeWindows(p.report, p.facts, fixIdx);
    expect(plan.windows.map((w) => w.symbol)).toEqual(["mountHostPath"]);
    expect(plan.uncovered).toEqual([]);
  });
});

describe("a cited range longer than one window splits into windows that cover it", () => {
  const body = Array.from({ length: 400 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n");
  const idx = trackedRepo({ "src/big.ts": `${body}\n` });
  const report = (range: string) =>
    probe(
      idx,
      `# Bug\n\nThe code in src/big.ts:${range} trusts the request body.\n\n## Steps to reproduce\n\n\`\`\`sh\ncurl http://localhost:8080/x\n\`\`\`\n\n## Observed output\n\nThe server crashes.`,
    );

  test("lines 100-200 become two windows with no gap and nothing uncovered", () => {
    const plan = buildCodeWindows(report("100-200").report, report("100-200").facts, idx);
    const cited = plan.windows.filter((w) => w.kind === "cited-line");
    expect(cited.length).toBe(2);
    expect(cited[0]?.start).toBeLessThanOrEqual(100);
    expect(cited.at(-1)?.end).toBeGreaterThanOrEqual(200);
    for (let i = 1; i < cited.length; i++) expect(cited[i]?.start).toBe((cited[i - 1]?.end ?? 0) + 1);
    for (const w of cited) expect(w.end - w.start + 1).toBeLessThanOrEqual(60);
    expect(plan.uncovered).toEqual([]);
  });

  test("a 54-line range fits one window instead of being cut", () => {
    const plan = buildCodeWindows(report("55-108").report, report("55-108").facts, idx);
    expect(plan.windows.filter((w) => w.kind === "cited-line")).toHaveLength(1);
    expect(plan.windows[0]?.start).toBeLessThanOrEqual(55);
    expect(plan.windows[0]?.end).toBeGreaterThanOrEqual(108);
    expect(plan.uncovered).toEqual([]);
  });

  test("the parts form one evidence unit, so one supporting part fast-tracks", async () => {
    const result = await triageReport(report("100-200"), {
      runner: byCode(SUPPORT, [{ marker: "v190 =", values: NOT_SHOWN }]),
      mode: "stub",
    });
    expect(result.jev?.evidence).toHaveLength(1);
    expect(result.lane).toBe("fast-track-maintainer");
  });

  test("a part that contradicts the claim still blocks fast track", async () => {
    const result = await triageReport(report("100-200"), {
      runner: byCode(SUPPORT, [{ marker: "v190 =", values: { matches: 0.05 } }]),
      mode: "stub",
    });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-blocked-by-contradiction");
  });

  test("a range longer than three windows stays uncovered", () => {
    const plan = buildCodeWindows(report("10-300").report, report("10-300").facts, idx);
    expect(plan.uncovered).toContain("src/big.ts:10-300");
  });
});

describe("runtime paths and product names aren't absence evidence", () => {
  const idx = trackedRepo({ "src/app.go": "package main\n\nfunc main() {}\n", "cmd/dex/config.go": "package dex\n" });

  test("an absolute path under /tmp names a running system, not a repository file", () => {
    const p = probe(idx, "# Bug\n\nDex reads its config from `/tmp/dex.yaml` at startup.");
    expect(p.facts.paths[0]?.status).toBe("runtime-path");
    expect(p.facts.summary.absent).toBe(0);
    expect(strongAbsenceEvidence(p.facts)).toEqual([]);
  });

  test("an absolute path that ends in a tracked file still resolves", () => {
    const p = probe(idx, "# Bug\n\nThe crash is in /home/user/work/repo/src/app.go:3.");
    expect(p.facts.paths[0]?.status).toBe("found");
  });

  test("a product name such as Node.js isn't a cited .js file", () => {
    const p = probe(idx, "# Bug\n\nThe proxy runs on Node.js and forwards the request.");
    expect(strongAbsenceEvidence(p.facts)).toEqual([]);
    expect(p.facts.signals.map((s) => s.code)).not.toContain("foreign-language");
    expect(p.facts.summary.absent).toBe(0);
    const md = renderTemplate(
      {
        schemaVersion: 2,
        reportId: "probe",
        mode: "stub",
        lane: "escalate-deep-review",
        decidedBy: "jev",
        band: null,
        bandReason: null,
        thresholds: { low: 0.3, high: 0.7 },
        reasons: [],
        jev: null,
        failure: null,
        context: null,
        cost: { model: null, latencyMs: null, inputTokens: null, outputTokens: null, estimatedCostUsd: null, tokenSource: "none", requestId: null, calls: 0 },
        xray: null,
      },
      p.facts,
      null,
    ).markdown;
    expect(md).not.toContain("`Node.js` was not found");
  });

  test("a foreign file with a directory still counts", () => {
    const p = probe(idx, "# Bug\n\nThe overflow is in src/http/parser.c at line 212.");
    expect(strongAbsenceEvidence(p.facts).length).toBeGreaterThan(0);
  });

  test("a backticked foreign file name with a line number still counts", () => {
    const p = probe(idx, "# Bug\n\nThe overflow is in `http_parser.c:212`.");
    expect(p.facts.paths[0]?.status).toBe("missing");
    expect(p.facts.signals.map((s) => s.code)).toContain("foreign-language");
  });
});

describe("a blob link to another repository is unresolved", () => {
  test("even when several local files end with the linked path", () => {
    const idx = trackedRepo(
      { "docs/SECURITY.md": "# Policy\n", "api/SECURITY.md": "# Policy\n" },
      "https://github.com/acme/runtime.git",
    );
    const p = probe(idx, "# Bug\n\nSee https://github.com/acme/project/blob/main/SECURITY.md for the policy.");
    expect(p.facts.paths[0]?.status).toBe("unresolved");
  });
});

describe("the claim is the sentence that states the problem in the window's code", () => {
  const idx = trackedRepo({
    "receiver/alpha/config.go": "package alpha\n\ntype Config struct {\n\tRequiredHeaders map[string]string\n}\n",
    "receiver/beta/receiver.go": `package beta\n\n${Array.from({ length: 30 }, (_, i) => `var pad${i} int`).join("\n")}\nfunc check(cfg Config) {\n\tfor k := range cfg.RequiredHeaders {\n\t\t_ = k\n\t}\n}\n`,
    "lib/sys.c": `${Array.from({ length: 20 }, (_, i) => `int pad${i};`).join("\n")}\nstatic char *err2string(char *cp, char *cp2) {\n  strcpy(cp, cp2);\n  return cp;\n}\n`,
  });

  test("a cited line takes the sentence that names its own file over one about another file", () => {
    const p = probe(
      idx,
      [
        "# alpha ignores required headers",
        "",
        "In `receiver/alpha/config.go`, the `RequiredHeaders` field is defined and validated at startup.",
        "",
        "The beta receiver enforces the same config correctly at `receiver/beta/receiver.go:33-35`.",
      ].join("\n"),
    );
    const w = buildCodeWindows(p.report, p.facts, idx).windows.find((x) => x.kind === "cited-line");
    expect(w?.claim).toContain("enforces the same config correctly");
  });

  test("a sentence about the report itself never becomes the claim", () => {
    const p = probe(
      idx,
      [
        "# Unsafe strcpy in err2string",
        "",
        "This response uses the technical details you provided (the function, the file, the use of strcpy) to create a robust report.",
        "",
        "The function `err2string` in lib/sys.c:22 uses strcpy() to copy the server's error message into a fixed buffer without a length check.",
      ].join("\n"),
    );
    for (const w of buildCodeWindows(p.report, p.facts, idx).windows) {
      expect(w.claim).not.toContain("you provided");
    }
  });

  test("a sanitizer frame pasted outside a fence never becomes the claim", () => {
    const p = probe(
      idx,
      [
        "# Unsafe strcpy in err2string",
        "",
        "The function `err2string` uses strcpy() to copy the server's error message into a fixed buffer without a length check.",
        "",
        "WRITE of size 300 at 0x7ffd by thread T0",
        " #0 0x4f2a1b in err2string lib/sys.c:22:5",
        " #1 0x4f2b00 in caller (path that leads to the vulnerable function)",
      ].join("\n"),
    );
    const w = buildCodeWindows(p.report, p.facts, idx).windows.find((x) => x.kind === "cited-line");
    expect(w?.claim).toContain("without a length check");
  });

  test("each list item is its own claim", () => {
    const p = probe(
      idx,
      [
        "# Buffer overflow",
        "",
        "Affected",
        "",
        "  - lib/sys.c (lines 21-24) err2string copies the attacker-controlled message with strcpy.",
        "  - receiver/beta/receiver.go (lines 33-35) loops over the configured headers.",
      ].join("\n"),
    );
    const w = buildCodeWindows(p.report, p.facts, idx).windows.find((x) => x.file === "lib/sys.c");
    expect(w?.claim).toContain("err2string copies");
    expect(w?.claim).not.toContain("loops over");
  });

  test("code pasted into prose never becomes the claim", () => {
    const p = probe(
      idx,
      [
        "# Buffer overflow",
        "",
        "  static char *err2string(char *cp, char *cp2) { if (strlen(cp2) >= n) { return NULL; } strcpy(cp, cp2); return cp; }",
        "",
        "The function err2string in lib/sys.c:22 copies the server message with strcpy() and never checks its length.",
      ].join("\n"),
    );
    const w = buildCodeWindows(p.report, p.facts, idx).windows.find((x) => x.kind === "cited-line");
    expect(w?.claim).toContain("never checks its length");
  });
});

describe("a support score from only some evidence units never flags", () => {
  test("a supported unit next to one with no shown window lands in the uncertain band", async () => {
    const idx = trackedRepo({
      "src/a.ts": "export function parseHeader(v: string) {\n  return v;\n}\n",
      "src/b.ts": "export function traceCallback(v: string) {\n  return v;\n}\n",
    });
    const p = probe(
      idx,
      "# Bug\n\n`parseHeader` copies the value without a bound.\n\n`traceCallback` writes past the end of its buffer.",
    );
    expect(planTriage(p).windows).toHaveLength(2);
    const result = await triageReport(p, { runner: byCode(SUPPORT, [{ marker: "traceCallback", values: NOT_SHOWN }]), mode: "stub" });
    expect(result.jev?.support).toBe(0.95);
    expect(result.band).toBe("uncertain");
    expect(codes(result)).toContain("band-partial-evidence");
    expect(result.lane).toBe("escalate-deep-review");
  });
});

describe("definitions ignore comments and agree between symbol lookup and windows", () => {
  test("a comment never defines a name, and line numbers stay exact", () => {
    const c = "/* let parse_url decide\n   how to read it */\nint main(void) {\n  return parse_url(0);\n}\n";
    expect(findDefinitionLine(c, "parse_url", "lib/main.c")).toBeNull();
    expect(findDefinitionLine("// function handle() {\nexport function handle() {\n}\n", "handle", "src/a.ts")).toBe(2);
    expect(findDefinitionLine("/*\n * old notes\n */\n\nint copy(char *s) {\n}\n", "copy", "lib/copy.c")).toBe(5);
    expect(maskComments("a /* b\nc */ d", "x.c")).toBe("a     \n     d");
  });

  test("comment markers inside strings stay code", () => {
    const c = 'const base = "http://example.com/*"; export function handle(req) {\n  return base;\n}\n';
    expect(findDefinitionLine(c, "handle", "src/a.js")).toBe(1);
    expect(findDefinitionLine("const s = '/* not a comment'; function run() {\n}\n", "run", "src/a.js")).toBe(1);
  });

  test("a # comment hides a definition only in hash-comment languages", () => {
    expect(findDefinitionLine("# def handler(x):\nx = 1\n", "handler", "app/views.py")).toBeNull();
    expect(findDefinitionLine("# old\ndef handler(x):\n    return x\n", "handler", "app/views.py")).toBe(2);
    const macro = "#define CHECK(x) { if (!(x)) abort(); }\n";
    expect(findDefinitionLine(macro, "CHECK", "lib/check.h")).toBe(1);
    expect(findDefinitionLine(macro, "CHECK", "tools/check.py")).toBeNull();
  });

  test("a forward declaration or a statement never borrows a later brace", () => {
    expect(definitionPattern("parse").test("x = cond ? parse(a) : b;\nif (y) {")).toBe(false);
    expect(definitionPattern("parse").test("int parse(char *s);\nstruct x {")).toBe(false);
    expect(definitionPattern("parse").test("  parse(input: string): Result {")).toBe(true);
    expect(findDefinitionLine("int parse(char *s);\nstatic int z = 0;\nint parse(char *s) {\n}\n", "parse", "lib/p.c")).toBe(3);
  });

  test("a C comment that says `let libcurl` no longer makes the header define it", () => {
    const idx = trackedRepo({
      "include/curl/curl.h": "#define CURLOPT_X 1 /* let libcurl decide */\n",
      "lib/easy.c": "#include \"curl.h\"\nint libcurl_init(void) {\n  return 0; /* uses libcurl */\n}\n",
    });
    const p = probe(idx, "# Bug\n\nThe `libcurl` option in include/curl/curl.h lets a peer pick the protocol.");
    const s = p.facts.symbols.find((x) => x.name === "libcurl");
    expect(s?.definedIn ?? []).toEqual([]);
    const plan = buildCodeWindows(p.report, p.facts, idx);
    expect(plan.windows.some((w) => w.kind === "definition")).toBe(false);
  });

  test("a C signature longer than 4 lines gets its definition window instead of escalating as uncovered", () => {
    const signature = [
      "#include <stdbool.h>",
      "static bool",
      "replace_existing(struct Curl_easy *data,",
      "                 struct Cookie *co,",
      "                 struct CookieInfo *ci,",
      "                 bool secure,",
      "                 bool *replacep,",
      "                 long extra)",
      "{",
      "  return false;",
      "}",
      "",
    ].join("\n");
    const idx = trackedRepo({ "lib/cookie.c": signature, "lib/other.c": "void f(void) {\n  replace_existing(0, 0, 0, 0, 0, 0);\n}\n" });
    const content = idx.read("lib/cookie.c")!;
    expect(findDefinitionLine(content, "replace_existing", "lib/cookie.c")).toBe(3);
    expect(locateSymbol(content, "replace_existing", "lib/cookie.c")).toEqual({ line: 3, kind: "definition" });
    const p = probe(idx, "# Cookie bug\n\nThe `replace_existing()` function in lib/cookie.c keeps a stale cookie when the domain changes.");
    expect(p.facts.symbols.find((x) => x.name === "replace_existing")?.definedIn).toEqual(["lib/cookie.c"]);
    const plan = buildCodeWindows(p.report, p.facts, idx);
    expect(plan.uncovered).toEqual([]);
    expect(plan.windows.find((w) => w.kind === "definition")).toMatchObject({ file: "lib/cookie.c", definitionLine: 3 });
  });
});

describe("an uncited test mock isn't the definition of a symbol product code uses", () => {
  const files = {
    "pkg/client/client.go": "package client\n\nfunc Use(f Fetcher) error {\n\t_, err := f.FetchImageDescriptor(nil)\n\treturn err\n}\n",
    "pkg/client/client_test.go":
      "package client\n\ntype mockFetcher struct{}\n\nfunc (m *mockFetcher) FetchImageDescriptor(ctx Context) (Descriptor, error) {\n\treturn Descriptor{}, nil\n}\n\nfunc newMockFetcher() *mockFetcher {\n\treturn &mockFetcher{}\n}\n",
  };

  test("the mock gets no definition window and nothing is uncovered", () => {
    const idx = trackedRepo(files);
    const p = probe(idx, "# Bug\n\nThe `FetchImageDescriptor()` result in pkg/client/client.go is trusted without a size limit.");
    const s = p.facts.symbols.find((x) => x.name === "FetchImageDescriptor");
    expect(s?.definedIn).toEqual(["pkg/client/client_test.go"]);
    const plan = buildCodeWindows(p.report, p.facts, idx);
    expect(plan.windows.map((w) => w.file)).not.toContain("pkg/client/client_test.go");
    expect(plan.windows.find((w) => w.symbol === "FetchImageDescriptor")).toMatchObject({ file: "pkg/client/client.go", kind: "usage" });
    expect(plan.uncovered).toEqual([]);
  });

  test("a cited test file keeps its definition window", () => {
    const idx = trackedRepo(files);
    const p = probe(idx, "# Bug\n\nThe `FetchImageDescriptor()` mock in pkg/client/client_test.go:5 returns an empty descriptor.");
    const plan = buildCodeWindows(p.report, p.facts, idx);
    expect(plan.windows.some((w) => w.file === "pkg/client/client_test.go" && w.start <= 5 && 5 <= w.end)).toBe(true);
    expect(plan.uncovered).toEqual([]);
  });

  test("a symbol only tests use still gets its test definition", () => {
    const idx = trackedRepo(files);
    const p = probe(idx, "# Bug\n\nThe `newMockFetcher()` helper shares one fetcher across tests.");
    const plan = buildCodeWindows(p.report, p.facts, idx);
    expect(plan.windows.find((w) => w.symbol === "newMockFetcher")).toMatchObject({ kind: "definition", file: "pkg/client/client_test.go" });
  });
});

describe("functions get windows before type declarations", () => {
  test("isDeclarationOnly tells a type or constant from code that runs", () => {
    expect(isDeclarationOnly("type PodSpecAlpha struct {", "PodSpecAlpha")).toBe(true);
    expect(isDeclarationOnly("export interface Options {", "Options")).toBe(true);
    expect(isDeclarationOnly("const MaxDepth = 16", "MaxDepth")).toBe(true);
    expect(isDeclarationOnly("export const handle = async (req) => {", "handle")).toBe(false);
    expect(isDeclarationOnly("func (s *Server) HandleSpec(spec PodSpecAlpha) error {", "HandleSpec")).toBe(false);
  });

  test("eight struct names can't push the function the report is about past the window cap", () => {
    const types = ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot", "Golf", "Hotel"].map((n) => `PodSpec${n}`);
    const idx = trackedRepo({
      "api/types.go": `package api\n\n${types.map((t) => `type ${t} struct {\n\tName string\n}\n`).join("\n")}`,
      "pkg/admit/handler.go": "package admit\n\nfunc HandleSpec(spec PodSpecAlpha) error {\n\treturn nil\n}\n",
    });
    const text = `# Admission bypass\n\nThe ${types.map((t) => `\`${t}\``).join(", ")} types reach \`HandleSpec()\`, which never checks the name.`;
    const p = probe(idx, text);
    const plan = buildCodeWindows(p.report, p.facts, idx);
    expect(plan.windows).toHaveLength(MAX_WINDOWS);
    expect(plan.windows[0]).toMatchObject({ symbol: "HandleSpec", file: "pkg/admit/handler.go", kind: "definition" });
    expect(plan.uncovered).toEqual(["PodSpecHotel"]);
  });
});
