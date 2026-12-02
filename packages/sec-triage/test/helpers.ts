import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asRecord, createStubJevRunner, type JevRunner } from "@goodhunch/core";
import { indexRepo, loadSecurityPolicy, parseReport, readReportFile, verifyReport } from "../src/deterministic.ts";

export const FIXTURES = join(import.meta.dir, "..", "fixtures");
export const repo = indexRepo(join(FIXTURES, "repo"));
export const policy = loadSecurityPolicy(repo);

export function load(file: string) {
  const report = readReportFile(join(FIXTURES, "reports", file));
  return { report, facts: verifyReport(report, repo, policy), policy, repo };
}

/**
 * A slop report whose one claim names both a real line and a line past the end of a real file, so
 * a window that contradicts that claim addresses the absent citation too.
 */
export const PAIRED_ABSENCE_REPORT =
  "# Header injection\n\nThe `negotiateLanguage()` helper at src/headers.ts:22 passes the header to `writeSafeHeader()` at src/server.ts:97, which may allow cache poisoning and lets an attacker smuggle a second response.";

export function fromText(text: string) {
  const report = parseReport(text, { id: "probe" });
  return { report, facts: verifyReport(report, repo, policy), policy, repo };
}

export interface NoulValues {
  readonly defines?: number;
  readonly shown?: number;
  readonly matches?: number;
  readonly reaches?: number;
  readonly impact?: number;
  readonly repro_steps?: number;
  readonly repro_output?: number;
  /** Answer for every `scope_<k>` question. */
  readonly scope?: number;
}

const DEFAULTS: Required<NoulValues> = {
  defines: 0.9,
  shown: 0.9,
  matches: 0.9,
  reaches: 0.8,
  impact: 0.9,
  repro_steps: 0.9,
  repro_output: 0.8,
  scope: 0.1,
};

/** The value a stub returns for one question id. */
export function noulFor(id: string, values: NoulValues = {}): number {
  const v = { ...DEFAULTS, ...values };
  if (id.startsWith("scope_")) return v.scope;
  if (/^impact_\d+$/.test(id)) return v.impact;
  if (id in v) return v[id as keyof NoulValues] as number;
  throw new Error(`no stub value for question ${id}`);
}

/** A stub that answers every Noul with fixed values, by question id. Defaults support the report. */
export function answering(values: NoulValues = {}): JevRunner {
  return createStubJevRunner((req) => {
    const out: Record<string, unknown> = {};
    for (const id of Object.keys(req.questions)) out[id] = { type: "noul", noul: noulFor(id, values) };
    return { model: "jev-1.14.0", answers: out as never, usage: { input_tokens: 100, output_tokens: 0 } };
  });
}

/** An override for the windows whose code contains `code`, or for the `impact_<i>` questions whose harm contains `impact`. */
export interface HarmOverride {
  readonly code?: string;
  readonly impact?: string;
  readonly values: NoulValues;
}

/**
 * Answers every Noul from `values`. An override with `impact` applies only to the impact
 * questions about a harm that contains it, so each stated harm can get its own answer.
 */
export function byHarm(values: NoulValues, overrides: readonly HarmOverride[] = []): JevRunner {
  return createStubJevRunner((req) => {
    const citation = asRecord(asRecord(req.state)?.citation);
    const code = typeof citation?.code === "string" ? citation.code : "";
    const harms = Array.isArray(citation?.impacts) ? citation.impacts : [];
    const out: Record<string, unknown> = {};
    for (const id of Object.keys(req.questions)) {
      const index = /^impact_(\d+)$/.exec(id)?.[1];
      const harm = index === undefined ? null : String(harms[Number(index)] ?? "");
      const hits = overrides.filter(
        (o) => (o.code === undefined || code.includes(o.code)) && (o.impact === undefined || (harm !== null && harm.includes(o.impact))),
      );
      out[id] = { type: "noul", noul: noulFor(id, Object.assign({}, values, ...hits.map((h) => h.values)) as NoulValues) };
    }
    return { model: "jev-1.14.0", answers: out as never, usage: { input_tokens: 100, output_tokens: 0 } };
  });
}

/** A stub whose answer for one question id is replaced, including with malformed values. */
export function replacing(id: string, value: unknown, values: NoulValues = {}): JevRunner {
  return createStubJevRunner((req) => {
    const out: Record<string, unknown> = {};
    for (const q of Object.keys(req.questions)) out[q] = q === id ? value : { type: "noul", noul: noulFor(q, values) };
    return { model: "jev-1.14.0", answers: out as never, usage: { input_tokens: 100, output_tokens: 0 } };
  });
}

/** A supporting stub whose response envelope (model and usage) can be replaced or dropped. */
export function fastTrack(opts: { model?: unknown; usage?: unknown; omitModel?: boolean } = {}): JevRunner {
  const model = opts.omitModel ? undefined : "model" in opts ? opts.model : "jev-1.14.0";
  const usage = "usage" in opts ? opts.usage : { input_tokens: 10, output_tokens: 0 };
  return createStubJevRunner((req) => {
    const out: Record<string, unknown> = {};
    for (const id of Object.keys(req.questions)) out[id] = { type: "noul", noul: noulFor(id) };
    return { model, answers: out, usage } as never;
  });
}

export function git(root: string, ...args: string[]) {
  return spawnSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
  });
}

/** A fresh Git checkout in a temp directory with `src/app.ts` staged. */
export function gitRepo(): string {
  const root = mkdtempSync(join(tmpdir(), "sec-triage-git-"));
  if (git(root, "init", "-q").status !== 0) throw new Error("git init failed in test fixture");
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "src", "app.ts"), "export function handle() {}\n");
  git(root, "add", "src/app.ts");
  return root;
}
