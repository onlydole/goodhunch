import { asRecord, createStubJevRunner, type JevRunner, type Questions, type SystemOneRequest, type SystemOneResult } from "@goodhunch/core";
import { definitionPattern, parseReport, sharedContentTokens, symbolParts } from "./deterministic.ts";

export const STUB_MODEL = "stub-facts-v2";

const SPECULATIVE = /\b(?:could|may|might|potentially|theoretically|in theory|possibly)\b/i;
const EXTERNAL_INPUT = /\b(?:request|header|url|query|input|network|body|client|remote|attacker|user-supplied|untrusted|response|peer)\b/i;

const round = (x: number): number => Math.round(x * 10_000) / 10_000;

function stripLineNumbers(code: string): string {
  return code.replace(/^\s*\d+\| ?/gm, "");
}

function word(w: string): RegExp {
  return new RegExp(String.raw`(?<![\w$])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\w$])`);
}

function leaf(name: string): string {
  return symbolParts(name).at(-1) ?? name;
}

function claimTerms(claim: string, symbol: string | null): string[] {
  const terms = new Set<string>();
  if (symbol !== null) terms.add(leaf(symbol));
  for (const m of claim.matchAll(/`([A-Za-z_$][\w$.:>-]*)(?:\(\))?`/g)) {
    const name = m[1];
    if (name !== undefined && !/\.\w{1,5}$/.test(name)) terms.add(leaf(name));
  }
  return [...terms];
}

function citationAnswer(id: string, citation: Record<string, unknown>): number {
  const code = stripLineNumbers(typeof citation.code === "string" ? citation.code : "");
  const claim = typeof citation.claim === "string" ? citation.claim : "";
  const symbol = typeof citation.symbol === "string" ? citation.symbol : null;
  const shown = claimTerms(claim, symbol).some((t) => word(t).test(code));
  if (id === "defines") return symbol !== null && definitionPattern(leaf(symbol)).test(code) ? 0.9 : 0.1;
  if (id === "shown") return shown ? 0.85 : 0.15;
  if (id === "matches") return shown && !SPECULATIVE.test(claim) ? 0.85 : 0.2;
  if (id === "reaches") return EXTERNAL_INPUT.test(claim) || EXTERNAL_INPUT.test(code) ? 0.8 : 0.35;
  const harm = /^impact_(\d+)$/.exec(id)?.[1];
  if (harm !== undefined) {
    const impact = Array.isArray(citation.impacts) ? citation.impacts[Number(harm)] : undefined;
    return shown && !SPECULATIVE.test(typeof impact === "string" ? impact : claim) ? 0.8 : 0.3;
  }
  throw new Error(`stub runner has no rule for citation question ${id}`);
}

function reportAnswer(id: string, state: Record<string, unknown>): number {
  const report = asRecord(state.report);
  const reproduction = typeof report?.reproduction === "string" ? report.reproduction : "";
  const observed = typeof report?.observed_output === "string" ? report.observed_output : "";
  const summary = `${typeof report?.title === "string" ? report.title : ""}\n${typeof report?.summary === "string" ? report.summary : ""}`;
  const parsed = parseReport(reproduction, { id: "stub", format: "markdown" });
  if (id === "repro_steps") {
    if (parsed.codeBlocks.some((b) => b.concrete)) return 0.9;
    return parsed.codeBlocks.some((b) => b.placeholders.length > 0) ? 0.1 : 0.15;
  }
  if (id === "repro_output") {
    const shown = `${reproduction}\n\n${observed}`;
    const trace = parseReport(shown, { id: "stub", format: "markdown" }).codeBlocks.some((b) => b.kind === "stack-trace");
    return trace || /\b(?:output|observed|returns|prints|exists after|now contains|responds with)\b/i.test(shown) ? 0.75 : 0.2;
  }
  const scope = /^scope_(\d+)$/.exec(id);
  if (scope?.[1] !== undefined) {
    const items = asRecord(state.threat_model)?.out_of_scope;
    const item = Array.isArray(items) ? items[Number(scope[1])] : undefined;
    if (typeof item !== "string") return 0.1;
    const { shared, total } = sharedContentTokens(item, summary);
    return shared.length >= 3 && total > 0 && shared.length / total >= 0.3 ? 0.85 : 0.1;
  }
  throw new Error(`stub runner has no rule for report question ${id}`);
}

function xrayAnswer(state: unknown): number {
  const text = typeof state === "string" ? state : JSON.stringify(state);
  const parsed = parseReport(text, { id: "xray", format: "markdown" });
  const concrete = parsed.codeBlocks.some((b) => b.concrete) ? 0.7 : 0;
  return 0.15 + concrete - (parsed.speculativePhrases.length > 0 ? 0.05 : 0);
}

export function stubAnswer(request: SystemOneRequest<Questions>): SystemOneResult<Questions> {
  const state = asRecord(request.state);
  const citation = asRecord(state?.citation);
  const answers: Record<string, unknown> = {};
  for (const [id, question] of Object.entries(request.questions)) {
    if (question.type !== "noul") throw new Error(`stub runner only answers noul questions, got ${question.type}`);
    let value: number;
    if (state === null) value = xrayAnswer(request.state);
    else if (citation !== null) value = citationAnswer(id, citation);
    else value = reportAnswer(id, state);
    answers[id] = { type: "noul", noul: round(Math.min(1, Math.max(0, value))) };
  }
  const inputTokens = Math.ceil((JSON.stringify(request.state).length + JSON.stringify(request.questions).length) / 4);
  return {
    model: STUB_MODEL,
    answers: answers as SystemOneResult<Questions>["answers"],
    usage: { input_tokens: inputTokens, output_tokens: 0 },
  };
}

export function createFactsStubRunner(): JevRunner {
  return createStubJevRunner((request) => stubAnswer(request));
}
