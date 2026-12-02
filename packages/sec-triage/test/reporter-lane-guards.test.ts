import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asRecord, createStubJevRunner, type JevRunner } from "@goodhunch/core";
import { indexRepo, loadSecurityPolicy, parseReport, verifyReport } from "../src/deterministic.ts";
import { renderTemplate } from "../src/templates.ts";
import { planTriage, triageReport } from "../src/triage.ts";
import { fromText, git, gitRepo, load, noulFor, policy, type NoulValues } from "./helpers.ts";

const codes = (r: { reasons: readonly { code: string }[] }) => r.reasons.map((x) => x.code);

function tempRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "sec-triage-guards-"));
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(root, dirname(rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  return root;
}

/** Answers every Noul from `values`, with per-window and per-scope-item overrides. */
function perWindow(params: {
  readonly values?: NoulValues;
  readonly byFile?: Readonly<Record<string, NoulValues>>;
  readonly bySymbol?: Readonly<Record<string, NoulValues>>;
  readonly scopes?: Readonly<Record<number, number>>;
}): JevRunner {
  return createStubJevRunner((req) => {
    const citation = asRecord(asRecord(req.state)?.citation);
    const file = typeof citation?.file === "string" ? citation.file : null;
    const symbol = typeof citation?.symbol === "string" ? citation.symbol : null;
    const values = {
      ...params.values,
      ...(file !== null ? params.byFile?.[file] : undefined),
      ...(symbol !== null ? params.bySymbol?.[symbol] : undefined),
    };
    const out: Record<string, unknown> = {};
    for (const id of Object.keys(req.questions)) {
      const scope = /^scope_(\d+)$/.exec(id);
      const fixed = scope?.[1] !== undefined ? params.scopes?.[Number(scope[1])] : undefined;
      out[id] = { type: "noul", noul: fixed ?? noulFor(id, values) };
    }
    return { model: "jev-1.14.0", answers: out as never, usage: { input_tokens: 100, output_tokens: 0 } };
  });
}

const AGAINST: NoulValues = { matches: 0.1, repro_steps: 0.1, repro_output: 0.1 };

describe("the reporter lane needs affirmative evidence against the claim", () => {
  test("a terse report citing a file from an older release escalates without any code window", async () => {
    const probe = fromText(
      "# Crash in route matcher\n\nThe `matchRoute()` function in src/router/match.ts:40 recurses without a depth limit, so a deeply nested path crashes the server.",
    );
    expect(probe.facts.paths[0]?.status).toBe("missing");
    expect(planTriage(probe).windows).toHaveLength(0);
    const result = await triageReport(probe, { runner: perWindow({ values: AGAINST }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-needs-contradicting-window");
  });

  const root = tempRepo({
    "src/server.ts": "export function handle(req: string) {\n  return req.trim();\n}\n",
    "src/a/util.ts": "export const a = 1;\n",
    "src/b/util.ts": "export const b = 2;\n",
  });
  const idx = indexRepo(root, { useGit: false });
  const triage = (text: string) => {
    const report = parseReport(text, { id: "probe" });
    const facts = verifyReport(report, idx, null);
    return { report, facts, policy: null, repo: idx };
  };
  const base = "# Bug\n\nThe `handle()` function in src/server.ts:2 passes the request to `legacyHelper()` in src/legacy/router.ts without a check.";

  test("a contradicting window with absent citations still reaches the reporter", async () => {
    const result = await triageReport(triage(base), { runner: perWindow({ values: AGAINST }), mode: "stub" });
    expect(result.lane).toBe("request-repro-template");
  });

  test("an ambiguous citation blocks the reporter lane", async () => {
    const probe = triage(`${base}\n\nThe same input also reaches util.ts.`);
    expect(probe.facts.paths.find((p) => p.path === "util.ts")?.status).toBe("ambiguous");
    const result = await triageReport(probe, { runner: perWindow({ values: AGAINST }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("citation-ambiguous");
  });

  test("a GitHub link that doesn't verify may name another revision and blocks the reporter lane", async () => {
    const probe = triage(`${base}\n\nSee https://github.com/o/r/blob/v1.0.0/src/legacy/router.ts#L10 for the old copy.`);
    const result = await triageReport(probe, { runner: perWindow({ values: AGAINST }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("citation-may-be-other-revision");
  });
});

describe("both scope checks must name the same SECURITY.md item", () => {
  const headers = 2;
  const flood = 1;
  expect(policy?.outOfScope[headers]).toContain("browser security headers");
  expect(policy?.outOfScope[flood]).toContain("request floods");
  const text =
    "# Missing browser security headers\n\nThe `handleRequest()` function in src/server.ts:5 never sets browser security headers such as `X-Frame-Options` or `Content-Security-Policy` on the development server.\n\n## Steps\n\nOpen the page in a frame and watch it load.";

  test("word overlap on one item and Jev on another escalates", async () => {
    const probe = fromText(text);
    expect(probe.facts.threatModel.outOfScopeMatches.map((m) => m.item)).toEqual([policy?.outOfScope[headers] ?? ""]);
    const runner = perWindow({ values: { repro_steps: 0.9 }, scopes: { [headers]: 0.1, [flood]: 0.9 } });
    const result = await triageReport(probe, { runner, mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
  });

  test("agreeing scope checks still escalate when Jev reads reproduction steps", async () => {
    const runner = perWindow({ values: { repro_steps: 0.9 }, scopes: { [headers]: 0.9 } });
    const result = await triageReport(fromText(text), { runner, mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reproduction-present");
  });

  test("agreeing scope checks without reproduction steps reach the reporter", async () => {
    const runner = perWindow({ values: { repro_steps: 0.1 }, scopes: { [headers]: 0.9 } });
    const result = await triageReport(fromText(text), { runner, mode: "stub" });
    expect(result.lane).toBe("request-repro-template");
    expect(codes(result)).toContain("reporter-out-of-scope");
  });
});

describe("anchored and bare paths resolve only to the file they name", () => {
  const root = tempRepo({
    "nested/lib/sample.ts": "export const sample = 1;\n",
    "demo.ts": "export const demo = 1;\n",
    "src/demo.ts": "export const demo = 2;\n",
  });
  const idx = indexRepo(root, { useGit: false });
  const check = (text: string) => verifyReport(parseReport(text, { id: "p" }), idx, null).paths;

  test("a ./ path doesn't fall back to a nested file with the same tail", () => {
    const [p] = check("See `./lib/sample.ts:1`.");
    expect(p?.resolvedPath).not.toBe("nested/lib/sample.ts");
    expect(p?.status).toBe("ambiguous");
  });

  test("a GitHub blob path is relative to the repository root", () => {
    const [p] = check("See https://github.com/o/r/blob/main/lib/sample.ts#L1.");
    expect(p?.source).toBe("github-url");
    expect(p?.resolvedPath).not.toBe("nested/lib/sample.ts");
  });

  test("a bare name shared by two tracked files is ambiguous", () => {
    const [p] = check("See `demo.ts:1`.");
    expect(p?.status).toBe("ambiguous");
    expect(p?.candidates).toBe(2);
  });

  test("an anchored ./ name picks the root file", () => {
    const [p] = check("See `./demo.ts:1`.");
    expect(p?.status).toBe("found");
    expect(p?.resolvedPath).toBe("demo.ts");
  });

  test("an unanchored tail still finds the one nested file", () => {
    const [p] = check("See `lib/sample.ts:1`.");
    expect(p?.resolvedPath).toBe("nested/lib/sample.ts");
    expect(p?.resolution).toBe("suffix");
  });
});

describe("fast track is decided per window with inclusive thresholds", () => {
  test("one unclear window blocks fast track even when the others support", async () => {
    const runner = perWindow({ byFile: { "src/server.ts": { shown: 0.5 } } });
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "stub" });
    expect(result.jev?.citations.some((c) => c.verdict === "unclear")).toBe(true);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("band-partial-evidence");
  });

  test("three windows at exactly the high threshold fast-track", async () => {
    const probe = fromText(
      "# Traversal\n\nThe `resolveStaticPath()` helper at src/static.ts:6 joins the decoded request path. `negotiateLanguage()` at src/headers.ts:22 and `parseQuery()` at src/query.ts:5 also take request input.\n\n## Steps to reproduce\n\n```sh\ncurl http://localhost:8080/static/..%2f..%2fetc%2fpasswd\n```\n\n## Observed output\n\nThe server prints the passwd file.",
    );
    const plan = planTriage(probe);
    expect(plan.windows).toHaveLength(3);
    const at = 0.7;
    const result = await triageReport(probe, {
      runner: perWindow({ values: { shown: at, matches: at, defines: at, repro_steps: at, repro_output: at } }),
      mode: "stub",
    });
    expect(result.jev?.citations.every((c) => c.verdict === "supports")).toBe(true);
    expect(result.lane).toBe("fast-track-maintainer");
  });

  test("a window at exactly the low threshold is unclear, not a contradiction", async () => {
    const result = await triageReport(load("10-header-crlf-injection.md"), {
      runner: perWindow({ values: { matches: 0.3, repro_steps: 0.1 } }),
      mode: "stub",
    });
    expect(result.jev?.citations.map((c) => c.verdict)).toEqual(["unclear"]);
    expect(result.lane).toBe("escalate-deep-review");
  });

  test("a window just below the low threshold contradicts the claim", async () => {
    const result = await triageReport(load("10-header-crlf-injection.md"), {
      runner: perWindow({ values: { matches: 0.29, repro_steps: 0.1 } }),
      mode: "stub",
    });
    expect(result.jev?.citations.map((c) => c.verdict)).toEqual(["contradicts"]);
    // The contradicting window is about `negotiateLanguage()`, not the absent line 388, so the report escalates.
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-needs-contradicting-window");
  });
});

describe("a line past the end of an exactly cited file counts as absent", () => {
  const text = "# Bug\n\nThe `resolveStaticPath()` helper at src/static.ts:9999 joins user paths without checking the root.";

  test("the tally counts it and Jev's contradiction sends it back", async () => {
    const probe = fromText(text);
    expect(probe.facts.summary.absent).toBe(1);
    const result = await triageReport(probe, { runner: perWindow({ values: AGAINST }), mode: "stub" });
    expect(result.lane).toBe("request-repro-template");
  });

  test("without a contradicting window the stale line stays with a maintainer", async () => {
    const result = await triageReport(fromText(text), { runner: perWindow({ values: { ...AGAINST, shown: 0.1 } }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
  });

  test("a bare file name guess doesn't count its line as absent", () => {
    const probe = fromText("# Bug\n\nThe `resolveStaticPath()` helper at static.ts:9999 joins user paths.");
    expect(probe.facts.paths[0]?.resolution).toBe("basename");
    expect(probe.facts.summary.absent).toBe(0);
  });
});

describe("observed output travels in its own field", () => {
  test("an Observed output section next to Steps to reproduce reaches repro_output", () => {
    const probe = fromText(
      "# Crash\n\nThe `parseQuery()` helper in src/query.ts:5 recurses.\n\n## Steps to reproduce\n\n```sh\ncurl 'http://localhost:8080/?a[a][a]=1'\n```\n\n## Observed output\n\nRangeError: Maximum call stack size exceeded",
    );
    const report = planTriage(probe).requests.find((r) => r.key === "report");
    const state = asRecord(report?.state.report);
    expect(state?.reproduction).not.toContain("RangeError");
    expect(state?.observed_output).toContain("RangeError: Maximum call stack size exceeded");
    expect(report?.questions.repro_output?.instructions).toContain("`report.observed_output`");
  });
});


describe("a cited range longer than its windows can cover counts as uncovered", () => {
  const body = Array.from({ length: 200 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n");
  const idx = indexRepo(tempRepo({ "src/big.ts": `${body}\n` }), { useGit: false });
  const triage = (range: string) => {
    const report = parseReport(
      `# Bug\n\nThe code in src/big.ts:${range} trusts the request body.\n\n## Steps to reproduce\n\n1. Send a crafted request.\n\n## Observed output\n\nThe server crashes.`,
      { id: "probe" },
    );
    return { report, facts: verifyReport(report, idx, null), policy: null, repo: idx };
  };
  const SUPPORT: NoulValues = { shown: 0.95, matches: 0.95, reaches: 0.95, repro_steps: 0.95, repro_output: 0.95 };

  test("a range longer than three windows blocks fast track with cited-evidence-omitted", async () => {
    const probe = triage("10-200");
    expect(planTriage(probe).uncovered).toContain("src/big.ts:10-200");
    const result = await triageReport(probe, { runner: perWindow({ values: SUPPORT }), mode: "stub" });
    expect(result.lane).not.toBe("fast-track-maintainer");
    expect(codes(result)).toContain("cited-evidence-omitted");
  });

  test("a long range that shares its start line with an earlier citation still counts as uncovered", () => {
    const report = parseReport(
      "# Bug\n\nThe code at src/big.ts:100 trusts the request body, and src/big.ts:100-200 shows the whole path.",
      { id: "probe" },
    );
    const probe = { report, facts: verifyReport(report, idx, null), policy: null, repo: idx };
    expect(planTriage(probe).uncovered).toContain("src/big.ts:100-200");
  });

  test("a range that fits one window stays covered", async () => {
    const probe = triage("100-110");
    expect(planTriage(probe).uncovered).not.toContain("src/big.ts:100-110");
    const result = await triageReport(probe, { runner: perWindow({ values: SUPPORT }), mode: "stub" });
    expect(codes(result)).not.toContain("cited-evidence-omitted");
  });
});

describe("fast track needs every cited line and every distinct claim, not every symbol window", () => {
  const traversal = () => load("01-static-path-traversal.md");

  test("six windows where only an incidental symbol window is unclear fast-track", async () => {
    const probe = traversal();
    expect(planTriage(probe).windows).toHaveLength(6);
    const runner = perWindow({ bySymbol: { decodeURIComponent: { matches: 0.64 } } });
    const result = await triageReport(probe, { runner, mode: "stub" });
    const verdicts = Object.fromEntries((result.jev?.citations ?? []).map((c) => [c.citation, c.verdict]));
    expect(verdicts.decodeURIComponent).toBe("unclear");
    expect(Object.values(verdicts).filter((v) => v === "supports")).toHaveLength(5);
    expect(result.jev?.support).toBe(0.9);
    expect(result.lane).toBe("fast-track-maintainer");
  });

  test("a cited-line window with an unclear match keeps support in the uncertain band", async () => {
    const runner = perWindow({ bySymbol: { resolveStaticPath: { matches: 0.64 } } });
    const result = await triageReport(traversal(), { runner, mode: "stub" });
    expect(result.jev?.citations.find((c) => c.kind === "cited-line")?.verdict).toBe("unclear");
    expect(result.band).toBe("uncertain");
    expect(result.lane).toBe("escalate-deep-review");
  });

  test("a cited-line window that may not show the code still blocks fast track", async () => {
    const runner = perWindow({ bySymbol: { resolveStaticPath: { shown: 0.5 } } });
    const result = await triageReport(traversal(), { runner, mode: "stub" });
    expect(result.jev?.citations.find((c) => c.kind === "cited-line")?.verdict).toBe("unclear");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("band-partial-evidence");
  });

  test("a definition window inside the cited window that makes its own claim must support it", async () => {
    const probe = traversal();
    const plan = planTriage(probe);
    const definition = plan.windows.find((w) => w.symbol === "readStaticFile");
    const cited = plan.windows.find((w) => w.kind === "cited-line");
    expect(definition?.kind).toBe("definition");
    expect(definition !== undefined && cited !== undefined && cited.start <= definition.start && definition.end <= cited.end).toBe(true);
    expect(definition?.claim).not.toBe(cited?.claim);
    const result = await triageReport(probe, { runner: perWindow({ bySymbol: { readStaticFile: { matches: 0.64 } } }), mode: "stub" });
    expect(result.jev?.citations.find((c) => c.citation === "readStaticFile")?.role).toBe("required");
    expect(result.lane).toBe("escalate-deep-review");
  });

  test("an incidental symbol window that contradicts the claim still blocks fast track", async () => {
    const runner = perWindow({ bySymbol: { decodeURIComponent: { matches: 0.1 } } });
    const result = await triageReport(traversal(), { runner, mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-blocked-by-contradiction");
  });
});

describe("fast track on strong code evidence needs no reproduction", () => {
  // A maintainer-style advisory with no PoC and no observed output.
  const advisory = () => load("04-parsequery-recursion-crash.md");
  const NO_REPRO: NoulValues = { repro_steps: 0.2, repro_output: 0.1, reaches: 0.9 };

  test("strong code evidence plus reachability fast-tracks a report with no reproduction", async () => {
    const probe = advisory();
    expect(probe.facts.repro.concrete).toBe(false);
    const result = await triageReport(probe, { runner: perWindow({ values: NO_REPRO }), mode: "stub" });
    expect(result.jev?.evidence.every((u) => u.supported && (u.reach ?? 0) >= 0.7)).toBe(true);
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).toContain("fast-track-strong-code-evidence");
    expect(codes(result)).not.toContain("fast-track-observed-reproduction");
    const template = renderTemplate(result, probe.facts, probe.policy);
    expect(template.id).toBe("maintainer-fast-track");
    expect(template.markdown).toContain("The report shows no run, so write the reproduction yourself.");
    expect(template.markdown).not.toContain("with the steps in the report");
  });

  test("the reproduction path fast-tracks below the strong-code reachability bar and records which path fired", async () => {
    const result = await triageReport(load("01-static-path-traversal.md"), { runner: perWindow({ values: { reaches: 0.5 } }), mode: "stub" });
    expect(result.lane).toBe("fast-track-maintainer");
    expect(codes(result)).toContain("fast-track-observed-reproduction");
    expect(codes(result)).not.toContain("fast-track-strong-code-evidence");
  });

  test("strong code evidence without outside input reaching the code escalates", async () => {
    const result = await triageReport(advisory(), { runner: perWindow({ values: { ...NO_REPRO, reaches: 0.5 } }), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-reachability");
    expect(codes(result)).toContain("fast-track-needs-reproduction");
  });

  test("one unit whose supporting window shows no outside input escalates", async () => {
    const runner = perWindow({ values: NO_REPRO, bySymbol: { handleRequest: { reaches: 0.2 } } });
    const result = await triageReport(advisory(), { runner, mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-reachability");
  });

  test("one unclear required unit escalates", async () => {
    const runner = perWindow({ values: NO_REPRO, bySymbol: { handleRequest: { matches: 0.5 } } });
    const result = await triageReport(advisory(), { runner, mode: "stub" });
    expect(result.jev?.citations.find((c) => c.symbol === "handleRequest")?.verdict).toBe("unclear");
    expect(result.lane).toBe("escalate-deep-review");
  });

  test("a window that contradicts its claim escalates even when its unit has another supporting window", async () => {
    // parseQuery and assignPath share one claim, so parseQuery alone still supports the unit.
    const runner = perWindow({ values: NO_REPRO, bySymbol: { assignPath: { matches: 0.1 } } });
    const result = await triageReport(advisory(), { runner, mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.jev?.evidence.every((u) => u.supported)).toBe(true);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-blocked-by-contradiction");
  });

  test("uncovered evidence escalates without a reproduction", async () => {
    const body = Array.from({ length: 200 }, (_, i) => `export const v${i + 1} = ${i + 1};`).join("\n");
    const idx = indexRepo(tempRepo({ "src/big.ts": `${body}\n` }), { useGit: false });
    const report = parseReport("# Bug\n\nThe code at src/big.ts:5 and src/big.ts:10-200 trusts the request body.", { id: "probe" });
    const probe = { report, facts: verifyReport(report, idx, null), policy: null, repo: idx };
    expect(planTriage(probe).uncovered).toContain("src/big.ts:10-200");
    const result = await triageReport(probe, { runner: perWindow({ values: { ...NO_REPRO, reaches: 0.95 } }), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("cited-evidence-omitted");
  });

  test("a supporting window plus an out-of-scope match at or above high escalates", async () => {
    const probe = advisory();
    expect(probe.facts.threatModel.outOfScopeMatches).toHaveLength(0);
    const result = await triageReport(probe, { runner: perWindow({ values: NO_REPRO, scopes: { 1: 0.7 } }), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("out-of-scope-likely");
  });

  test("a slop report citing real code whose windows don't support the claim never fast-tracks", async () => {
    for (const matches of [0.5, 0.1]) {
      const runner = perWindow({ values: { ...NO_REPRO, matches, reaches: 0.95 } });
      const result = await triageReport(load("11-etag-weak-session-token.md"), { runner, mode: "stub" });
      expect(result.jev?.citations.length).toBeGreaterThan(0);
      expect(result.lane).toBe("escalate-deep-review");
      expect(codes(result)).not.toContain("fast-track-strong-code-evidence");
    }
  });
});

describe("SECURITY.md items are compared by their position, not their first characters", () => {
  const prefix = "operator ".repeat(40);
  const security = `# Security\n\n## Out of scope\n\n- ${prefix}quantum zebra marmalade\n- ${prefix}missing browser security headers such as frame options\n`;
  const root = tempRepo({
    "SECURITY.md": security,
    "src/server.ts": "export function handleRequest(req: string) {\n  return req.trim();\n}\n",
    "src/a/util.ts": "export const a = 1;\n",
    "src/b/util.ts": "export const b = 2;\n",
  });
  const idx = indexRepo(root, { useGit: false });
  const pol = loadSecurityPolicy(idx);
  const text = "# Missing browser security headers\n\nThe `handleRequest()` function in src/server.ts:2 never sets browser security headers such as frame options.";
  const triage = (body: string) => {
    const report = parseReport(body, { id: "probe" });
    return { report, facts: verifyReport(report, idx, pol), policy: pol, repo: idx };
  };

  test("two items with the same first 300 characters stay distinct", async () => {
    expect(pol?.outOfScope).toHaveLength(2);
    expect(pol?.outOfScope[0]?.slice(0, 300)).toBe(pol?.outOfScope[1]?.slice(0, 300));
    const probe = triage(text);
    expect(probe.facts.threatModel.outOfScopeMatches.map((m) => m.index)).toEqual([1]);
    const runner = perWindow({ values: { repro_steps: 0.1 }, scopes: { 0: 0.9, 1: 0.1 } });
    const result = await triageReport(probe, { runner, mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-scope-items-disagree");
  });

  test("the reporter template quotes the full item both checks named", async () => {
    const probe = triage(text);
    const runner = perWindow({ values: { repro_steps: 0.1 }, scopes: { 0: 0.1, 1: 0.9 } });
    const result = await triageReport(probe, { runner, mode: "stub" });
    expect(result.lane).toBe("request-repro-template");
    expect(result.jev?.report.outOfScope[1]?.item).toBe(pol?.outOfScope[1] ?? "");
    const rendered = renderTemplate(result, probe.facts, pol);
    expect(rendered.markdown).toContain("frame options");
    expect(rendered.markdown).not.toContain("quantum zebra");
  });

  test("an ambiguous citation blocks the out-of-scope route", async () => {
    const probe = triage(`${text}\n\nThe same gap shows in util.ts.`);
    const runner = perWindow({ values: { repro_steps: 0.1 }, scopes: { 0: 0.1, 1: 0.9 } });
    const result = await triageReport(probe, { runner, mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("citation-ambiguous");
  });
});

describe("a GitHub blob link verifies only against this repository at a confirmed revision", () => {
  const root = gitRepo();
  git(root, "remote", "add", "origin", "https://github.com/acme/app.git");
  writeFileSync(join(root, "src", "util.ts"), "export const util = 1;\n");
  git(root, "add", "src/util.ts");
  git(root, "commit", "-q", "-m", "one");
  git(root, "tag", "v1");
  writeFileSync(join(root, "src", "app.ts"), "export function handle() {}\nexport function second() {}\n");
  git(root, "add", "src/app.ts");
  git(root, "commit", "-q", "-m", "two");
  const head = git(root, "rev-parse", "HEAD").stdout.trim();
  const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim();
  const idx = indexRepo(root);
  const check = (url: string) => verifyReport(parseReport(`# Bug\n\nSee ${url}.`, { id: "p" }), idx, null).paths[0];

  test("a link into this repository at HEAD or the checked-out branch verifies", () => {
    expect(check(`https://github.com/acme/app/blob/${head}/src/app.ts#L2`)?.status).toBe("found");
    expect(check(`https://github.com/Acme/App/blob/${head.slice(0, 10)}/src/app.ts#L2`)?.status).toBe("found");
    expect(check(`https://github.com/acme/app/blob/${branch}/src/app.ts#L2`)?.status).toBe("found");
  });

  test("an older tag verifies only when the cited file is unchanged since", () => {
    expect(check("https://github.com/acme/app/blob/v1/src/util.ts#L1")?.status).toBe("found");
    const changed = check("https://github.com/acme/app/blob/v1/src/app.ts#L2");
    expect(changed?.status).toBe("unresolved");
    expect(changed?.resolvedPath).toBeNull();
  });

  test("a link into another repository doesn't verify against a matching local path", () => {
    const other = check(`https://github.com/someone/else/blob/${head}/src/app.ts#L1`);
    expect(other?.status).toBe("unresolved");
    expect(other?.resolvedPath).toBeNull();
  });

  test("an unknown ref doesn't verify and isn't counted as absent", () => {
    const report = parseReport("# Bug\n\nSee https://github.com/acme/app/blob/v9.9.9/src/gone/router.ts#L4.", { id: "p" });
    const facts = verifyReport(report, idx, null);
    expect(facts.paths[0]?.status).toBe("unresolved");
    expect(facts.summary.absent).toBe(0);
    expect(facts.summary.verified).toBe(0);
  });

  test("an unresolved old link blocks the out-of-scope route", async () => {
    const text =
      "# Missing browser security headers\n\nThe `handleRequest()` function in https://github.com/o/r/blob/v1.0.0/src/server.ts#L5 never sets browser security headers such as `X-Frame-Options` or `Content-Security-Policy` on the development server.\n\n## Steps\n\nOpen the page in a frame and watch it load.";
    const probe = fromText(text);
    expect(probe.facts.paths.find((p) => p.source === "github-url")?.status).toBe("unresolved");
    const runner = perWindow({ values: { repro_steps: 0.1 }, scopes: { 2: 0.9 } });
    const result = await triageReport(probe, { runner, mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("citation-may-be-other-revision");
  });
});

describe("expected output never travels as observed output", () => {
  const body =
    "The `parseQuery()` helper in src/query.ts:5 recurses.\n\n## Steps to reproduce\n\n```sh\ncurl 'http://localhost:8080/?a[a][a]=1'\n```\n\n## Expected output\n\nThe server answers 400 Bad Request.";
  const reportState = (text: string) => planTriage(fromText(text)).requests.find((r) => r.key === "report");

  test("a report with steps and only an Expected output section has no observed_output", () => {
    const report = reportState(`# Recursion in parseQuery\n\n${body}`);
    expect(asRecord(report?.state.report)?.observed_output).toBeUndefined();
    expect(report?.questions.repro_output?.instructions).not.toContain("`report.observed_output`");
  });

  test("a title such as Crash keeps its section in the summary", () => {
    const report = asRecord(reportState(`# Crash\n\n${body}`)?.state.report);
    expect(report?.observed_output).toBeUndefined();
    expect(report?.summary).toContain("recurses");
  });
});
