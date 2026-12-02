import {
  decideBand,
  decideOnFailure,
  noul,
  runChunkAblation,
  validateThresholds,
  withDeadline,
  type BandDecision,
  type DecisionBand,
  type JevRunner,
  type JevRunnerOptions,
  type JevRunOutcome,
  type NamedChunk,
  type NoulQuestion,
  type Questions,
  type SystemOneRequest,
  type XrayAblationResult,
} from "@goodhunch/core";
import {
  codeFileRank,
  findDefinitionLine,
  isCountedPath,
  isCountedSymbol,
  isExactLineFailure,
  isPathVerified,
  isTestOrMockFile,
  maskComments,
  maskCommentsAndStrings,
  reportProse,
  symbolParts,
  type DeterministicFacts,
  type ParsedReport,
  type PathCheck,
  type RepoIndex,
  type SecurityPolicy,
} from "./deterministic.ts";

export const LANES = ["fast-track-maintainer", "request-repro-template", "escalate-deep-review"] as const;
export type Lane = (typeof LANES)[number];

export type RunMode = "live" | "stub";

export type Json = string | number | boolean | null | Json[] | JsonObject;
export interface JsonObject {
  [key: string]: Json;
}

/**
 * One pair of thresholds reads every Noul answer and the combined support probability. At or
 * above `high` reads as yes, below `low` reads as no, and the band between goes to a person.
 */
export const DEFAULT_THRESHOLDS = { low: 0.3, high: 0.7 } as const;
export const DEFAULT_MODEL = "jev-1.14.0";

export const DEFAULT_PER_QUESTION_CONTEXT = 32_000;
export const DEFAULT_PER_REQUEST_CONTEXT = 64_000;
export const LONG_CONTEXT_LIMIT = 262_000;
/** A report whose own text is larger than this goes straight to a person. */
export const OVERSIZED_REPORT_TOKENS = 240_000;
const CONTEXT_SAFETY_MARGIN = 2_000;

export const MAX_WINDOWS = 8;
export const MAX_WINDOW_LINES = 60;
/** A cited range longer than one window splits into at most this many windows. */
export const MAX_RANGE_WINDOWS = 3;
const LINE_RADIUS = 15;
const DEFINITION_BEFORE = 3;
const USAGE_RADIUS = 20;
const CLAIM_MAX_CHARS = 600;
const SUMMARY_MAX_CHARS = 3_000;
const REPRODUCTION_MAX_CHARS = 6_000;
const MAX_POLICY_ITEMS = 12;
const POLICY_ITEM_MAX_CHARS = 300;
const REQUEST_CONCURRENCY = 4;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 3);
}

/** The most stated harms that each get their own impact question. A report that states more can't fast-track on code evidence. */
export const MAX_STATED_HARMS = 3;

export const CITATION_QUESTIONS = ["defines", "shown", "matches", "reaches", "impact_0", "impact_1", "impact_2"] as const;
export type CitationQuestion = (typeof CITATION_QUESTIONS)[number];

/**
 * The questions for one window. A window that belongs to an evidence unit also gets one
 * `impact_<i>` question per stated harm, because the strong-code path needs the cited code to
 * show every harm the report states.
 */
export function buildCitationQuestions(kind: WindowKind, options: { readonly harms?: number } = {}): Record<string, NoulQuestion> {
  const out: Record<string, NoulQuestion> = {};
  if (kind === "definition") {
    out.defines = noul("Does `citation.code` contain the definition of `citation.symbol`?", {
      true: "`citation.code` shows where `citation.symbol` is declared, such as its function signature and body, its type, or the line that first assigns it.",
      false: "`citation.code` only calls or mentions `citation.symbol`, or doesn't contain it at all.",
    });
  }
  out.shown = noul("Does `citation.code` contain the code that `citation.claim` describes?", {
    true: "The function, line, or operation that `citation.claim` talks about appears in `citation.code`.",
    false: "`citation.code` is about something else, or the part that `citation.claim` talks about isn't in it.",
  });
  out.matches = noul("Does `citation.code` behave the way `citation.claim` says it does?", {
    true: "What `citation.code` does agrees with `citation.claim`, including any missing check or unsafe operation the claim names.",
    false:
      "`citation.code` does something different from what `citation.claim` says. For example, it already has the check the claim says is missing, or a bounds check, input validation, or a safe constant in the code prevents the flaw the claim describes.",
  });
  out.reaches = noul("Does `citation.code` show data from outside the program reaching the code that `citation.claim` describes?", {
    true: "`citation.code` shows input from a network peer, a request, a URL, or a user-supplied file flowing into the described code.",
    false: "`citation.code` doesn't show where the input comes from, or the input comes from the program itself or its own configuration.",
  });
  for (let i = 0; i < Math.min(options.harms ?? 0, MAX_STATED_HARMS); i++) {
    const harm = `\`citation.impacts[${i}]\``;
    out[`impact_${i}`] = noul(`Does \`citation.code\` show the security impact that ${harm} states?`, {
      true: `\`citation.code\` contains the operation that would cause the result ${harm} names, such as running a command, reading or writing a file, writing past a buffer, recursing without a limit, or skipping a permission check.`,
      false: `Nothing in \`citation.code\` could cause the result ${harm} names, for example the code only parses, copies, or returns values in a way that can't lead to it.`,
    });
  }
  return out;
}

export function buildReportQuestions(params: {
  readonly outOfScopeItems: number;
  readonly observedOutput?: boolean;
}): Record<string, NoulQuestion> {
  const out: Record<string, NoulQuestion> = {};
  out.repro_steps = noul("Does `report.reproduction` give steps that reproduce the problem?", {
    true: "It gives exact commands, requests, input files, or a program to run, with real values instead of placeholders.",
    false: "It only describes the problem, uses placeholders such as <TARGET>, or gives no steps.",
  });
  out.repro_output = params.observedOutput
    ? noul("Do `report.reproduction` or `report.observed_output` show output from running the steps?", {
        true: "One of them shows output from a run, such as a crash message, a sanitizer report, an error, or a response.",
        false: "Neither shows output, or they only describe what output would or should appear.",
      })
    : noul("Does `report.reproduction` show output from running the steps?", {
        true: "It shows output from a run, such as a crash message, a sanitizer report, an error, or a response.",
        false: "It shows no output, or only describes what output would or should appear.",
      });
  for (let k = 0; k < params.outOfScopeItems; k++) {
    out[`scope_${k}`] = noul(`Is the issue in \`report.summary\` an example of \`threat_model.out_of_scope[${k}]\`?`, {
      true: `The reported issue is the kind of issue that \`threat_model.out_of_scope[${k}]\` excludes.`,
      false: "The reported issue is a different kind of issue.",
    });
  }
  return out;
}

export type WindowKind = "cited-line" | "definition" | "usage";

export interface CodeWindow {
  readonly id: string;
  /** What the report cited, such as `lib/url.c:1147` or `parseurl`. */
  readonly citation: string;
  readonly kind: WindowKind;
  readonly file: string;
  readonly start: number;
  readonly end: number;
  readonly citedLine: number | null;
  readonly symbol: string | null;
  /** For a definition window, the line where its symbol is defined. */
  readonly definitionLine?: number;
  readonly claim: string;
  /**
   * The one report sentence `claim` came from, before a short claim borrows the next sentence.
   * Absence evidence pairs only with a contradiction of the sentence that cites the absent code.
   */
  readonly claimSentence: string;
  /**
   * The harms the report states, in order, from `statedHarms`. Every window in a report gets the
   * same list. Empty when the report states more than `MAX_STATED_HARMS`.
   */
  readonly impacts: readonly string[];
  readonly code: string;
  /** For one part of a cited range longer than a window, the whole range the report cited. */
  readonly range?: { readonly start: number; readonly end: number };
}

function numbered(lines: readonly string[], start: number): string {
  const width = String(start + lines.length).length;
  return lines.map((l, i) => `${String(start + i).padStart(width, " ")}| ${l}`).join("\n");
}

function fileLines(content: string): string[] {
  return content.replace(/\n$/, "").split("\n");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function wordPattern(word: string): RegExp {
  return new RegExp(String.raw`(?<![\w$])${escapeRegExp(word)}(?![\w$])`);
}

function leafOf(name: string): string {
  const parts = symbolParts(name);
  return parts[parts.length - 1] ?? name;
}

/**
 * The 1-based line where `name` is defined, else where it first appears, else null. The definition
 * comes from `findDefinitionLine`, the same search symbol lookup uses, so a file in a symbol's
 * `definedIn` always has a definition line here. `file` picks the comment syntax.
 */
export function locateSymbol(content: string, name: string, file?: string): { line: number; kind: "definition" | "usage" } | null {
  const lines = fileLines(content);
  const leaf = leafOf(name);
  const leafWord = wordPattern(leaf);
  const defined = findDefinitionLine(content, leaf, file);
  if (defined !== null) return { line: defined, kind: "definition" };
  const literal = name.includes("->") || name.includes(".") ? name : null;
  if (literal !== null) {
    const at = lines.findIndex((l) => l.includes(literal));
    if (at !== -1) return { line: at + 1, kind: "usage" };
  }
  const at = lines.findIndex((l) => leafWord.test(l));
  return at === -1 ? null : { line: at + 1, kind: "usage" };
}

/**
 * Whether a definition line declares `name` as a type, struct, interface, enum, or constant
 * rather than code that runs. A constant assigned a function, as in `const handle = (req) => {`,
 * runs, so it isn't one.
 */
export function isDeclarationOnly(line: string, name: string): boolean {
  const n = escapeRegExp(name);
  return new RegExp(
    String.raw`\b(?:type|struct|interface|enum|union)\s+${n}\b` +
      String.raw`|\b(?:const|let|var)\s+${n}\b(?!\s*(?::[^=]*)?=\s*(?:async\s*)?(?:function\b|\(|[\w$]+\s*=>))`,
  ).test(line);
}

function clampWindow(lo: number, hi: number, total: number): { start: number; end: number } {
  const start = Math.max(1, lo);
  const end = Math.min(total, hi, start + MAX_WINDOW_LINES - 1);
  return { start, end };
}

/** What a claim should name: the window's symbols, the ways the report names its file, and its cited line. */
export interface ClaimNeedles {
  readonly symbols: readonly string[];
  readonly files: readonly string[];
  readonly line?: number | null;
  /**
   * Other files the report cites. For a cited line, a sentence that names one of them and not the
   * window's file is about different code. A symbol's own window leaves this out, because its
   * symbol is the citation.
   */
  readonly otherFiles?: readonly string[];
}

interface ClaimSentence {
  readonly text: string;
  readonly next: string | undefined;
}

const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s+/;
const TABLE_ROW = /^\s*\|/;

const METADATA_KEY = String.raw`(?:files?|paths?|locations?|cwe(?:\s+ids?)?|cvss(?:\s+v?\d(?:\.\d)?)?(?:\s+(?:score|vector))?|severity|score|vector|attack\s+vector|components?|packages?|modules?|ecosystem|product|vendor|project|repository|repo|commit|branch|affected(?:\s+(?:versions?|components?|products?|files?|packages?|functions?))?|versions?|patched(?:\s+versions?)?|fixed(?:\s+(?:in|versions?))?|tested(?:\s+(?:on|versions?|with))?|platform|os|reporter|researcher|credits?|reported(?:\s+by)?|discovered(?:\s+by)?|date|cve(?:\s+ids?)?|ghsa(?:\s+ids?)?|weakness|(?:vulnerability|bug|issue)\s+(?:type|class)|type|category|status|functions?|endpoints?|url|lines?)`;
const BOLD_METADATA = new RegExp(String.raw`^\s*(?:\*\*|__)\s*(${METADATA_KEY})\s*(?:(:)\s*(?:\*\*|__)|(?:\*\*|__)\s*(:)?)\s*(.*)$`, "i");
const PLAIN_METADATA = new RegExp(String.raw`^\s*(${METADATA_KEY})\s*:\s*(.*)$`, "i");
const LOCATION_KEY = /^(?:files?|paths?|locations?|endpoints?|url|functions?|lines?)$/i;

function looksLikeLocation(value: string): boolean {
  const v = value.replace(/^\s*(?:\*\*|__)|(?:\*\*|__)\s*$/g, "").trim();
  if (v === "") return true;
  if (/^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\S/.test(v)) return true;
  const words = v.split(/\s+/);
  const first = words[0] ?? "";
  return words.length === 1 || /[`/\\.:#()_<>{}[\]-]|^\d/.test(first) || /^[a-z]+[A-Z]\w*$/.test(first);
}

/**
 * A metadata header line, such as `**File:** lib/url.c` or `CVSS: 9.8`. Its value has to be short,
 * under 8 prose words after a bold key and under 5 after a plain one, so a key followed by a full
 * sentence, such as `Type: The parser trusts the length field and reads past the buffer`, still
 * reads as prose.
 */
export function isMetadataLine(text: string): boolean {
  const line = text.replace(LIST_ITEM, "");
  const bold = BOLD_METADATA.exec(line);
  if (bold !== null) {
    const value = bold[4] ?? "";
    const colon = bold[2] !== undefined || bold[3] !== undefined;
    const words = proseWordCount(value);
    if (/[.!?]\s*$/.test(value.trim()) && words >= 4) return false;
    if (LOCATION_KEY.test((bold[1] ?? "").trim()) && !looksLikeLocation(value)) return false;
    return (colon || !/^[a-z]/.test(value)) && words < 8;
  }
  const plain = PLAIN_METADATA.exec(line);
  if (plain === null) return false;
  const value = plain[2] ?? "";
  const words = proseWordCount(value);
  if (/[.!?]\s*$/.test(value.trim()) && words >= 4) return false;
  if (LOCATION_KEY.test((plain[1] ?? "").trim()) && !looksLikeLocation(value)) return false;
  return words < 5;
}

function standsAlone(line: string): boolean {
  return TABLE_ROW.test(line) || isMetadataLine(line) || LOG_TAG.test(line) || STRUCTURED_LOG.test(line);
}

function claimSentences(prose: string): ClaimSentence[] {
  const out: ClaimSentence[] = [];
  for (const paragraph of prose.split(/\n\s*\n/)) {
    const items: string[] = [];
    let alone = false;
    for (const line of paragraph.split("\n")) {
      if (line.trim().length === 0) continue;
      const own = standsAlone(line);
      if (LIST_ITEM.test(line) || items.length === 0 || own || alone) items.push(line.replace(LIST_ITEM, ""));
      else items[items.length - 1] += ` ${line}`;
      alone = own;
    }
    for (const item of items) {
      const sentences = item
        .replace(/\s+/g, " ")
        .trim()
        .split(/(?<=[.!?])\s+(?=[A-Z`*(\[])/)
        .map((x) => x.trim())
        .filter((x) => x.length > 0);
      sentences.forEach((text, i) => out.push({ text, next: sentences[i + 1] }));
    }
  }
  return out;
}

