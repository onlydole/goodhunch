import { describe, expect, test } from "bun:test";
import { createStubJevRunner, type JevRunner, type JevRunnerOptions, type Questions, type SystemOneRequest } from "@goodhunch/core";
import { parseReport, verifyReport, type DeterministicFacts } from "../src/deterministic.ts";
import { createFactsStubRunner, stubAnswer } from "../src/stub.ts";
import { renderTemplate, TEMPLATE_FOOTER } from "../src/templates.ts";
import { buildCitationQuestions, buildReportQuestions, MAX_WINDOWS, planTriage, triageReport } from "../src/triage.ts";
import { answering, fromText, load, PAIRED_ABSENCE_REPORT, policy, repo, replacing } from "./helpers.ts";

const codes = (r: { reasons: readonly { code: string }[] }) => r.reasons.map((x) => x.code);

describe("fail-closed safety", () => {
  test("routes to escalate-deep-review when Jev throws", async () => {
    const runner = createStubJevRunner(() => {
      throw new Error("503 upstream unavailable");
    });
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(result.decidedBy).toBe("fail-closed");
    expect(result.band).toBe("uncertain");
    expect(result.failure?.error).toContain("503");
    expect(codes(result)).toEqual(["jev-failure"]);
  });

  test("routes to escalate-deep-review when the runner rejects instead of returning a failure", async () => {
    const runner: JevRunner = { evaluate: () => Promise.reject(new Error("socket hang up")) };
    const result = await triageReport(load("05-startup-hook-rce.md"), { runner, mode: "live" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(result.failure?.error).toBe("socket hang up");
  });

  test("routes to escalate-deep-review on timeout and aborts the request", async () => {
    let aborted = false;
    const runner: JevRunner = {
      evaluate: (_req, options?: JevRunnerOptions) =>
        new Promise(() => {
          options?.signal?.addEventListener("abort", () => {
            aborted = true;
          });
        }),
    };
    const result = await triageReport(load("02-accept-language-redos.md"), { runner, mode: "live", deadlineMs: 25 });
    expect(result.lane).toBe("escalate-deep-review");
    expect(result.decidedBy).toBe("fail-closed");
    expect(result.failure?.error).toContain("deadline");
    expect(aborted).toBe(true);
  });

  test("one failed request out of several fails the whole triage closed", async () => {
    let call = 0;
    const base = createFactsStubRunner();
    const runner: JevRunner = {
      evaluate: (req, opts) => {
        call += 1;
        return call === 2 ? Promise.resolve({ ok: false, error: "rate limited", status: 429, latencyMs: 1 }) : base.evaluate(req, opts);
      },
    };
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "stub" });
    expect(result.decidedBy).toBe("fail-closed");
    expect(result.failure?.status).toBe(429);
  });

  test("routes to escalate-deep-review on malformed answers", async () => {
    const result = await triageReport(load("01-static-path-traversal.md"), { runner: replacing("matches", { type: "noul", noul: 9 }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)[0]).toBe("jev-malformed-response");
  });
});

describe("routing combines atomic answers in code", () => {
  test("fast-tracks when every window supports the claim and Jev reads a reproduction", async () => {
    const result = await triageReport(load("01-static-path-traversal.md"), { runner: answering(), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("fast-track-maintainer");
  });

  test("escalates when support lands between the thresholds", async () => {
    const result = await triageReport(load("01-static-path-traversal.md"), { runner: answering({ matches: 0.5 }), mode: "stub" });
    expect(result.band).toBe("uncertain");
    expect(result.lane).toBe("escalate-deep-review");
  });

  test("won't fast-track without a reproduction Jev can read or outside input reaching the code", async () => {
    const result = await triageReport(load("01-static-path-traversal.md"), { runner: answering({ repro_steps: 0.5, reaches: 0.5 }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-reproduction");
  });

  test("won't fast-track steps that show no observed output", async () => {
    // Shaped like a PoC that says "observe the crash" but shows none.
    const result = await triageReport(load("01-static-path-traversal.md"), { runner: answering({ repro_output: 0.2, reaches: 0.5 }), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-reproduction");
  });

  test("a low Jev answer alone never sends a verified report to the reporter", async () => {
    for (const file of ["02-accept-language-redos.md", "04-parsequery-recursion-crash.md"]) {
      const result = await triageReport(load(file), { runner: answering({ matches: 0.05, repro_steps: 0.05 }), mode: "stub" });
      expect(result.band).toBe("clear");
      expect(result.lane).toBe("escalate-deep-review");
      expect(codes(result)).toContain("reporter-lane-needs-deterministic-support");
    }
  });

  test("keeps a verified, concrete report with a policy match on the maintainer side", async () => {
    const result = await triageReport(load("06-request-flood-dos.md"), { runner: answering({ matches: 0.1, scope: 0.9 }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toEqual(expect.arrayContaining(["out-of-scope-likely", "floor-verified-concrete-report"]));
  });

  test("lets a verified report without a repro and with an agreeing policy match use the reporter template", async () => {
    const result = await triageReport(load("07-missing-frame-options.md"), { runner: answering({ scope: 0.9, repro_steps: 0.1 }), mode: "stub" });
    expect(result.lane).toBe("request-repro-template");
    expect(codes(result)).toContain("reporter-out-of-scope");
  });

  test("a SECURITY.md word match without Jev's agreement escalates", async () => {
    const result = await triageReport(load("07-missing-frame-options.md"), { runner: answering({ scope: 0.5, matches: 0.5 }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-needs-agreeing-jev");
  });

  test("refuses to fast-track when a cited line does not verify", async () => {
    const result = await triageReport(load("10-header-crlf-injection.md"), { runner: answering(), mode: "stub" });
    expect(result.band).toBe("flag");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("fast-track-needs-verified-citations");
  });

  test("sends impossible citations to the template only when Jev also finds no supporting code", async () => {
    const agree = await triageReport(fromText(PAIRED_ABSENCE_REPORT), { runner: answering({ matches: 0.1, repro_steps: 0.1 }), mode: "stub" });
    expect(agree.lane).toBe("request-repro-template");
    expect(codes(agree)).toContain("reporter-cited-code-absent");
    const unsure = await triageReport(fromText(PAIRED_ABSENCE_REPORT), { runner: answering({ matches: 0.5, repro_steps: 0.1 }), mode: "stub" });
    expect(unsure.lane).toBe("escalate-deep-review");
    expect(codes(unsure)).toContain("reporter-lane-needs-agreeing-jev");
  });

  test("a line past the end and a contradiction about another claim escalate", async () => {
    const result = await triageReport(load("10-header-crlf-injection.md"), { runner: answering({ matches: 0.1, repro_steps: 0.1 }), mode: "stub" });
    expect(result.jev?.citations.map((c) => c.verdict)).toEqual(["contradicts"]);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-needs-contradicting-window");
  });

  test("every report reaches Jev, even when every citation is missing", async () => {
    let calls = 0;
    const runner = createStubJevRunner((req) => {
      calls += 1;
      return stubAnswer(req);
    });
    const result = await triageReport(load("09-user-repository-sqli.md"), { runner, mode: "stub" });
    expect(calls).toBeGreaterThan(0);
    expect(result.decidedBy).toBe("jev");
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reporter-lane-needs-contradicting-window");
  });

  test("reproduction steps Jev doesn't rule out keep a report with a maintainer", async () => {
    const result = await triageReport(load("12-jwt-alg-none.json"), { runner: answering({ repro_steps: 0.5 }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("reproduction-present");
  });

  test("an absent option name alone is not strong evidence against a report", async () => {
    // Shaped like a maintainer advisory that names the option its fix adds.
    const probe = fromText("# DoS\n\nA body parser such as `express.json()` does not cap the body. The fix adds a `maxRequestBodySize` option to `handleRequest()`.");
    expect(probe.report.citedPaths).toHaveLength(0);
    expect(probe.facts.symbols.find((s) => s.name === "maxRequestBodySize")?.status).toBe("missing");
    const result = await triageReport(probe, { runner: answering({ matches: 0.05, shown: 0.05, repro_steps: 0.05 }), mode: "stub" });
    expect(result.lane).toBe("escalate-deep-review");
  });

  test("rejects invalid thresholds before calling Jev", async () => {
    await expect(
      triageReport(load("01-static-path-traversal.md"), { runner: createFactsStubRunner(), mode: "stub", thresholds: { low: 0.8, high: 0.2 } }),
    ).rejects.toThrow(RangeError);
  });

  test("rejects prototype-inherited thresholds before calling Jev", async () => {
    let calls = 0;
    const runner = createStubJevRunner((req) => {
      calls += 1;
      return stubAnswer(req);
    });
    const inherited = Object.create({ low: 0.35, high: 0.7 }) as { low: number; high: number };
    await expect(triageReport(load("01-static-path-traversal.md"), { runner, mode: "stub", thresholds: inherited })).rejects.toThrow(RangeError);
    expect(calls).toBe(0);
  });
});

describe("small structured requests", () => {
  test("sends one report request and one request per code window, all Nouls, without long context", async () => {
    const seen: SystemOneRequest<Questions>[] = [];
    const seenOptions: (JevRunnerOptions | undefined)[] = [];
    const runner = createStubJevRunner((req, options) => {
      seen.push(req);
      seenOptions.push(options);
      return stubAnswer(req);
    });
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "stub" });
    expect(seen.length).toBe(1 + (result.context?.windows.length ?? 0));
    expect(result.cost.calls).toBe(seen.length);
    for (const req of seen) {
      expect(req.model).toBe("jev-1.14.0");
      for (const q of Object.values(req.questions)) expect(q.type).toBe("noul");
    }
    expect(seenOptions.every((o) => o?.enableLongContext === false)).toBe(true);
    const reportReq = seen.find((r) => "report" in (r.state as object));
    expect(Object.keys((reportReq?.state as { report: object }).report)).toEqual(["title", "summary", "reproduction"]);
    expect(Object.keys(reportReq?.questions ?? {})).toEqual(expect.arrayContaining(["repro_steps", "repro_output", "scope_0"]));
    const windowReq = seen.find((r) => "citation" in (r.state as object));
    expect(Object.keys((windowReq?.state as { citation: object }).citation)).toEqual(expect.arrayContaining(["file", "lines", "claim", "code"]));
  });

  test("a code window holds only the cited lines, numbered, plus the claim sentence", () => {
    const plan = planTriage(load("01-static-path-traversal.md"));
    const w = plan.windows.find((x) => x.citation === "src/static.ts:6");
    expect(w?.code).toContain(" 6|   return join(root, decodeURIComponent(requested));");
    expect(w?.claim.length).toBeGreaterThan(20);
    expect(w?.claim).not.toContain("```");
  });

  test("a line-less citation of a large file needs no whole-file view and doesn't escalate", async () => {
    // A 3,000-line file cited by name only. v1 counted it as evidence Jev couldn't see.
    const big = Array.from({ length: 3000 }, (_, i) => `// filler ${i + 1}`);
    big[2400] = "export function parseCookie(raw: string) { return raw.split(';'); }";
    const content = `${big.join("\n")}\n`;
    const bigRepo = { ...repo, files: [...repo.files, "src/cookie.ts"], read: (p: string) => (p === "src/cookie.ts" ? content : repo.read(p)) };
    const report = parseReport("# Cookie bug\n\n`parseCookie()` in src/cookie.ts splits on `;` without a length limit.\n\n```sh\ncurl -s http://localhost:8080/\n```", { id: "x" });
    const facts = verifyReport(report, bigRepo, null);
    expect(facts.paths[0]?.lineCount).toBe(3000);
    const result = await triageReport({ report, facts, policy: null, repo: bigRepo }, { runner: answering(), mode: "stub" });
    expect(result.context?.uncoveredCitations).toEqual([]);
    expect(result.context?.windows.find((w) => w.symbol === "parseCookie")?.lines).toBe("2398-2457");
    expect(result.lane).toBe("fast-track-maintainer");
  });

  test("citations past the window cap escalate as evidence Jev couldn't see", async () => {
    const names = Array.from({ length: MAX_WINDOWS + 2 }, (_, i) => `helperNumber${i}`);
    const content = names.map((n) => `export function ${n}() { return 1; }\n${"// pad\n".repeat(80)}`).join("");
    const many = { ...repo, files: [...repo.files, "src/many.ts"], read: (p: string) => (p === "src/many.ts" ? content : repo.read(p)) };
    const report = parseReport(`# Many\n\n${names.map((n) => `\`${n}()\` trusts the request.`).join(" ")}\n\n\`\`\`sh\ncurl -s http://x/\n\`\`\``, { id: "x" });
    const facts = verifyReport(report, many, null);
    const result = await triageReport({ report, facts, policy: null, repo: many }, { runner: answering(), mode: "stub" });
    expect(result.context?.windows).toHaveLength(MAX_WINDOWS);
    expect(result.context?.uncoveredCitations.length).toBe(2);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)).toContain("cited-evidence-omitted");
  });

  test("escalates instead of calling Jev when the report alone is oversized", async () => {
    const { facts, report } = load("01-static-path-traversal.md");
    const huge = { ...report, text: report.text + "A".repeat(900_000) };
    let calls = 0;
    const runner = createStubJevRunner((req) => {
      calls += 1;
      return stubAnswer(req);
    });
    const result = await triageReport({ report: huge, facts, policy, repo }, { runner, mode: "stub" });
    expect(calls).toBe(0);
    expect(result.lane).toBe("escalate-deep-review");
    expect(codes(result)[0]).toBe("deterministic-oversized-report");
  });

  test("question sets stay stable and point at named fields", () => {
    expect(Object.keys(buildCitationQuestions("definition"))).toEqual(["defines", "shown", "matches", "reaches"]);
    expect(Object.keys(buildCitationQuestions("cited-line"))).toEqual(["shown", "matches", "reaches"]);
    expect(Object.keys(buildReportQuestions({ outOfScopeItems: 2 }))).toEqual(["repro_steps", "repro_output", "scope_0", "scope_1"]);
    expect(Object.keys(buildReportQuestions({ outOfScopeItems: 0 }))).toEqual(["repro_steps", "repro_output"]);
    const all = [...Object.values(buildCitationQuestions("definition")), ...Object.values(buildReportQuestions({ outOfScopeItems: 1 }))];
    for (const q of all) {
      expect(String(q.instructions)).toMatch(/`(?:citation|report|threat_model)\.[\w.[\]]+`/);
      expect(q.criteria).toBeDefined();
    }
  });
});

describe("xray", () => {
  test("ranks report sections by how much they move the reproduction answer", async () => {
    const result = await triageReport(load("01-static-path-traversal.md"), { runner: createFactsStubRunner(), mode: "stub", xray: true });
    expect(result.xray?.ok).toBe(true);
    const top = result.xray?.result?.attributions.slice(0, 2).map((a) => a.chunkId) ?? [];
    expect(top.some((id) => id.includes("Steps to reproduce"))).toBe(true);
  });

  test("fails open without changing the lane when ablation errors", async () => {
    const base = createFactsStubRunner();
    const runner: JevRunner = {
      evaluate: (req, opts) =>
        typeof req.state === "string" ? Promise.resolve({ ok: false, error: "rate limited", status: 429, latencyMs: 1 }) : base.evaluate(req, opts),
    };
    const result = await triageReport(load("01-static-path-traversal.md"), { runner, mode: "stub", xray: true });
    expect(result.lane).toBe("fast-track-maintainer");
    expect(result.xray?.ok).toBe(false);
    expect(result.xray?.error).toContain("rate limited");
  });
});

describe("templates", () => {
  async function render(file: string) {
    return renderLoaded(load(file));
  }

  async function renderLoaded(loaded: ReturnType<typeof load>) {
    const result = await triageReport(loaded, { runner: createFactsStubRunner(), mode: "stub" });
    return { result, template: renderTemplate(result, loaded.facts as DeterministicFacts, policy, { projectName: "tinyserve" }) };
  }

  test("asks slop reporters for version, paths, and a minimal repro", async () => {
    const { template } = await renderLoaded(fromText(PAIRED_ABSENCE_REPORT));
    expect(template.id).toBe("reporter-request-repro-citations");
    expect(template.audience).toBe("reporter");
    expect(template.markdown).toContain("- [ ] `writeSafeHeader` was not found in any source file.");
    expect(template.markdown).toContain("1. The exact version, tag, or commit you tested.");
    expect(template.markdown).toContain(TEMPLATE_FOOTER);
  });

  test("quotes the matching SECURITY.md item for out-of-scope reports", async () => {
    const { template } = await render("07-missing-frame-options.md");
    expect(template.id).toBe("reporter-request-repro-threat-model");
    expect(template.markdown).toContain("> Missing browser security headers");
  });

  test("gives maintainers a deterministic checklist with every Jev answer", async () => {
    const { template } = await render("02-accept-language-redos.md");
    expect(template.id).toBe("maintainer-fast-track");
    expect(template.markdown).toContain("| Gives steps that reproduce the problem |");
    expect(template.markdown).toContain("#### Jev answers per cited window");
    expect(template.markdown).toContain("- [x] `LANGUAGE_RANGE`");
  });

  test("renders byte-identical output for the same input", async () => {
    const a = await render("10-header-crlf-injection.md");
    const b = await render("10-header-crlf-injection.md");
    expect(a.template.markdown).toBe(b.template.markdown);
  });

  test("reporter templates never echo report prose", async () => {
    const { template } = await renderLoaded(fromText(PAIRED_ABSENCE_REPORT));
    expect(template.audience).toBe("reporter");
    expect(template.markdown).not.toContain("smuggle");
    expect(template.markdown).not.toContain("cache poisoning");
    expect(template.markdown).not.toMatch(/[—;]/);
  });
});

describe("the matches question", () => {
  test("names existing guards as a reason to answer false", () => {
    const text = JSON.stringify(buildCitationQuestions("cited-line").matches);
    expect(text).toContain("a bounds check, input validation, or a safe constant in the code prevents the flaw the claim describes");
  });
});