function isCodeLike(sentence: string): boolean {
  const plain = sentence.replace(/`[^`]*`/g, " ");
  const punctuation = plain.match(/[{}();=<>[\]]/g)?.length ?? 0;
  return punctuation >= 6 && punctuation / Math.max(1, plain.length) >= 0.04;
}

const LOG_TAG = /^\s*(?:[\d:.\-/TZ]+\s+)*\[(?:[A-Z][A-Z0-9_]+|[+\-!*#])\](?!\()/;
const STRUCTURED_LOG = /^\s*(?:[\d:.\-/TZ]+\s+)*[A-Za-z_][\w.-]*=\S+(?:\s+[A-Za-z_][\w.-]*=\S+){2,}/;
const LOG_PATTERNS = [
  String.raw`#\d+\s+0x\w+\s+in\s`,
  String.raw`==\d*==\s*ERROR`,
  String.raw`\bat\s+[\w$.<>]+\s+\([^)\s]+:\d+(?::\d+)?\)`,
  String.raw`File\s+"[^"]+",\s+line\s+\d+`,
  LOG_TAG.source,
  STRUCTURED_LOG.source,
];
const LOG_LINE = new RegExp(LOG_PATTERNS.join("|"));

const META_SENTENCE = /\b(?:this (?:response|answer|write-?up)|you (?:provided|asked|requested|need|shared)|I(?:'ve| have| will|'ll) (?:provided|present(?:ed)?|prepared|written|created|tailored))\b/i;

function proseWordCount(sentence: string): number {
  const plain = sentence.replace(/`[^`]*`/g, " ").replace(/\S*[/:]\S*/g, " ");
  return plain.match(/\b[A-Za-z]{3,}\b/g)?.length ?? 0;
}

function mentions(sentence: string, needle: string): boolean {
  if (needle.length === 0) return false;
  return /^[\w$.:>-]+(?:\(\))?$/.test(needle) && !needle.includes("/") ? wordPattern(needle).test(sentence) : sentence.includes(needle);
}

const PATH_START = String.raw`(?<![\w./\\-])`;
const PATH_END = String.raw`(?![\w-]|[./\\]\w)`;

/** Whether the text names the complete path `f`, not just a tail of a longer path. */
export function namesPath(text: string, f: string): boolean {
  return f.length > 0 && new RegExp(`${PATH_START}${escapeRegExp(f)}${PATH_END}`).test(text);
}

function citesLine(text: string, files: readonly string[], line: number): boolean {
  return files.some((f) => {
    if (f.length === 0) return false;
    const file = PATH_START + escapeRegExp(f);
    return new RegExp(
      String.raw`${file}\`?(?::|#L)${line}(?!\d)` +
        String.raw`|${file}\`?[\s,(]*(?:at\s+|on\s+)?lines?\s+${line}(?!\d)` +
        String.raw`|\blines?\s+${line}(?:\s*(?:-|to|–)\s*\d+)?\s+(?:of|in)\s+\`?${file}`,
      "i",
    ).test(text);
  });
}

function isClaimText(text: string): boolean {
  return !isCodeLike(text) && !LOG_LINE.test(text) && !META_SENTENCE.test(text) && !isMetadataLine(text) && !TABLE_ROW.test(text);
}

export function claimFor(prose: string, needles: ClaimNeedles, fallback: string): string {
  return claimOf(prose, needles, fallback).claim;
}

function claimOf(prose: string, needles: ClaimNeedles, fallback: string): { claim: string; sentence: string } {
  let best: { score: number; sentence: ClaimSentence } | null = null;
  const line = needles.line ?? null;
  for (const sentence of claimSentences(prose)) {
    const text = sentence.text;
    const hasFile = needles.files.some((f) => namesPath(text, f));
    const hasSymbol = needles.symbols.some((n) => mentions(text, n));
    if (!hasFile && !hasSymbol) continue;
    if (!isClaimText(text)) continue;
    const otherFileOnly = !hasFile && (needles.otherFiles ?? []).some((f) => namesPath(text, f));
    const score =
      (proseWordCount(text) >= 5 ? 10 : 0) +
      (hasFile ? 3 : 0) +
      (hasFile && line !== null && citesLine(text, needles.files, line) ? 2 : 0) +
      (hasSymbol ? 4 : 0) -
      (otherFileOnly ? 3 : 0);
    if (best === null || score > best.score) best = { score, sentence };
  }
  if (best === null) return { claim: fallback, sentence: fallback };
  const sentence = best.sentence.text;
  let claim = sentence;
  const next = best.sentence.next;
  if (claim.length < 120 && next !== undefined && isClaimText(next)) claim = `${claim} ${next}`;
  claim = claim.replace(/^(?:#{1,6}|[-*+]|\d+[.)])\s+/, "").trim();
  return { claim: claim.length > CLAIM_MAX_CHARS ? `${claim.slice(0, CLAIM_MAX_CHARS)}...` : claim, sentence };
}

const IMPACT_CUE =
  /\b(?:which|that|this|it)\s+(?:could\s+|can\s+|may\s+)?(?:allows?|lets?|enables?|leads?\s+to|results?\s+in|causes?)\s+|\b(?:allowing|letting|enabling|leading\s+to|resulting\s+in|causing)\s+|,\s*so\s+(?:that\s+)?|\b(?:an?\s+|the\s+)?(?:remote\s+|unauthenticated\s+|local\s+)?attackers?\s+(?:can|could|may|is able to)\s+/i;
const IMPACT_MAX_CHARS = 300;

const FIX_WORD = String.raw`(?:fix(?:es)?|remediations?|recommendations?|mitigations?|patch(?:es)?|solutions?|suggestions?|proposals?|workarounds?)`;
const QUALIFIER = String.raw`(?:suggested|recommended|proposed|possible)\s+`;
const FIX_TERM = String.raw`(?:(?:${QUALIFIER})?${FIX_WORD}|${QUALIFIER}(?:directions?|changes?|approach(?:es)?|code\s+changes?))`;
const FIX_LABEL = new RegExp(String.raw`^${FIX_TERM}(?:\s*(?:,|/|&|\band\b|\bor\b)\s*${FIX_TERM})*$`, "i");
const IMPACT_LABEL = /^(?:(?:security|potential|technical|business|overall)\s+)?impacts?(?:\s+(?:analysis|assessment|summary))?$/i;
const SUMMARY_LABEL = /^(?:summary|description|overview|details?)$/i;

export type SectionKind = "fix" | "impact" | "summary" | "other";

/**
 * What a heading or label line introduces. Claim extraction, impact extraction, and absence
 * evidence all use this one classifier. A heading is a fix or an impact only when it is just that
 * label, so `Patch endpoint drops audit events` and `Impact of the proposed fix` are neither.
 */
export function sectionKind(heading: string): SectionKind {
  const text = heading
    .replace(/\*\*/g, "")
    .replace(/^\s*\d+[.)]\s*/, "")
    .replace(/(?:\s*[^\w\s])+$/u, "")
    .replace(/\s+/g, " ")
    .trim();
  if (FIX_LABEL.test(text)) return "fix";
  if (IMPACT_LABEL.test(text)) return "impact";
  if (SUMMARY_LABEL.test(text)) return "summary";
  return "other";
}

function proseSentences(text: string): string[] {
  const body = reportProse(text)
    .split("\n")
    .filter((l) => !/^ {0,3}#{1,6}\s/.test(l))
    .join("\n");
  return claimSentences(body).map((x) => x.text).filter((t) => proseWordCount(t) >= 3 && !isCodeLike(t));
}

const IMPACT_CUES = new RegExp(IMPACT_CUE.source, "gi");

function harmsIn(sentence: string, inImpact: boolean): string[] {
  const text = sentence.replace(/[.!?]+$/, "").trim();
  const cues = [...text.matchAll(IMPACT_CUES)];
  const out: string[] = [];
  const rawPrefix = text.slice(0, cues[0]?.index ?? text.length);
  if (inImpact && !(cues.length > 0 && isScopingPrefix(rawPrefix))) out.push(...withoutDisclaimers(rawPrefix));
  cues.forEach((m, k) => {
    const clause = text.slice((m.index ?? 0) + m[0].length, cues[k + 1]?.index ?? text.length);
    if (!/^\s*(?:not(?!\s+only\b)|never)\b/i.test(clause)) out.push(...withoutDisclaimers(clause));
  });
  return out;
}

const SCOPING_OPENER =
  /^(?:if|when|whenever|while|where|once|in\s+(?:a|an|the|(?:[\w-]+\s+){0,2}(?:deployments?|environments?|configurations?|cases?|clusters?|versions?|setups?|installations?))|with|under|assuming|provided|given)\b|^by\s+default(?:\s+(?:on|in|for|under|with)\s+[\w\s-]+)?$/i;

function isScopingPrefix(prefix: string): boolean {
  if (!/,\s*$/.test(prefix)) return false;
  const parts = prefix
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  return parts.length > 0 && parts.every((p) => SCOPING_OPENER.test(p));
}

const DISCLAIMER_SUBJECT = String.raw`(?:this|it|that|th(?:is|e)\s+(?:issue|bug|vulnerability|flaw|problem|finding|weakness|behaviou?r|report))`;
const DISCLAIMERS: readonly RegExp[] = [
  new RegExp(String.raw`^${DISCLAIMER_SUBJECT}\s+(?:is|was)\s+not\s+(?:an?\s+|considered\s+)`, "i"),
  new RegExp(
    String.raw`^${DISCLAIMER_SUBJECT}\s+(?:does|did|do|can|could|will|would)\s*(?:not|n't)\s+(?:affect|impact|allow|enable|permit|lead\s+to|result\s+in|expose|grant|give|leak|cause)\b`,
    "i",
  ),
  new RegExp(String.raw`^${DISCLAIMER_SUBJECT}\s+(?:cannot|can't)\s+be\s+(?:exploited|triggered|reached)\b`, "i"),
  /^(?:the\s+)?[\w\s/-]{1,60}?\s+(?:is|are|was|were|remains?|stays?)\s+(?:not\s+(?:affected|impacted|exploitable|vulnerable)|unaffected)\b/i,
  /^(?:an?\s+|the\s+)?(?:remote\s+|unauthenticated\s+|local\s+|malicious\s+)?(?:attackers?|adversar(?:y|ies))\s+(?:cannot|can't|can\s+not|could\s+not|couldn't|is\s+not\s+able\s+to|are\s+not\s+able\s+to|is\s+unable\s+to|are\s+unable\s+to|has\s+no\s+way\s+to|never)\b/i,
  new RegExp(
    String.raw`^(?:there\s+(?:is|are|was|were)|${DISCLAIMER_SUBJECT}\s+(?:has|had))\s+no\s+(?:(?:direct|practical|known|real|additional|further|significant|meaningful|security|confidentiality|integrity|availability)\s+)*(?:security\s+)?(?:impact|risk|exposure)\b`,
    "i",
  ),
];

const LEADING_CONNECTOR = /^(?:(?:however|but|and|also|note\s+that|that\s+said|importantly|in\s+addition)\b,?\s*)+/i;

export function isNonHarmDisclaimer(clause: string): boolean {
  const text = clause.trim().replace(LEADING_CONNECTOR, "");
  return DISCLAIMERS.some((re) => re.test(text));
}

const NEGATED_CONTINUATION = /^(?:(?:does|do|did|is|are|was|were|can|could|will|would|has|have|had)\s*(?:not|n't)\b|(?:has|have|had)\s+no\b|cannot\b|can't\b|never\b|no\b|nor\b|neither\b|not\b)/i;

function splitDisclaimerAnd(part: string): string[] {
  if (!isNonHarmDisclaimer(part)) return [part];
  const at = /,?\s+and\s+(?=\S)/i.exec(part);
  if (at === null) return [part];
  const head = part.slice(0, at.index);
  const rest = part.slice(at.index + at[0].length);
  if (!isNonHarmDisclaimer(head) || NEGATED_CONTINUATION.test(rest) || isNonHarmDisclaimer(rest) || isNonHarmDisclaimer(`It ${rest}`)) return [part];
  return [head, rest];
}

function withoutDisclaimers(clause: string): string[] {
  const trim = (s: string): string => s.replace(/[\s,;:-]+$/, "").trim();
  const whole = trim(clause);
  const leading = /^(?:although|though|even\s+though|while)\s+([^,]+),\s*(.+)$/i.exec(whole);
  const parts = (
    leading?.[1] !== undefined && leading[2] !== undefined ? [leading[1], leading[2]] : whole.split(/\s*;\s*|,?\s+\b(?:but|however|yet|although|though|whereas)\b,?\s*/i)
  ).flatMap(splitDisclaimerAnd);
  const kept = parts.map(trim).filter((p) => !isNonHarmDisclaimer(p));
  const harms = kept.length === parts.length ? [whole] : kept;
  return harms.filter((h) => proseWordCount(h) >= 3);
}

const MARKDOWN_HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const INLINE_LABEL = /^\s*(?:\*\*|__)?\s*([A-Za-z][A-Za-z ]{0,40}?)\s*(?::\s*(?:\*\*|__)|(?:\*\*|__)\s*:|:)\s*(\S.*)$/;
const EXPLICIT_LABEL = /^\s*(?:\*\*[^*\n]+\*\*:?|[^:\n]+:)\s*$/;

function endsSection(label: string): boolean {
  return sectionKind(label) !== "other" || SECTION_LABEL.test(label);
}

function impactBlocks(report: ParsedReport): string[] {
  const blocks: string[][] = [];
  let current: string[] | null = null;
  let level = 0;
  const open = (first: string[], depth: number): void => {
    current = first;
    level = depth;
    blocks.push(current);
  };
  for (const line of reportProse(report.text).split("\n")) {
    const heading = MARKDOWN_HEADING.exec(line);
    if (heading?.[1] !== undefined && heading[2] !== undefined) {
      const depth = heading[1].length;
      if (current !== null && level > 0 && depth > level) continue;
      current = null;
      if (heading[2].trim() !== report.title.trim() && sectionKind(heading[2]) === "impact") open([], depth);
      continue;
    }
    const label = labelLine(line);
    if (label !== null && sectionKind(label) === "impact") {
      open([], 0);
      continue;
    }
    if (label !== null && EXPLICIT_LABEL.test(line) && endsSection(label)) {
      current = null;
      continue;
    }
    const inline = INLINE_LABEL.exec(line);
    if (inline?.[1] !== undefined && inline[2] !== undefined) {
      if (sectionKind(inline[1]) === "impact") {
        open([inline[2]], 0);
        continue;
      }
      if (current !== null && endsSection(inline[1])) {
        current = null;
        continue;
      }
    }
    (current as string[] | null)?.push(line);
  }
  return blocks.map((b) => b.join("\n"));
}

function distinct(harms: readonly string[]): string[] {
  const seen = new Set<string>();
  return harms.filter((h) => {
    const key = h.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The distinct harms the report states, in order. The Impact section wins when it has prose.
 * Without one, the summary's harm clauses count, else the title is the one harm. The
 * strong-code path needs some evidence unit to show each of them, so a harmless first effect
 * can't stand in for a severe later one.
 */
export function impactStatement(report: ParsedReport): { readonly harms: readonly string[] } {
  const fromImpact = distinct(impactBlocks(report).flatMap((b) => proseSentences(b).flatMap((s) => harmsIn(s, true))));
  if (fromImpact.length > 0) return { harms: fromImpact };
  const fromSummary: string[] = [];
  for (const section of report.sections) {
    if (section.heading !== report.title && section.heading !== "(preamble)" && sectionKind(section.heading) !== "summary") continue;
    const lines: string[] = [];
    for (const line of section.text.split("\n")) {
      const label = labelLine(line);
      if (label !== null && sectionKind(label) === "fix") break;
      if (!FIX_LINE.test(line)) lines.push(line);
    }
    fromSummary.push(...proseSentences(lines.join("\n")).flatMap((s) => harmsIn(s, false)));
  }
  const harms = distinct(fromSummary);
  return { harms: harms.length > 0 ? harms : [report.title] };
}

/** The first harm the report's Impact sections state, else null. */
export function impactSection(report: ParsedReport): string | null {
  const harms = impactBlocks(report).flatMap((b) => proseSentences(b).flatMap((s) => harmsIn(s, true)));
  return harms[0] ?? null;
}

/**
 * The harms each window's `impact_<i>` questions ask about. See `impactStatement`. A claim's own
 * clause never stands in for one, so code that shows a minor harm can't back a report that
 * claims a severe one. More than `MAX_STATED_HARMS` gives none, because the strong-code path is
 * closed then and asking would only cost tokens.
 */
export function statedHarms(report: ParsedReport): readonly string[] {
  const { harms } = impactStatement(report);
  if (harms.length > MAX_STATED_HARMS) return [];
  return harms.map((h) => (h.length > IMPACT_MAX_CHARS ? `${h.slice(0, IMPACT_MAX_CHARS)}...` : h));
}

export interface WindowPlan {
  readonly windows: readonly CodeWindow[];
  /** Cited lines and symbols that verified but couldn't be shown to Jev. */
  readonly uncovered: readonly string[];
  /** Symbols defined in more than one product file, when no window the report pointed at shows the definition. */
  readonly ambiguous: readonly string[];
}

const SECTION_LABEL =
  /^(?:summary|description|details?|impact|affected|root cause|mechanism|exploit|steps|reproduc|poc\b|proof|timeline|credits?|references?|analysis|background|overview|threat|severity|cvss|environment|prerequisites?|versions?|vulnerab|attack|observed|expected|actual|output|results?|conclusion|notes?|disclosure|acknowledg|cwe)/i;
const FIX_LINE = /^\s*(?:\*\*)?(?:suggested |recommended |proposed |possible )?(?:fix(?:es)?|remediation|recommendations?|mitigations?|patch(?:es)?|solutions?|workarounds?)(?:\*\*)?\s*:/i;

function labelLine(line: string): string | null {
  const bold = /^\s*\*\*([^*\n]+?)\*\*:?\s*$/.exec(line);
  if (bold?.[1] !== undefined) return bold[1].trim();
  const text = line.trim().replace(/:$/, "").trim();
  if (text.length === 0 || text.length > 60 || !/^[A-Z]/.test(text)) return null;
  if (/[.,;!?)`'"]$/.test(text) || LIST_ITEM.test(line) || /^[>|]/.test(text)) return null;
  return text.split(/\s+/).length <= 6 ? text : null;
}

/**
 * Report prose split into what claims may come from and what the suggested fix says. A fix section
 * starts at a Markdown heading, a bold line, or a plain line that `sectionKind` reads as a fix
 * label, such as `## Suggested fix`, `**Mitigation**`, or `Workarounds:`. Prose that merely uses
 * those words stays. The title never starts one. A Markdown fix section ends at the next Markdown
 * heading. A section a label opened also ends at a label that names another part of a report,
 * such as `Impact` or `Credits`. Headings go too, because the title already travels as `report_title`.
 */
export function claimProse(report: ParsedReport): { readonly claims: string; readonly fixes: string } {
  const claims: string[] = [];
  const fixes: string[] = [];
  let inFix = false;
  let openedByLabel = false;
  for (const line of reportProse(report.text).split("\n")) {
    const heading = /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line)?.[1];
    const label = heading === undefined ? labelLine(line) : null;
    const fixLabel = label !== null && sectionKind(label) === "fix";
    if (heading !== undefined) {
      inFix = heading.trim() !== report.title.trim() && sectionKind(heading) === "fix";
      openedByLabel = false;
    } else if (fixLabel) {
      inFix = true;
      openedByLabel = true;
    } else if (label !== null && inFix && openedByLabel && SECTION_LABEL.test(label)) {
      inFix = false;
      openedByLabel = false;
    }
    const isHeading = heading !== undefined || fixLabel || (label !== null && SECTION_LABEL.test(label));
    const fixLine = inFix || FIX_LINE.test(line);
    claims.push(isHeading || fixLine ? "" : line);
    fixes.push(fixLine && !isHeading ? line : "");
  }
  return { claims: claims.join("\n"), fixes: fixes.join("\n") };
}

/**
 * The windows a cited range needs. A range that fits one window with its context gets that window.
 * A range up to one window long gets one window around it. A longer range splits into consecutive
 * windows that together cover it, up to `MAX_RANGE_WINDOWS`. `complete` is false when they don't.
 */
export function citedRangeWindows(first: number, last: number, total: number): { parts: { start: number; end: number }[]; complete: boolean } {
  const length = last - first + 1;
  if (length + 2 * LINE_RADIUS <= MAX_WINDOW_LINES) return { parts: [clampWindow(first - LINE_RADIUS, last + LINE_RADIUS, total)], complete: true };
  if (length <= MAX_WINDOW_LINES) {
    const start = Math.max(1, first - Math.floor((MAX_WINDOW_LINES - length) / 2));
    return { parts: [{ start, end: Math.min(total, start + MAX_WINDOW_LINES - 1) }], complete: true };
  }
  const count = Math.min(MAX_RANGE_WINDOWS, Math.ceil(length / MAX_WINDOW_LINES));
  const size = Math.min(MAX_WINDOW_LINES, Math.ceil(length / count));
  const parts: { start: number; end: number }[] = [];
  for (let k = 0; k < count && first + k * size <= last; k++) {
    parts.push({ start: first + k * size, end: Math.min(last, first + (k + 1) * size - 1) });
  }
  return { parts, complete: (parts.at(-1)?.end ?? 0) >= last };
}

const LAYOUT_WORDS: ReadonlySet<string> = new Set(["src", "lib", "pkg", "internal", "cmd", "util", "utils", "common", "core", "main", "app", "index"]);

function pathWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4 && !LAYOUT_WORDS.has(w))
    .map((w) => (w.length > 4 && w.endsWith("s") ? w.slice(0, -1) : w));
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function buildCodeWindows(report: ParsedReport, facts: DeterministicFacts, repo: RepoIndex): WindowPlan {
  const { claims: prose, fixes } = claimProse(report);
  const windows: CodeWindow[] = [];
  const uncovered: string[] = [];
  const ambiguous: string[] = [];
  const impacts = statedHarms(report);
  const claimText = `${report.title}\n${prose}`;
  const fixOnly = (name: string): boolean => {
    const names = [name, leafOf(name)];
    return !names.some((n) => mentions(claimText, n)) && names.some((n) => mentions(fixes, n));
  };
  const strongSymbols = facts.symbols.filter((s) => s.status === "found" && isCountedSymbol(s) && !fixOnly(s.name));
  const foundPaths = facts.paths.filter((p) => p.status === "found" && p.resolvedPath !== null);
  const otherFiles = (file: string): string[] =>
    foundPaths.filter((q) => q.resolvedPath !== file && !file.endsWith(q.path)).map((q) => q.path);
  const symbolClaim = (name: string, file: string): { claim: string; claimSentence: string } => {
    const { claim, sentence } = claimOf(prose, { symbols: [name, `${name}()`, leafOf(name)], files: [file] }, report.title);
    return { claim, claimSentence: sentence };
  };
  const add = (w: Omit<CodeWindow, "id" | "impacts">): boolean => {
    if (windows.length >= MAX_WINDOWS) {
      if (w.kind !== "usage") uncovered.push(w.citation);
      return false;
    }
    windows.push({ ...w, impacts, id: `c${windows.length}` });
    return true;
  };

  const coverage = new Map<string, number>();
  for (const p of facts.paths) {
    if (p.status !== "found" || p.resolvedPath === null || p.line === null || p.lineInRange !== true) continue;
    const file = p.resolvedPath;
    const label = `${file}:${p.line}${p.lineEnd !== null && p.lineEnd !== p.line ? `-${p.lineEnd}` : ""}`;
    const content = repo.read(file);
    if (content === null) {
      uncovered.push(label);
      continue;
    }
    const lines = fileLines(content);
    const citedEnd = Math.min(p.lineEnd ?? p.line, lines.length);
    const key = `${file}:${p.line}`;
    const shownTo = coverage.get(key);
    if (shownTo !== undefined) {
      if (citedEnd > shownTo) uncovered.push(label);
      continue;
    }
    const { parts, complete } = citedRangeWindows(p.line, citedEnd, lines.length);
    if (!complete) uncovered.push(label);
    const symbolIn = (text: string): string | null => strongSymbols.find((s) => wordPattern(leafOf(s.name)).test(text))?.name ?? null;
    const rangeSymbol = symbolIn(lines.slice(parts[0]!.start - 1, parts.at(-1)!.end).join("\n"));
    const { claim, sentence: claimSentence } = claimOf(
      prose,
      { symbols: rangeSymbol !== null ? [rangeSymbol] : [], files: [p.cited, p.path, basenameOf(p.path)], line: p.line, otherFiles: otherFiles(file) },
      report.title,
    );
    for (const part of parts) {
      const slice = lines.slice(part.start - 1, part.end);
      const shown = add({
        citation: label,
        kind: "cited-line",
        file,
        start: part.start,
        end: part.end,
        citedLine: parts.length > 1 ? Math.max(p.line, part.start) : p.line,
        symbol: symbolIn(slice.join("\n")),
        claim,
        claimSentence,
        code: numbered(slice, part.start),
        ...(parts.length > 1 ? { range: { start: p.line, end: citedEnd } } : {}),
      });
      if (shown) coverage.set(key, Math.max(coverage.get(key) ?? 0, part.end));
    }
  }

  const cited = new Set(foundPaths.map((p) => p.resolvedPath as string));
  const proseWords = new Set(pathWords(claimText));
  const named = (file: string): number => [...new Set(pathWords(file.replace(/\.[^./]+$/, "")))].filter((w) => proseWords.has(w)).length;
  const definitionFiles = (s: (typeof strongSymbols)[number]): readonly string[] =>
    s.foundIn.some((f) => codeFileRank(f) === 0) ? s.definedIn.filter((f) => !isTestOrMockFile(f) || cited.has(f)) : s.definedIn;
  const declaresOnly = (s: (typeof strongSymbols)[number]): boolean =>
    definitionFiles(s).every((f) => {
      const content = repo.read(f);
      const line = content === null ? null : findDefinitionLine(content, leafOf(s.name), f);
      return content !== null && line !== null && isDeclarationOnly(fileLines(content)[line - 1] ?? "", leafOf(s.name));
    });
  const withDefinition = strongSymbols.filter((s) => definitionFiles(s).length > 0);
  const declarations = new Set(withDefinition.filter(declaresOnly));
  const ordered = [
    ...withDefinition.filter((s) => !declarations.has(s)),
    ...withDefinition.filter((s) => declarations.has(s)),
    ...strongSymbols.filter((s) => definitionFiles(s).length === 0),
  ];
  for (const s of ordered) {
    const leaf = wordPattern(leafOf(s.name));
    const defined = new Set(definitionFiles(s));
    const showing = windows.filter((w) => w.symbol === s.name || (w.symbol === null && leaf.test(w.code)));
    if (showing.length > 0) {
      placeDefinition(s);
      continue;
    }
    const citedUses = s.inCitedFile && symbolParts(s.name).length === 1 ? [...cited] : [];
    const pool = [...new Set([...citedUses, ...defined, ...s.foundIn])];
    const key = (f: string): number[] => {
      const rank = codeFileRank(f);
      return [cited.has(f) ? 0 : 1, rank === 0 ? 0 : 1, defined.has(f) ? 0 : 1, -named(f), rank];
    };
    const candidates = pool
      .map((f, i) => ({ f, i, k: key(f) }))
      .sort((a, b) => {
        for (let j = 0; j < a.k.length; j++) if (a.k[j] !== b.k[j]) return (a.k[j] ?? 0) - (b.k[j] ?? 0);
        return a.i - b.i;
      })
      .map((x) => x.f);
    let placed = false;
    for (const file of candidates) {
      const content = repo.read(file);
      if (content === null) continue;
      const at = locateSymbol(content, s.name, file);
      if (at === null) continue;
      const lines = fileLines(content);
      const range =
        at.kind === "definition"
          ? clampWindow(at.line - DEFINITION_BEFORE, at.line + MAX_WINDOW_LINES, lines.length)
          : clampWindow(at.line - USAGE_RADIUS, at.line + USAGE_RADIUS, lines.length);
      add({
        citation: s.name,
        kind: at.kind,
        file,
        start: range.start,
        end: range.end,
        citedLine: null,
        symbol: s.name,
        ...(at.kind === "definition" ? { definitionLine: at.line } : {}),
        ...symbolClaim(s.name, file),
        code: numbered(lines.slice(range.start - 1, range.end), range.start),
      });
      placed = true;
      break;
    }
    if (!placed) uncovered.push(s.name);
    else placeDefinition(s);
  }
  return { windows, uncovered: [...new Set(uncovered)], ambiguous: [...new Set(ambiguous)] };

  function placeDefinition(s: (typeof strongSymbols)[number]): void {
    const files = definitionFiles(s);
    if (files.length === 0) return;
    const defined = new Set(files);
    const definitionLine = new Map<string, number | null>();
    const lineIn = (file: string): number | null => {
      if (!definitionLine.has(file)) {
        const content = repo.read(file);
        const at = content === null ? null : locateSymbol(content, s.name, file);
        definitionLine.set(file, at?.kind === "definition" ? at.line : null);
      }
      return definitionLine.get(file) ?? null;
    };
    if (
      windows.some((w) => {
        if (!defined.has(w.file)) return false;
        const line = lineIn(w.file);
        return line !== null && w.start <= line && line <= w.end;
      })
    )
      return;
    const key = (f: string): number[] => [codeFileRank(f) === 0 ? 0 : 1, -named(f), codeFileRank(f)];
    const ranked = files
      .map((f, i) => ({ f, i, k: key(f) }))
      .sort((a, b) => {
        for (let j = 0; j < a.k.length; j++) if (a.k[j] !== b.k[j]) return (a.k[j] ?? 0) - (b.k[j] ?? 0);
        return a.i - b.i;
      });
    const top = ranked[0];
    if (top === undefined) return;
    if (top.k[0] === 0 && ranked.filter((r) => r.k.every((v, j) => v === top.k[j])).length > 1) ambiguous.push(s.name);
    for (const { f: file } of ranked) {
      const content = repo.read(file);
      if (content === null) continue;
      const at = locateSymbol(content, s.name, file);
      if (at === null || at.kind !== "definition") continue;
      const lines = fileLines(content);
      const range = clampWindow(at.line - DEFINITION_BEFORE, at.line + MAX_WINDOW_LINES, lines.length);
      add({
        citation: s.name,
        kind: "definition",
        file,
        start: range.start,
        end: range.end,
        citedLine: null,
        symbol: s.name,
        definitionLine: at.line,
        ...symbolClaim(s.name, file),
        code: numbered(lines.slice(range.start - 1, range.end), range.start),
      });
      return;
    }
    uncovered.push(s.name);
  }
}

function cap(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}\n[truncated]` : text;
}

const REPRO_HEADING = /repro|proof of concept|\bpoc\b|steps|exploit/i;
const OUTPUT_HEADING = /observ|output|actual|\blogs?\b|stack trace|backtrace|crash|sanitizer|\bresult/i;

const EXPECTED_ONLY_HEADING = /expect/i;
const RUN_HEADING = /observ|actual/i;

function isOutputSection(s: { readonly heading: string }): boolean {
  if (EXPECTED_ONLY_HEADING.test(s.heading) && !RUN_HEADING.test(s.heading)) return false;
  return OUTPUT_HEADING.test(s.heading) && !REPRO_HEADING.test(s.heading);
}

/**
 * Sections such as "Observed output" or "Stack trace" that show what a run printed. The title's
 * own section is the summary, even when the title is "Crash in parser".
 */
export function observedOutputText(report: ParsedReport): string | null {
  const sections = report.sections.filter((s) => s.heading !== report.title && isOutputSection(s));
  return sections.length === 0 ? null : cap(sections.map((s) => s.text).join("\n\n"), REPRODUCTION_MAX_CHARS);
}

/**
 * The report's reproduction section. Without one, its code blocks and numbered steps. Without
 * those, the whole prose, so Jev still judges whether the report says how to reproduce it.
 */
export function reproductionText(report: ParsedReport): string {
  const sections = report.sections.filter((s) => REPRO_HEADING.test(s.heading));
  if (sections.length > 0) return cap(sections.map((s) => s.text).join("\n\n"), REPRODUCTION_MAX_CHARS);
  const blocks = report.codeBlocks.filter((b) => b.kind !== "other" || b.nonEmptyLines > 0);
  const steps = reportProse(report.text)
    .split("\n")
    .filter((l) => /^\s*\d+[.)]\s+\S/.test(l));
  if (blocks.length === 0 && steps.length === 0) return cap(reportProse(report.text).trim(), REPRODUCTION_MAX_CHARS);
  const parts = [...steps, ...blocks.map((b) => `\`\`\`${b.lang ?? ""}\n${b.content}\n\`\`\``)];
  return cap(parts.join("\n"), REPRODUCTION_MAX_CHARS);
}

function summaryText(report: ParsedReport): string {
  const parts = report.sections
    .filter((s) => !REPRO_HEADING.test(s.heading) && (s.heading === report.title || !isOutputSection(s)))
    .map((s) => reportProse(s.text).replace(/\n{3,}/g, "\n\n").trim())
    .filter((t) => t.length > 0);
  return cap(parts.join("\n\n"), SUMMARY_MAX_CHARS);
}

export interface PlannedRequest {
  readonly key: string;
  readonly state: JsonObject;
  readonly questions: Record<string, NoulQuestion>;
  readonly estimatedTokens: number;
  readonly longContext: boolean;
}

export interface TriagePlan {
  readonly windows: readonly CodeWindow[];
  readonly uncovered: readonly string[];
  readonly ambiguous: readonly string[];
  readonly reproduction: string;
  readonly observedOutput: string | null;
  /** What Jev reads for `threat_model.out_of_scope[k]`, each item cut to a fixed length. */
  readonly outOfScopeItems: readonly string[];
  /** The full `SECURITY.md` item behind each `outOfScopeItems[k]`, at the same position. */
  readonly outOfScopePolicy: readonly string[];
  readonly requests: readonly PlannedRequest[];
  readonly estimatedRequestTokens: number;
  readonly longContext: boolean;
}

function planned(key: string, state: JsonObject, questions: Record<string, NoulQuestion>): PlannedRequest {
  const estimatedTokens = estimateTokens(JSON.stringify(state)) + estimateTokens(JSON.stringify(questions));
  const maxQuestion = Math.max(0, ...Object.values(questions).map((q) => estimateTokens(JSON.stringify(q))));
  const longContext =
    estimateTokens(JSON.stringify(state)) + maxQuestion > DEFAULT_PER_QUESTION_CONTEXT - CONTEXT_SAFETY_MARGIN ||
    estimatedTokens > DEFAULT_PER_REQUEST_CONTEXT - CONTEXT_SAFETY_MARGIN;
  return { key, state, questions, estimatedTokens, longContext };
}

export function planTriage(params: {
  readonly report: ParsedReport;
  readonly facts: DeterministicFacts;
  readonly policy: SecurityPolicy | null;
  readonly repo: RepoIndex;
}): TriagePlan {
  const { report, facts, policy, repo } = params;
  const { windows, uncovered, ambiguous } = buildCodeWindows(report, facts, repo);
  const inUnit = new Set(evidencePlan(windows).units.flat());
  const reproduction = reproductionText(report);
  const observedOutput = observedOutputText(report);
  const outOfScopePolicy = (policy?.outOfScope ?? []).slice(0, MAX_POLICY_ITEMS);
  const outOfScopeItems = outOfScopePolicy.map((i) => i.slice(0, POLICY_ITEM_MAX_CHARS));
  const requests: PlannedRequest[] = [];
  const state: JsonObject = {
    report: {
      title: report.title,
      summary: summaryText(report),
      reproduction,
      ...(observedOutput !== null ? { observed_output: observedOutput } : {}),
    },
    ...(outOfScopeItems.length > 0 ? { threat_model: { out_of_scope: outOfScopeItems } } : {}),
  };
  requests.push(
    planned("report", state, buildReportQuestions({ outOfScopeItems: outOfScopeItems.length, observedOutput: observedOutput !== null })),
  );
  for (const w of windows) {
    const state: JsonObject = {
      report_title: report.title,
      citation: {
        file: w.file,
        lines: `${w.start}-${w.end}`,
        ...(w.citedLine !== null ? { cited_line: w.citedLine } : {}),
        ...(w.range !== undefined ? { cited_lines: `${w.range.start}-${w.range.end}` } : {}),
        ...(w.symbol !== null ? { symbol: w.symbol } : {}),
        claim: w.claim,
        ...(inUnit.has(w.id) && w.impacts.length > 0 ? { impacts: [...w.impacts] } : {}),
        code: w.code,
      },
    };
    requests.push(planned(w.id, state, buildCitationQuestions(w.kind, { harms: inUnit.has(w.id) ? w.impacts.length : 0 })));
  }
  return {
    windows,
    uncovered,
    ambiguous,
    reproduction,
    observedOutput,
    outOfScopeItems,
    outOfScopePolicy,
    requests,
    estimatedRequestTokens: requests.reduce((sum, r) => sum + r.estimatedTokens, 0),
    longContext: requests.some((r) => r.longContext),
  };
}

export type CitationVerdict = "supports" | "contradicts" | "not-shown" | "unclear";

/**
 * A `required` window must back the report for fast track. Every cited line is required, and so
 * is every definition window, unless a cited window both holds its definition line and is checked
 * against the same claim. Only then does it repeat what that window shows. Sharing a few lines
 * of context isn't enough. A usage window is `supplementary` unless no cited line or definition
 * window exists. A supplementary window still blocks fast track when it contradicts the claim.
 */
export type WindowRole = "required" | "supplementary";

/**
 * One piece of evidence fast track needs. A cited line is its own unit. The claim of each other
 * required window is a unit too, even when a cited line makes the same claim, because the cited
 * window doesn't show that window's code. Any window other than a cited line that is checked
 * against the same claim can support it.
 */
export interface EvidenceUnit {
  readonly windows: readonly string[];
  readonly supported: boolean;
  /** The highest `matches` among the unit's windows that show the claimed code, else null. */
  readonly support: number | null;
  /** The highest `reaches` among the unit's `supports` windows, else null. */
  readonly reach: number | null;
  /**
   * One score per stated harm, in order. Each is the highest `impact_<i>` among the unit's
   * `supports` windows, else null. Empty when no impact question was asked.
   */
  readonly impacts: readonly (number | null)[];
  /** Set when the unit is the parts of one cited range longer than a window. */
  readonly split?: true;
}

export interface CitationAnswers {
  readonly id: string;
  readonly citation: string;
  readonly file: string;
  readonly lines: string;
  readonly kind: WindowKind;
  readonly role: WindowRole;
  readonly symbol: string | null;
  readonly defines: number | null;
  readonly shown: number;
  readonly matches: number;
  readonly reaches: number;
  /** One answer per stated harm, in order. Empty for a window that belongs to no evidence unit, which isn't asked. */
  readonly impacts: readonly number[];
  readonly verdict: CitationVerdict;
}

export interface ReportAnswers {
  readonly reproSteps: number;
  readonly reproOutput: number;
  /** One answer per `SECURITY.md` out-of-scope item, by its position in the policy, with its full text. */
  readonly outOfScope: readonly { readonly index: number; readonly item: string; readonly probability: number }[];
}

export interface JevTriageAnswers {
  readonly citations: readonly CitationAnswers[];
  readonly report: ReportAnswers;
  readonly evidence: readonly EvidenceUnit[];
  /**
   * The lowest support among units with a window that shows the claimed code. A unit with no
   * such window has no `matches` to read, so it isn't scored, and `unscored` counts it instead.
   * Null when no unit has one.
   */
  readonly support: number | null;
  /** Evidence units with no window that showed the claimed code. Any of them keeps the band out of `flag`. */
  readonly unscored: number;
}

function isProbability(x: unknown): x is number {
  return typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 1;
}

function readNouls(raw: unknown, ids: readonly string[]): Record<string, number> | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const answers = raw as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const id of ids) {
    const a = answers[id];
    if (a === null || typeof a !== "object") return null;
    const rec = a as Record<string, unknown>;
    if (rec.type !== "noul" || !isProbability(rec.noul)) return null;
    out[id] = rec.noul;
  }
  return out;
}

function isUsable(
  a: { readonly kind: WindowKind; readonly defines: number | null; readonly shown: number },
  thresholds: { readonly high: number },
): boolean {
  return a.shown >= thresholds.high && (a.kind !== "definition" || (a.defines ?? 0) >= thresholds.high);
}

export function citationVerdict(
  a: { readonly kind: WindowKind; readonly defines: number | null; readonly shown: number; readonly matches: number },
  thresholds: { readonly low: number; readonly high: number },
): CitationVerdict {
  if (a.shown < thresholds.low || (a.kind === "definition" && a.defines !== null && a.defines < thresholds.low)) return "not-shown";
  if (!isUsable(a, thresholds)) return "unclear";
  if (a.matches >= thresholds.high) return "supports";
  if (a.matches < thresholds.low) return "contradicts";
  return "unclear";
}

/** Which windows fast track needs, and the evidence units they form. */
export function evidencePlan(windows: readonly CodeWindow[]): { roles: ReadonlyMap<string, WindowRole>; units: readonly (readonly string[])[] } {
  const cited = windows.filter((w) => w.kind === "cited-line");
  const repeats = (w: CodeWindow): boolean => {
    const line = w.definitionLine;
    return line !== undefined && cited.some((c) => c.file === w.file && c.start <= line && line <= c.end && c.claim === w.claim);
  };
  let required = windows.filter((w) => w.kind === "cited-line" || (w.kind === "definition" && !repeats(w)));
  if (required.length === 0) required = [...windows];
  const roles = new Map<string, WindowRole>(windows.map((w) => [w.id, required.includes(w) ? "required" : "supplementary"]));
  const ranges = new Map<string, string[]>();
  for (const w of cited) {
    const key = w.range !== undefined ? `${w.file}:${w.range.start}-${w.range.end}` : w.id;
    ranges.set(key, [...(ranges.get(key) ?? []), w.id]);
  }
  const units: string[][] = [...ranges.values()];
  const claims = [...new Set(required.filter((w) => w.kind !== "cited-line").map((w) => w.claim))];
  for (const claim of claims) units.push(windows.filter((w) => w.kind !== "cited-line" && w.claim === claim).map((w) => w.id));
  return { roles, units };
}

/** Combines per-question answers in code. Returns null when any expected answer is missing or malformed. */
export function combineAnswers(
  plan: TriagePlan,
  rawByKey: ReadonlyMap<string, unknown>,
  thresholds: { readonly low: number; readonly high: number },
): JevTriageAnswers | null {
  const reportRequest = plan.requests.find((r) => r.key === "report");
  if (reportRequest === undefined) return null;
  const got = readNouls(rawByKey.get("report"), Object.keys(reportRequest.questions));
  if (got === null || got.repro_steps === undefined || got.repro_output === undefined) return null;
  const scopes: { index: number; item: string; probability: number }[] = [];
  for (const [k, item] of plan.outOfScopePolicy.entries()) {
    const p = got[`scope_${k}`];
    if (p === undefined) return null;
    scopes.push({ index: k, item, probability: p });
  }
  const reportAnswers: ReportAnswers = { reproSteps: got.repro_steps, reproOutput: got.repro_output, outOfScope: scopes };
  const { roles, units } = evidencePlan(plan.windows);
  const citations: CitationAnswers[] = [];
  for (const w of plan.windows) {
    const request = plan.requests.find((r) => r.key === w.id);
    if (request === undefined) return null;
    const got = readNouls(rawByKey.get(w.id), Object.keys(request.questions));
    if (got === null) return null;
    const shown = got.shown;
    const matches = got.matches;
    const reaches = got.reaches;
    if (shown === undefined || matches === undefined || reaches === undefined) return null;
    const defines = w.kind === "definition" ? (got.defines ?? null) : null;
    if (w.kind === "definition" && defines === null) return null;
    const impacts: number[] = [];
    for (let i = 0; `impact_${i}` in request.questions; i++) {
      const p = got[`impact_${i}`];
      if (p === undefined) return null;
      impacts.push(p);
    }
    citations.push({
      id: w.id,
      citation: w.citation,
      file: w.file,
      lines: `${w.start}-${w.end}`,
      kind: w.kind,
      role: roles.get(w.id) ?? "required",
      symbol: w.symbol,
      defines,
      shown,
      matches,
      reaches,
      impacts,
      verdict: citationVerdict({ kind: w.kind, defines, shown, matches }, thresholds),
    });
  }
  const byId = new Map(citations.map((c) => [c.id, c]));
  const ranged = new Set(plan.windows.filter((w) => w.range !== undefined).map((w) => w.id));
  const evidence: EvidenceUnit[] = units.map((ids) => {
    const members = ids.flatMap((id) => byId.get(id) ?? []);
    const usable = members.filter((c) => isUsable(c, thresholds));
    const supporting = members.filter((c) => c.verdict === "supports");
    const harms = Math.max(0, ...members.map((c) => c.impacts.length));
    const impacts = Array.from({ length: harms }, (_, i) => {
      const scores = supporting.flatMap((c) => (c.impacts[i] === undefined ? [] : [c.impacts[i]]));
      return scores.length === 0 ? null : Math.max(...scores);
    });
    return {
      windows: ids,
      supported: supporting.length > 0,
      support: usable.length === 0 ? null : Math.max(...usable.map((c) => c.matches)),
      reach: supporting.length === 0 ? null : Math.max(...supporting.map((c) => c.reaches)),
      impacts,
      ...(ids.some((id) => ranged.has(id)) ? { split: true as const } : {}),
    };
  });
  const scored = evidence.flatMap((u) => (u.support === null ? [] : [u.support]));
  const support = scored.length === 0 ? null : Math.min(...scored);
  return { citations, report: reportAnswers, evidence, support, unscored: evidence.filter((u) => u.support === null).length };
}

export type ReasonCode =
  | "deterministic-oversized-report"
  | "jev-failure"
  | "jev-malformed-response"
  | "band-flag"
  | "band-uncertain"
  | "band-clear"
  | "band-partial-evidence"
  | "no-code-evidence"
  | "fast-track-needs-verified-citations"
  | "fast-track-needs-reproduction"
  | "fast-track-blocked-by-contradiction"
  | "fast-track-needs-every-window"
  | "fast-track-needs-reachability"
  | "fast-track-needs-impact"
  | "fast-track-needs-product-code"
  | "fast-track-ambiguous-impact"
  | "fast-track-observed-reproduction"
  | "fast-track-strong-code-evidence"
  | "reporter-cited-code-absent"
  | "reporter-out-of-scope"
  | "reporter-lane-needs-deterministic-support"
  | "reporter-lane-needs-agreeing-jev"
  | "reporter-lane-needs-contradicting-window"
  | "reporter-scope-items-disagree"
  | "reporter-lane-split-range-disagrees"
  | "citation-ambiguous"
  | "citation-may-be-other-revision"
  | "reproduction-present"
  | "floor-verified-concrete-report"
  | "cited-evidence-omitted"
  | "incomplete-repository-index"
  | "out-of-scope-likely";

export const REASON_TEXT: Readonly<Record<ReasonCode, string>> = {
  "deterministic-oversized-report": "The report alone exceeds the size sec-triage sends to Jev, so a person needs to read it.",
  "jev-failure": "A Jev call failed or timed out. Security triage fails closed to human review.",
  "jev-malformed-response": "A Jev answer was missing or out of range. Security triage fails closed to human review.",
  "band-flag": "Support for the cited code's claims is at or above the high threshold.",
  "band-uncertain": "Support for the cited code's claims is between the low and high thresholds.",
  "band-clear": "Support for the cited code's claims is below the low threshold.",
  "band-partial-evidence":
    "Support reached the high threshold, but at least one cited line or claim had no window that showed its code, so the band stays uncertain.",
  "no-code-evidence": "No code window showed the code the report describes, so there is no support score.",
  "fast-track-needs-verified-citations": "Fast track requires every cited file and line to verify. Some did not.",
  "fast-track-needs-reproduction":
    "Without code evidence that shows outside input reaching every cited claim and each harm the report states, fast track requires Jev to read concrete reproduction steps and output observed from running them.",
  "fast-track-blocked-by-contradiction": "Jev says at least one cited window contradicts the claim.",
  "fast-track-needs-every-window":
    "Fast track requires Jev to support every cited line and each distinct claim the report makes about other code. At least one wasn't.",
  "fast-track-needs-reachability":
    "Without a reproduction with observed output, fast track requires a supporting window for every cited claim to show outside input reaching that code. With one, every cited claim still needs a reach score at or above the low threshold, unless plain code shows a reachable claim's window calling into it.",
  "fast-track-needs-impact":
    "Without a reproduction with observed output, fast track requires each harm the report states to be shown by a supporting window for some cited claim. At least one wasn't.",
  "fast-track-needs-product-code":
    "Every window that supports the report is in test, generated, or vendored code. Fast track requires support from the project's own code.",
  "fast-track-ambiguous-impact":
    "The report states more than three distinct harms. Without a reproduction with observed output, a person needs to decide which harms the code evidence has to show.",
  "fast-track-observed-reproduction":
    "Fast-tracked because Jev reads concrete reproduction steps and output observed from running them, and doesn't judge that outside input fails to reach any cited claim.",
  "fast-track-strong-code-evidence":
    "Fast-tracked on code evidence. Every cited claim has a window that supports it and shows outside input reaching that code, and each harm the report states is shown by at least one of them. The report shows no run, so a maintainer still has to reproduce it.",
  "reporter-cited-code-absent":
    "The report cites paths or lines this repository doesn't have, and Jev found no cited code that does what the report says.",
  "reporter-out-of-scope": "SECURITY.md lists this kind of issue as out of scope, and Jev agrees with the match.",
  "reporter-lane-needs-deterministic-support":
    "Jev's answers lean against the report, but the repository doesn't contradict it, so a person needs to decide.",
  "reporter-lane-needs-agreeing-jev":
    "Plain code found absent citations or a SECURITY.md match, but Jev's answers don't agree, so a person needs to decide.",
  "reporter-lane-needs-contradicting-window":
    "The cited code is absent, but no code window Jev read contradicts the claim that cites it. The citation may come from another release, so a person needs to decide.",
  "reporter-scope-items-disagree":
    "Plain code and Jev each match the report to SECURITY.md, but not to the same out-of-scope item, so a person needs to decide.",
  "reporter-lane-split-range-disagrees":
    "Jev's answers for the parts of one long cited range don't all contradict the claim, so a person needs to read the whole range.",
  "citation-ambiguous": "At least one citation matches more than one file, so a person needs to check which one the report means.",
  "citation-may-be-other-revision":
    "A GitHub link in the report doesn't verify against this repository at a revision sec-triage could confirm, so it may name another repository or release. A person needs to check it.",
  "reproduction-present": "Jev doesn't rule out concrete reproduction steps in the report, so it never goes back to the reporter automatically.",
  "floor-verified-concrete-report":
    "All citations verified and the report includes a runnable reproduction, so sec-triage never sends it back to the reporter automatically.",
  "cited-evidence-omitted": "Some cited lines or symbols couldn't be shown to Jev, so a person needs to check them.",
  "incomplete-repository-index":
    "Some cited paths fall outside the indexed files, such as a submodule or a truncated index, so a person needs to check them.",
  "out-of-scope-likely": "Jev matches the report to an out-of-scope item in SECURITY.md.",
};

export interface RoutingDecision {
  readonly lane: Lane;
  readonly band: BandDecision | null;
  readonly reasons: readonly ReasonCode[];
}

export function hasIncompleteIndex(facts: DeterministicFacts): boolean {
  return (
    facts.repo.indexTruncated ||
    facts.paths.some((p) => p.status === "unindexed") ||
    facts.symbols.some((s) => s.status === "unindexed" && isCountedSymbol(s))
  );
}

/**
 * Plain-code evidence strong enough to support the reporter lane. A missing symbol alone never
 * counts, because maintainer advisories name options a fix adds and functions an attacker
 * supplies. The report must cite a repository path with directories that doesn't exist, a line
 * past the end of an exactly named file, or files in a language the repository doesn't use.
 * Absent citations must also be at least as many as verified ones. None of this rules out a
 * citation from another release, so routing also needs a window Jev read to contradict the claim.
 */
export function strongAbsenceEvidence(facts: DeterministicFacts, report?: ParsedReport): string[] {
  return strongAbsence(facts, report).evidence;
}

function strongAbsence(facts: DeterministicFacts, report?: ParsedReport): { evidence: string[]; paths: PathCheck[] } {
  const none = { evidence: [], paths: [] };
  let fixOnlyPath = (_p: PathCheck): boolean => false;
  let fixOnlySymbol = (_name: string): boolean => false;
  if (report !== undefined) {
    const { claims, fixes } = claimProse(report);
    const claimText = `${report.title}\n${claims}`;
    fixOnlyPath = (p) => {
      const names = [p.cited, p.path];
      return !names.some((n) => namesPath(claimText, n)) && names.some((n) => namesPath(fixes, n));
    };
    fixOnlySymbol = (name) => {
      const names = [name, leafOf(name)];
      return !names.some((n) => mentions(claimText, n)) && names.some((n) => mentions(fixes, n));
    };
  }
  const counted = facts.paths.filter(isCountedPath);
  const fixOnlyAbsent =
    counted.filter((p) => (p.status === "missing" || p.status === "out-of-bounds" || isExactLineFailure(p)) && fixOnlyPath(p)).length +
    facts.symbols.filter((s) => isCountedSymbol(s) && s.status === "missing" && fixOnlySymbol(s.name)).length;
  const absent = facts.summary.absent - fixOnlyAbsent;
  if (absent < 1 || absent < facts.summary.verified) return none;
  const evidence: string[] = [];
  const paths: PathCheck[] = [];
  const claimed = counted.filter((p) => !fixOnlyPath(p));
  for (const p of claimed) {
    if (p.status === "missing" && p.path.replace(/^\/+/, "").includes("/")) {
      evidence.push(`missing path ${p.path}`);
      paths.push(p);
    }
    if (isExactLineFailure(p)) {
      evidence.push(`line ${p.line} past the end of ${p.resolvedPath}`);
      paths.push(p);
    }
  }
  for (const s of facts.signals) {
    if (s.code !== "foreign-language") continue;
    const ext = /^(\.\S+) files/.exec(s.detail)?.[1]?.toLowerCase();
    const foreign = claimed.filter((p) => p.status === "missing" && ext !== undefined && p.path.toLowerCase().endsWith(ext));
    if (foreign.length === 0) continue;
    evidence.push(s.detail);
    paths.push(...foreign);
  }
  return { evidence: [...new Set(evidence)], paths: [...new Set(paths)] };
}

export function hasAbsentCitationEvidence(facts: DeterministicFacts, report?: ParsedReport): boolean {
  return strongAbsenceEvidence(facts, report).length > 0;
}

export function routeFromAnswers(
  answers: JevTriageAnswers,
  facts: DeterministicFacts,
  thresholds: { readonly low: number; readonly high: number },
  context: {
    readonly uncoveredCitations?: readonly string[];
    readonly ambiguousSymbols?: readonly string[];
    /** The report, so absence evidence can leave out paths it names only in its suggested fix. */
    readonly report?: ParsedReport;
    /** The windows Jev read, so a contradiction can be tied to the claim that cites absent code. */
    readonly windows?: readonly CodeWindow[];
  } = {},
): RoutingDecision {
  const { low, high } = thresholds;
  let band = answers.support === null ? null : decideBand(answers.support, { low, high });
  const partial = band?.band === "flag" && answers.unscored > 0;
  if (band !== null && partial) {
    band = { ...band, band: "uncertain", reason: `${band.reason}, but ${answers.unscored} of ${answers.evidence.length} evidence units had no window that showed the claimed code` };
  }
  const reasons: ReasonCode[] = [band === null ? "no-code-evidence" : band.band === "flag" ? "band-flag" : band.band === "clear" ? "band-clear" : "band-uncertain"];
  if (partial) reasons.push("band-partial-evidence");
  const uncovered = context.uncoveredCitations ?? [];
  const ambiguousSymbols = context.ambiguousSymbols ?? [];
  const jevScopeItems = answers.report.outOfScope.filter((o) => o.probability >= high).map((o) => o.index);
  const jevScope = jevScopeItems.length > 0;
  if (jevScope) reasons.push("out-of-scope-likely");

  const detScopeItems = new Set(facts.threatModel.outOfScopeMatches.map((m) => m.index));
  const detScope = detScopeItems.size > 0;
  const scopeAgrees = jevScopeItems.some((item) => detScopeItems.has(item));
  if (scopeAgrees) {
    const blockers = reporterBlockers(answers, facts, uncovered, ambiguousSymbols, low);
    if (blockers.length > 0) return { lane: "escalate-deep-review", band, reasons: [...reasons, ...blockers] };
    return { lane: "request-repro-template", band, reasons: [...reasons, "reporter-out-of-scope"] };
  }
  if (detScope && jevScope) reasons.push("reporter-scope-items-disagree");

  if (band?.band === "flag") {
    const blockers: ReasonCode[] = [];
    if (!facts.paths.filter(isCountedPath).every(isPathVerified)) blockers.push("fast-track-needs-verified-citations");
    if (answers.citations.some((c) => c.verdict === "contradicts")) blockers.push("fast-track-blocked-by-contradiction");
    if (!answers.evidence.every((u) => u.supported)) blockers.push("fast-track-needs-every-window");
    if (uncovered.length > 0) blockers.push("cited-evidence-omitted");
    if (ambiguousSymbols.length > 0) blockers.push("citation-ambiguous");
    if (jevScope) blockers.push("out-of-scope-likely");
    const unitWindows = new Set(answers.evidence.flatMap((u) => u.windows));
    const supporting = answers.citations.filter((c) => unitWindows.has(c.id) && c.verdict === "supports");
    if (supporting.length > 0 && supporting.every((c) => isNonProductFile(c.file))) blockers.push("fast-track-needs-product-code");
    const paths: ReasonCode[] = [];
    const observed = answers.report.reproSteps >= high && answers.report.reproOutput >= high;
    const bound = boundToReachableUnit(answers, context.windows ?? [], { low, high });
    const reachable = answers.evidence.length > 0 && answers.evidence.every((u, i) => u.reach !== null && (u.reach >= low || bound.has(i)));
    if (observed && reachable) paths.push("fast-track-observed-reproduction");
    const reachAll = answers.evidence.length > 0 && answers.evidence.every((u) => u.reach !== null && u.reach >= high);
    const harms = context.report === undefined ? null : impactStatement(context.report).harms.length;
    const ambiguousImpact = harms === null || harms > MAX_STATED_HARMS;
    const shown = (i: number): boolean => answers.evidence.some((u) => (u.impacts[i] ?? 0) >= high);
    const impactAll = !ambiguousImpact && Array.from({ length: harms }, (_, i) => i).every(shown);
    if (reachAll && impactAll) paths.push("fast-track-strong-code-evidence");
    if (paths.length === 0 && observed) {
      blockers.push("fast-track-needs-reachability");
    } else if (paths.length === 0) {
      blockers.push("fast-track-needs-reproduction");
      if (ambiguousImpact) blockers.push("fast-track-ambiguous-impact");
      if (!reachAll) blockers.push("fast-track-needs-reachability");
      if (!ambiguousImpact && !impactAll) blockers.push("fast-track-needs-impact");
    }
    if (blockers.length === 0) return { lane: "fast-track-maintainer", band, reasons: [...reasons, ...paths] };
    return { lane: "escalate-deep-review", band, reasons: [...reasons, ...blockers] };
  }

  const jevAgainstCode =
    (band === null || band.band === "clear") && answers.citations.every((c) => c.verdict === "contradicts" || c.verdict === "not-shown");
  const detAbsent = hasAbsentCitationEvidence(facts, context.report);
  if (!detAbsent || !jevAgainstCode) {
    if ((detAbsent && !jevAgainstCode) || (detScope && !jevScope)) reasons.push("reporter-lane-needs-agreeing-jev");
    else if (band?.band === "clear" || jevScope) reasons.push("reporter-lane-needs-deterministic-support");
    return { lane: "escalate-deep-review", band, reasons };
  }
  const blockers = [...reporterBlockers(answers, facts, uncovered, ambiguousSymbols, low), ...absenceBlockers(answers, facts, context)];
  if (blockers.length > 0) return { lane: "escalate-deep-review", band, reasons: [...reasons, ...blockers] };
  return { lane: "request-repro-template", band, reasons: [...reasons, "reporter-cited-code-absent"] };
}

/**
 * Files whose code the project doesn't ship as its own. Explicit tests and mocks, docs, examples,
 * and data (rank 1), generated code (rank 3), and vendored copies (rank 4) count. A product
 * package that only shares a name with a test directory, such as `integration/`, doesn't.
 */
export function isNonProductFile(path: string): boolean {
  const rank = codeFileRank(path);
  return isTestOrMockFile(path) || rank === 1 || rank === 3 || rank === 4;
}

const NON_CALL_WORDS: ReadonlySet<string> = new Set([
  "if", "for", "while", "switch", "return", "catch", "function", "typeof", "sizeof", "new", "await", "yield", "elif", "with",
  "match", "defer", "go", "assert", "print", "super", "this", "self", "not", "and", "or", "in", "of", "else", "do", "throw",
  "def", "fn", "func", "class", "struct", "impl", "loop", "unless", "until", "when", "case", "lambda", "async",
]);

function windowSource(window: CodeWindow): string {
  return window.code
    .split("\n")
    .map((line) => line.replace(/^\s*\d+\| ?/, ""))
    .join("\n");
}

function calledNames(window: CodeWindow): Set<string> {
  const names = new Set<string>();
  for (const m of maskCommentsAndStrings(windowSource(window), window.file).matchAll(/([A-Za-z_$][\w$]*)\s*(?:!\s*)?\(/g)) {
    const name = m[1]!;
    if (name.length >= 3 && !NON_CALL_WORDS.has(name)) names.add(name);
  }
  return names;
}

function importedModules(window: CodeWindow): string[] {
  const code = maskComments(windowSource(window), window.file);
  const out: string[] = [];
  for (const m of code.matchAll(/\b(?:from|import|require|include|use)\b[^\n]*?["'`<]([^"'`>\n]+)["'`>]/g)) out.push(m[1]!);
  for (const m of code.matchAll(/^\s*(?:from\s+([\w.]+)\s+import|import\s+([\w.]+))/gm)) out.push((m[1] ?? m[2]!).replace(/\./g, "/"));
  return out;
}

function fileStem(path: string): string {
  const base = path.split("/").at(-1) ?? path;
  return base.replace(/\.[^.]+$/, "");
}

function windowBinds(from: CodeWindow, to: CodeWindow): boolean {
  if (from.id === to.id) return false;
  const toSource = windowSource(to);
  const toSymbol = to.symbol === null ? null : (symbolParts(to.symbol).at(-1) ?? null);
  const fromSource = windowSource(from);
  for (const name of calledNames(from)) {
    const defined = name === toSymbol || findDefinitionLine(toSource, name, to.file) !== null;
    if (!defined) continue;
    if (from.file !== to.file && findDefinitionLine(fromSource, name, from.file) !== null) continue;
    return true;
  }
  if (from.file === to.file) return false;
  const stem = fileStem(to.file);
  if (stem.length < 3) return false;
  return importedModules(from).some((spec) => fileStem(spec.replace(/\/+$/, "")) === stem);
}

/**
 * The indexes of evidence units that a unit at or above `high` reaches through plain-code call
 * or import links between their `supports` windows, directly or through other units in the
 * report. These are the helpers a reachable caller hands outside input to.
 */
export function boundToReachableUnit(
  answers: JevTriageAnswers,
  windows: readonly CodeWindow[],
  thresholds: { readonly low: number; readonly high: number },
): Set<number> {
  const byId = new Map(windows.map((w) => [w.id, w]));
  const verdicts = new Map(answers.citations.map((c) => [c.id, c.verdict]));
  const supporting = answers.evidence.map((u) =>
    u.windows.filter((id) => verdicts.get(id) === "supports").flatMap((id) => byId.get(id) ?? []),
  );
  const edges = (i: number, j: number): boolean => supporting[i]!.some((a) => supporting[j]!.some((b) => windowBinds(a, b)));
  const seen = new Set<number>();
  const queue = answers.evidence.flatMap((u, i) => (u.reach !== null && u.reach >= thresholds.high ? [i] : []));
  for (const i of queue) seen.add(i);
  while (queue.length > 0) {
    const i = queue.shift()!;
    for (let j = 0; j < answers.evidence.length; j++) {
      if (seen.has(j) || !edges(i, j)) continue;
      seen.add(j);
      queue.push(j);
    }
  }
  return seen;
}

/**
 * Whether any part of a split cited range fails to contradict the claim. The parts are one unit,
 * so both reporter routes need every part to contradict it.
 */
export function splitRangeDisagrees(answers: JevTriageAnswers): boolean {
  const byId = new Map(answers.citations.map((c) => [c.id, c.verdict]));
  return answers.evidence.some((u) => u.split === true && !u.windows.every((id) => byId.get(id) === "contradicts"));
}

function reporterBlockers(
  answers: JevTriageAnswers,
  facts: DeterministicFacts,
  uncovered: readonly string[],
  ambiguousSymbols: readonly string[],
  low: number,
): ReasonCode[] {
  const blockers: ReasonCode[] = [];
  if (splitRangeDisagrees(answers)) blockers.push("reporter-lane-split-range-disagrees");
  if (ambiguousSymbols.length > 0) blockers.push("citation-ambiguous");
  if (answers.report.reproSteps >= low) blockers.push("reproduction-present");
  if (facts.summary.allCitationsVerified && facts.repro.concrete) blockers.push("floor-verified-concrete-report");
  if (hasIncompleteIndex(facts)) blockers.push("incomplete-repository-index");
  if (uncovered.length > 0) blockers.push("cited-evidence-omitted");
  const counted = facts.paths.filter(isCountedPath);
  if (counted.some((p) => p.status === "ambiguous")) blockers.push("citation-ambiguous");
  if (counted.some((p) => p.source === "github-url" && !isPathVerified(p))) blockers.push("citation-may-be-other-revision");
  return blockers;
}

function absenceBlockers(
  answers: JevTriageAnswers,
  facts: DeterministicFacts,
  context: { readonly report?: ParsedReport; readonly windows?: readonly CodeWindow[] },
): ReasonCode[] {
  const sentences = new Map((context.windows ?? []).map((w) => [w.id, w.claimSentence]));
  const absent = strongAbsence(facts, context.report).paths;
  const cites = (sentence: string, p: PathCheck): boolean => {
    const names = [p.cited, p.path];
    return p.line === null ? names.some((n) => namesPath(sentence, n)) : citesLine(sentence, names, p.line);
  };
  const paired = answers.citations.some((c) => {
    const sentence = sentences.get(c.id);
    return c.verdict === "contradicts" && sentence !== undefined && absent.some((p) => cites(sentence, p));
  });
  return paired ? [] : ["reporter-lane-needs-contradicting-window"];
}

export interface TriageCost {
  readonly model: string | null;
  /** Wall time of the slowest request, since requests run in parallel. */
  readonly latencyMs: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly estimatedCostUsd: number | null;
  readonly tokenSource: "api-usage" | "stub-estimate" | "none";
  readonly requestId: string | null;
  readonly calls: number;
}

export interface WindowSummary {
  readonly id: string;
  readonly citation: string;
  readonly kind: WindowKind;
  readonly file: string;
  readonly lines: string;
  readonly symbol: string | null;
}

export interface TriageResult {
  readonly schemaVersion: 2;
  readonly reportId: string;
  readonly mode: RunMode;
  readonly lane: Lane;
  readonly decidedBy: "deterministic" | "jev" | "fail-closed";
  readonly band: DecisionBand | null;
  readonly bandReason: string | null;
  readonly thresholds: { readonly low: number; readonly high: number };
  readonly reasons: readonly { readonly code: ReasonCode; readonly text: string }[];
  readonly jev: JevTriageAnswers | null;
  readonly failure: { readonly error: string; readonly status: number | null } | null;
  readonly context: {
    readonly longContext: boolean;
    readonly estimatedRequestTokens: number;
    readonly requests: number;
    readonly windows: readonly WindowSummary[];
    readonly uncoveredCitations: readonly string[];
    /** Symbols more than one product file defines, when no cited window shows which. Absent when empty. */
    readonly ambiguousSymbols?: readonly string[];
  } | null;
  readonly cost: TriageCost;
  readonly xray: XrayReport | null;
}

export interface XrayReport {
  readonly ok: boolean;
  readonly error: string | null;
  readonly result: XrayAblationResult | null;
}

export interface TriageOptions {
  readonly runner: JevRunner;
  readonly mode: RunMode;
  readonly model?: string;
  readonly thresholds?: { readonly low: number; readonly high: number };
  readonly deadlineMs?: number;
  readonly xray?: boolean;
  readonly xrayDeadlineMs?: number;
}

const NO_COST: TriageCost = {
  model: null,
  latencyMs: null,
  inputTokens: null,
  outputTokens: null,
  estimatedCostUsd: null,
  tokenSource: "none",
  requestId: null,
  calls: 0,
};

function reasonList(codes: readonly ReasonCode[]): { code: ReasonCode; text: string }[] {
  return [...new Set(codes)].map((code) => ({ code, text: REASON_TEXT[code] }));
}

async function mapPool<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T);
    }
  });
  await Promise.all(workers);
  return results;
}

type Outcome = JevRunOutcome<Questions>;

function failureOf(error: string, latencyMs: number | null = null): Outcome {
  return { ok: false, error, status: undefined, latencyMs: latencyMs ?? 0 };
}

async function evaluateAll(
  runner: JevRunner,
  requests: readonly PlannedRequest[],
  model: string,
  deadlineMs: number,
): Promise<{ outcomes: Outcome[] } | { failure: string }> {
  return withDeadline<{ outcomes: Outcome[] } | { failure: string }>(
    async (signal) => {
      const outcomes = await mapPool(requests, REQUEST_CONCURRENCY, async (r): Promise<Outcome> => {
        if (signal.aborted) return failureOf("aborted");
        const request: SystemOneRequest<Questions> = { state: r.state, questions: r.questions, model };
        const options: JevRunnerOptions = { enableLongContext: r.longContext, timeoutMs: r.longContext ? 60_000 : 20_000, signal };
        try {
          const out: unknown = await runner.evaluate(request, options);
          return out !== null && typeof out === "object" ? (out as Outcome) : failureOf("Jev runner returned no outcome");
        } catch (err) {
          return failureOf(err instanceof Error ? err.message : String(err));
        }
      });
      return { outcomes };
    },
    deadlineMs,
    (error) => ({ failure: error }),
  );
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function tokenField(v: unknown): boolean {
  return v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
}

function envelopeOk(outcome: Outcome): boolean {
  if (outcome.ok !== true) return false;
  const rawUsage: unknown = isPlainObject(outcome.result) ? outcome.result.usage : undefined;
  return (
    isPlainObject(outcome.meta) &&
    typeof outcome.meta.model === "string" &&
    outcome.meta.model.trim().length > 0 &&
    tokenField(outcome.meta.inputTokens) &&
    tokenField(outcome.meta.outputTokens) &&
    isPlainObject(outcome.result) &&
    typeof outcome.result.model === "string" &&
    outcome.result.model.trim().length > 0 &&
    isPlainObject(outcome.result.answers) &&
    isPlainObject(rawUsage) &&
    tokenField(rawUsage.input_tokens) &&
    tokenField(rawUsage.output_tokens)
  );
}

function sumCost(outcomes: readonly Outcome[], mode: RunMode): TriageCost {
  const ok = outcomes.filter((o): o is Extract<Outcome, { ok: true }> => o.ok === true && isPlainObject(o.meta));
  const sum = (pick: (o: (typeof ok)[number]) => number | null | undefined): number | null => {
    if (ok.length === 0) return null;
    let total = 0;
    for (const o of ok) {
      const v = pick(o);
      if (typeof v !== "number") return null;
      total += v;
    }
    return total;
  };
  const latencies = outcomes.map((o): unknown => {
    if (!isPlainObject(o)) return null;
    return o.ok === true ? (isPlainObject(o.meta) ? o.meta.latencyMs : null) : o.latencyMs;
  });
  const numeric = latencies.filter((l): l is number => typeof l === "number");
  return {
    model: ok.find((o) => typeof o.meta.model === "string")?.meta.model ?? null,
    latencyMs: numeric.length === 0 ? null : Math.max(...numeric),
    inputTokens: sum((o) => o.meta.inputTokens),
    outputTokens: sum((o) => o.meta.outputTokens),
    estimatedCostUsd: sum((o) => o.meta.estimatedCostUsd),
    tokenSource: ok.length === 0 ? "none" : mode === "live" ? "api-usage" : "stub-estimate",
    requestId: ok.find((o) => o.meta.requestId !== undefined)?.meta.requestId ?? null,
    calls: outcomes.length,
  };
}

export const XRAY_QUESTION = noul("Does this text give steps that reproduce a security problem?", {
  true: "It gives exact commands, requests, input files, or a program to run, with real values instead of placeholders.",
  false: "It only describes the problem, uses placeholders, or gives no steps.",
});

export function buildXrayChunks(report: ParsedReport): NamedChunk[] {
  return report.sections.map((section, i) => ({ id: `report:${i}:${section.heading}`, text: section.text }));
}

export async function triageReport(
  params: {
    readonly report: ParsedReport;
    readonly facts: DeterministicFacts;
    readonly policy: SecurityPolicy | null;
    readonly repo: RepoIndex;
  },
  options: TriageOptions,
): Promise<TriageResult> {
  const { report, facts, policy, repo } = params;
  const thresholds = { ...(options.thresholds ?? DEFAULT_THRESHOLDS) };
  validateThresholds(thresholds.low, thresholds.high);
  const model = options.model ?? DEFAULT_MODEL;
  const common = { schemaVersion: 2 as const, reportId: report.id, mode: options.mode, thresholds };

  if (estimateTokens(report.text) > OVERSIZED_REPORT_TOKENS) {
    return {
      ...common,
      lane: "escalate-deep-review",
      decidedBy: "deterministic",
      band: null,
      bandReason: null,
      reasons: reasonList(["deterministic-oversized-report"]),
      jev: null,
      failure: null,
      context: null,
      cost: NO_COST,
      xray: null,
    };
  }

  const plan = planTriage({ report, facts, policy, repo });
  const context = {
    longContext: plan.longContext,
    estimatedRequestTokens: plan.estimatedRequestTokens,
    requests: plan.requests.length,
    windows: plan.windows.map((w) => ({ id: w.id, citation: w.citation, kind: w.kind, file: w.file, lines: `${w.start}-${w.end}`, symbol: w.symbol })),
    uncoveredCitations: plan.uncovered,
    ...(plan.ambiguous.length > 0 ? { ambiguousSymbols: plan.ambiguous } : {}),
  };
  const failClosed = (
    reason: ReasonCode,
    error: string,
    failure: { readonly error: string; readonly status: number | null },
    cost: TriageCost,
  ): TriageResult => {
    const decision = decideOnFailure(error, "fail-closed");
    return {
      ...common,
      lane: "escalate-deep-review",
      decidedBy: "fail-closed",
      band: decision.band,
      bandReason: decision.reason,
      reasons: reasonList([reason]),
      jev: null,
      failure,
      context,
      cost,
      xray: null,
    };
  };

  const deadlineMs = options.deadlineMs ?? (plan.longContext ? 180_000 : 60_000);
  const evaluated = await evaluateAll(options.runner, plan.requests, model, deadlineMs);
  if ("failure" in evaluated) {
    return failClosed("jev-failure", evaluated.failure, { error: evaluated.failure, status: null }, { ...NO_COST, calls: plan.requests.length });
  }
  const outcomes = evaluated.outcomes;
  const cost = sumCost(outcomes, options.mode);
  const failed = outcomes.find((o) => !isPlainObject(o) || o.ok !== true);
  if (failed !== undefined) {
    const f: Record<string, unknown> = isPlainObject(failed) ? failed : {};
    const error = typeof f.error === "string" ? f.error : "Jev runner returned no outcome";
    return failClosed("jev-failure", error, { error, status: typeof f.status === "number" ? f.status : null }, cost);
  }
  if (!outcomes.every(envelopeOk)) {
    return failClosed("jev-malformed-response", "malformed Jev response", { error: "malformed Jev response envelope", status: null }, cost);
  }
  const rawByKey = new Map<string, unknown>(
    plan.requests.map((r, i) => {
      const o = outcomes[i];
      return [r.key, o !== undefined && o.ok ? o.result.answers : undefined];
    }),
  );
  const answers = combineAnswers(plan, rawByKey, thresholds);
  if (answers === null) {
    return failClosed("jev-malformed-response", "malformed Jev response", { error: "malformed Jev response", status: null }, cost);
  }

  const routing = routeFromAnswers(answers, facts, thresholds, {
    uncoveredCitations: plan.uncovered,
    ambiguousSymbols: plan.ambiguous,
    report,
    windows: plan.windows,
  });

  let xray: XrayReport | null = null;
  if (options.xray) {
    xray = await withDeadline<XrayReport>(
      async (signal) => {
        const result = await runChunkAblation({
          runner: options.runner,
          chunks: buildXrayChunks(report),
          question: XRAY_QUESTION,
          model,
          runnerOptions: { enableLongContext: false, timeoutMs: 20_000, signal },
        });
        return { ok: true, error: null, result };
      },
      options.xrayDeadlineMs ?? deadlineMs,
      (error) => ({ ok: false, error, result: null }),
    );
  }

  return {
    ...common,
    lane: routing.lane,
    decidedBy: "jev",
    band: routing.band?.band ?? null,
    bandReason: routing.band?.reason ?? null,
    reasons: reasonList(routing.reasons),
    jev: answers,
    failure: null,
    context,
    cost,
    xray,
  };
}
