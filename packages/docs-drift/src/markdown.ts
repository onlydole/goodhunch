import type { NamedChunk } from "@goodhunch/core";
import type { RepoSnapshot } from "./repo.ts";

export function isDocPath(path: string): boolean {
  const parts = path.split("/");
  const dirs = parts.slice(0, -1);
  if (dirs.some((p) => /^(?:testdata|__tests__)$/i.test(p))) return false;
  const base = parts.at(-1) ?? "";
  if (/^readme(?:\.[\w-]+)?\.mdx?$/i.test(base)) return true;
  if (/^(?:agents|contributing)\.md$/i.test(base)) return true;
  return /\.mdx?$/i.test(base) && dirs.some((p) => p.toLowerCase() === "docs");
}

interface Fence {
  readonly char: string;
  readonly length: number;
}

/** A CommonMark fence opener. Backtick fences can't carry a backtick in their info string. */
function openingFence(line: string): Fence | null {
  const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/.exec(line);
  if (!m) return null;
  if (m[1]![0] === "`" && m[2]!.includes("`")) return null;
  return { char: m[1]![0]!, length: m[1]!.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const m = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line);
  return m !== null && m[1]![0] === fence.char && m[1]!.length >= fence.length;
}

/** True for each 0-based line index that sits inside a fenced code block (fence lines included). */
export function fencedLineMask(lines: readonly string[]): boolean[] {
  const mask: boolean[] = [];
  let fence: Fence | null = null;
  for (const line of lines) {
    if (fence !== null) {
      mask.push(true);
      if (closesFence(line, fence)) fence = null;
    } else {
      fence = openingFence(line);
      mask.push(fence !== null);
    }
  }
  return mask;
}

export interface DocLink {
  readonly target: string;
  /** 1-based line number. */
  readonly line: number;
  readonly isImage: boolean;
}

const INLINE_LINK_RE = /(!?)\[(?:[^\]\\]|\\.)*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const HTML_SRC_RE = /<(?:img|source)\b[^>]*?\ssrc\s*=\s*["']([^"'\s]+)/gi;
const HTML_SRCSET_RE = /<(?:img|source)\b[^>]*?\ssrcset\s*=\s*["']([^"']+)["']/gi;

const blank = (text: string) => text.replace(/[^\n]/g, " ");

function blankInline(text: string, startInComment: boolean): { text: string; inComment: boolean } {
  let out = "";
  let i = 0;
  let inComment = startInComment;
  while (i < text.length) {
    if (inComment) {
      const end = text.indexOf("-->", i);
      if (end === -1) {
        out += blank(text.slice(i));
        i = text.length;
      } else {
        out += blank(text.slice(i, end + 3));
        i = end + 3;
        inComment = false;
      }
      continue;
    }
    if (text[i] === "`") {
      let n = 1;
      while (text[i + n] === "`") n++;
      const run = "`".repeat(n);
      let close = -1;
      for (let j = text.indexOf(run, i + n); j !== -1; j = text.indexOf(run, j + 1)) {
        if (text[j - 1] !== "`" && text[j + n] !== "`") {
          close = j;
          break;
        }
      }
      if (close === -1) {
        out += run;
        i += n;
      } else {
        out += blank(text.slice(i, close + n));
        i = close + n;
      }
      continue;
    }
    if (text.startsWith("<!--", i)) {
      inComment = true;
      continue;
    }
    out += text[i];
    i++;
  }
  return { text: out, inComment };
}

function linkScanLines(raw: readonly string[]): { lines: string[]; fenced: boolean[] } {
  const lines = [...raw];
  const fenced = raw.map(() => false);
  let fence: Fence | null = null;
  let inComment = false;
  let i = 0;
  while (i < raw.length) {
    const line = raw[i]!;
    if (fence !== null) {
      fenced[i] = true;
      if (closesFence(line, fence)) fence = null;
      i++;
      continue;
    }
    if (!inComment) {
      const open = openingFence(line);
      if (open !== null) {
        fence = open;
        fenced[i] = true;
        i++;
        continue;
      }
      if (line.trim() === "") {
        i++;
        continue;
      }
    }
    let j = i + 1;
    while (j < raw.length && raw[j]!.trim() !== "" && openingFence(raw[j]!) === null) j++;
    const scanned = blankInline(raw.slice(i, j).join("\n"), inComment);
    scanned.text.split("\n").forEach((text, k) => {
      lines[i + k] = text;
    });
    inComment = scanned.inComment;
    i = j;
  }
  return { lines, fenced };
}

export function parseSrcset(value: string): string[] {
  const urls: string[] = [];
  let i = 0;
  while (i < value.length) {
    while (i < value.length && /[\s,]/.test(value[i]!)) i++;
    if (i >= value.length) break;
    let start = i;
    while (i < value.length && !/\s/.test(value[i]!)) i++;
    let url = value.slice(start, i);
    let ended = false;
    if (url.endsWith(",")) {
      url = url.replace(/,+$/, "");
      ended = true;
    }
    if (url !== "") urls.push(url);
    if (ended) continue;
    let depth = 0;
    while (i < value.length) {
      const ch = value[i]!;
      if (ch === "(") depth++;
      else if (ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        i++;
        break;
      }
      i++;
    }
    start = i;
  }
  return urls;
}

const HTML_HREF_RE = /<a\b[^>]*?\shref\s*=\s*["']([^"']+)["']/gi;
const REF_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s*(<[^>]+>|\S+)/;

export function extractLinks(content: string): DocLink[] {
  const { lines, fenced: mask } = linkScanLines(content.split("\n"));
  const links: DocLink[] = [];
  lines.forEach((raw, index) => {
    if (mask[index]) return;
    const line = raw;
    const lineNo = index + 1;
    for (const m of line.matchAll(INLINE_LINK_RE)) {
      links.push({ target: m[2]!.replace(/^<|>$/g, ""), line: lineNo, isImage: m[1] === "!" });
    }
    for (const m of line.matchAll(HTML_SRCSET_RE)) {
      for (const url of parseSrcset(m[1]!)) links.push({ target: url, line: lineNo, isImage: true });
    }
    for (const m of line.matchAll(HTML_SRC_RE)) {
      links.push({ target: m[1]!, line: lineNo, isImage: true });
    }
    for (const m of line.matchAll(HTML_HREF_RE)) {
      links.push({ target: m[1]!, line: lineNo, isImage: false });
    }
    const ref = REF_DEF_RE.exec(line);
    if (ref) {
      const target = ref[1]!.replace(/^<|>$/g, "");
      links.push({ target, line: lineNo, isImage: /\.(?:png|jpe?g|gif|svg|webp)$/i.test(target) });
    }
  });
  return links;
}

export function isExternalTarget(target: string): boolean {
  return /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\{\{|\$\{)/i.test(target);
}

/**
 * Resolves a doc-relative link target to a repo-relative path. Returns null when the target
 * escapes the repository root.
 */
export function resolveDocTarget(docPath: string, target: string): string | null {
  let clean = target.split("#")[0]!.split("?")[0]!;
  try {
    clean = decodeURIComponent(clean);
  } catch {
  }
  if (clean === "") return null;
  const baseParts = clean.startsWith("/") ? [] : docPath.split("/").slice(0, -1);
  const parts = [...baseParts];
  for (const segment of clean.replace(/^\/+/, "").split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      parts.push(segment);
    }
  }
  return parts.join("/");
}

const KNOWN_SITE_ROOTS = [
  "docs",
  "documentation",
  "documentation/docs",
  "documentation/static",
  "site/content",
  "site/static",
  "website/docs",
  "website/static",
  "public",
  "static",
  "assets",
] as const;

const SITE_CONFIG_RE = /(?:^|\/)(?:mint\.json|docs\.json|docusaurus\.config\.[cm]?[jt]s|hugo\.toml|mkdocs\.yml|\.vitepress\/config\.[cm]?[jt]s)$/i;

export function detectSiteRoots(repo: RepoSnapshot): string[] {
  const roots = new Set<string>();
  for (const candidate of KNOWN_SITE_ROOTS) {
    if (repo.isDirectory(candidate)) roots.add(candidate);
  }
  for (const file of repo.listFiles()) {
    if (!SITE_CONFIG_RE.test(file)) continue;
    const slash = file.lastIndexOf("/");
    const dir = slash === -1 ? "" : file.slice(0, slash);
    if (dir !== "") roots.add(dir);
    for (const sub of ["docs", "content", "static", "public"]) {
      const p = dir === "" ? sub : `${dir}/${sub}`;
      if (repo.isDirectory(p)) roots.add(p);
    }
  }
  return [...roots];
}

export interface TargetResolution {
  readonly resolved: string | null;
  readonly exists: boolean;
  readonly matchedPath: string | null;
  readonly isRootRelative: boolean;
}

const DOC_ROUTE_SUFFIXES = [".md", ".mdx", "/index.md", "/index.mdx", "/_index.md", "/README.md"] as const;

export function targetCandidatePaths(
  resolved: string,
  isRootRelative: boolean,
  isImage: boolean,
  siteRoots: readonly string[] = [],
): string[] {
  if (resolved === "") return [];
  const seen = new Set<string>();
  const out: string[] = [];
  const addVariants = (basePath: string) => {
    const push = (candidate: string) => {
      if (candidate !== "" && !seen.has(candidate)) {
        seen.add(candidate);
        out.push(candidate);
      }
    };
    push(basePath);
    if (isImage) return;
    const clean = basePath.replace(/\/+$/, "");
    for (const suffix of DOC_ROUTE_SUFFIXES) {
      push(`${clean}${suffix}`);
    }
  };

  addVariants(resolved);
  if (isRootRelative) {
    for (const root of siteRoots) {
      addVariants(`${root}/${resolved}`);
      const rootLeaf = root.split("/").at(-1) ?? "";
      if (rootLeaf !== "" && resolved.startsWith(`${rootLeaf}/`)) {
        addVariants(`${root}/${resolved.slice(rootLeaf.length + 1)}`);
      }
    }
  }
  return out;
}

export function resolveRepoTarget(
  repo: RepoSnapshot,
  docPath: string,
  target: string,
  isImage: boolean,
  siteRoots: readonly string[] = [],
): TargetResolution {
  const clean = target.split("#")[0]!.split("?")[0]!;
  const isRootRelative = clean.startsWith("/");
  const resolved = resolveDocTarget(docPath, target);
  if (resolved === null || resolved === "") {
    return { resolved, exists: false, matchedPath: null, isRootRelative };
  }
  for (const candidate of targetCandidatePaths(resolved, isRootRelative, isImage, siteRoots)) {
    if (repo.exists(candidate) && (!isRootRelative || !repo.isDirectory(candidate))) {
      return { resolved, exists: true, matchedPath: candidate, isRootRelative };
    }
  }
  return { resolved, exists: false, matchedPath: null, isRootRelative };
}

export interface Mention {
  /** 1-based line number. */
  readonly line: number;
  readonly text: string;
  readonly inCode: boolean;
  readonly ignored: boolean;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export const IGNORE_MARKER = "docs-drift-ignore";

export function findMentions(
  content: string,
  needle: string,
  options: { caseInsensitive?: boolean; leadingLineIgnored?: boolean } = {},
): Mention[] {
  const lines = content.split("\n");
  const mask = fencedLineMask(lines);
  const re = new RegExp(`(?<![\\w-])${escapeRegExp(needle)}(?![\\w-])`, options.caseInsensitive ? "i" : "");
  const out: Mention[] = [];
  lines.forEach((line, index) => {
    if (!re.test(line)) return;
    const inlineCode = [...line.matchAll(/(`+)((?:(?!\1).)+)\1/g)].some((m) => re.test(m[2]!));
    out.push({
      line: index + 1,
      text: line.trim(),
      inCode: mask[index]! || inlineCode,
      ignored:
        line.includes(IGNORE_MARKER) ||
        (index > 0 ? (lines[index - 1]?.includes(IGNORE_MARKER) ?? false) : options.leadingLineIgnored === true),
    });
  });
  return out;
}

export function codeText(content: string): string {
  const lines = content.split("\n");
  const mask = fencedLineMask(lines);
  const parts: string[] = [];
  lines.forEach((line, index) => {
    if (mask[index]) parts.push(line);
    else for (const m of line.matchAll(/(`+)((?:(?!\1).)+)\1/g)) parts.push(m[2]!);
  });
  return parts.join("\n");
}

function slugify(heading: string): string {
  const slug = heading
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-");
  return slug === "" ? "section" : slug;
}

export interface DocSection {
  readonly id: string;
  readonly heading: string;
  readonly headingPath: readonly string[];
  /** 1-based inclusive line range in the source document. */
  readonly startLine: number;
  readonly endLine: number;
  readonly text: string;
}

export function parseDocSections(docPath: string, content: string): DocSection[] {
  const lines = content.split("\n");
  const mask = fencedLineMask(lines);
  const sections: DocSection[] = [];
  const seen = new Map<string, number>();
  const stack: { level: number; text: string }[] = [];
  let current: {
    id: string;
    heading: string;
    headingPath: string[];
    startLine: number;
    lines: string[];
  } = {
    id: "preamble",
    heading: "Preamble",
    headingPath: [],
    startLine: 1,
    lines: [],
  };

  const flush = (endLine: number) => {
    if (!current.lines.some((l) => l.trim() !== "")) return;
    sections.push({
      id: `${docPath}#${current.id}`,
      heading: current.heading,
      headingPath: [...current.headingPath],
      startLine: current.startLine,
      endLine,
      text: current.lines.join("\n").trim(),
    });
  };

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    const heading = !mask[index] ? /^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (heading) {
      flush(lineNo - 1);
      const level = heading[1]!.length;
      const title = heading[2]!.trim();
      while (stack.length > 0 && stack.at(-1)!.level >= level) stack.pop();
      stack.push({ level, text: title });
      const base = slugify(title);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      current = {
        id: n === 0 ? base : `${base}-${n}`,
        heading: title,
        headingPath: stack.map((s) => s.text),
        startLine: lineNo,
        lines: [line],
      };
    } else {
      current.lines.push(line);
    }
  });
  flush(lines.length);
  return sections;
}

const TRIMMED_MARKER = "\n[section trimmed]";

function trimToMaxChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= TRIMMED_MARKER.length) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - TRIMMED_MARKER.length)}${TRIMMED_MARKER}`;
}

function renderKeptLines(lines: readonly string[], kept: ReadonlySet<number>): string {
  const sorted = [...kept].sort((a, b) => a - b);
  const out: string[] = [];
  let prev = -1;
  for (const idx of sorted) {
    if (prev !== -1 && idx > prev + 1) out.push("...");
    out.push(lines[idx]!);
    prev = idx;
  }
  return out.join("\n");
}

export function windowSectionText(
  section: DocSection,
  focusLines: readonly number[],
  maxChars = 4000,
): { readonly text: string; readonly truncated: boolean } {
  if (section.text.length <= maxChars) return { text: section.text, truncated: false };
  const lines = section.text.split("\n");
  if (focusLines.length === 0) {
    return { text: trimToMaxChars(section.text, maxChars), truncated: true };
  }
  const headingLine = /^#{1,6}\s/.test(lines[0] ?? "") ? lines[0]! : null;
  const relativeFocus = [
    ...new Set(
      focusLines
        .map((l) => l - section.startLine)
        .filter((i) => i >= 0 && i < lines.length),
    ),
  ].sort((a, b) => a - b);
  if (relativeFocus.length === 0) {
    return { text: trimToMaxChars(section.text, maxChars), truncated: true };
  }

  const keep = new Set<number>();
  for (const idx of relativeFocus) {
    keep.add(idx);
    if (renderKeptLines(lines, keep).length > maxChars) {
      keep.delete(idx);
    }
  }
  if (keep.size === 0) {
    return { text: trimToMaxChars(lines[relativeFocus[0]!]!, maxChars), truncated: true };
  }

  if (headingLine !== null && !keep.has(0)) {
    keep.add(0);
    if (renderKeptLines(lines, keep).length > maxChars) {
      keep.delete(0);
    }
  }

  const radius = 20;
  for (let d = 1; d <= radius; d++) {
    let addedAny = false;
    for (const idx of relativeFocus) {
      for (const candidate of [idx - d, idx + d]) {
        if (candidate < 0 || candidate >= lines.length || keep.has(candidate)) continue;
        keep.add(candidate);
        if (renderKeptLines(lines, keep).length <= maxChars) {
          addedAny = true;
        } else {
          keep.delete(candidate);
        }
      }
    }
    if (!addedAny) break;
  }

  return { text: renderKeptLines(lines, keep), truncated: true };
}

export function splitSections(docPath: string, content: string, maxSections = 12): NamedChunk[] {
  const lines = content.split("\n");
  const mask = fencedLineMask(lines);
  const sections: { id: string; lines: string[] }[] = [];
  const seen = new Map<string, number>();
  let current: { id: string; lines: string[] } = { id: "preamble", lines: [] };
  lines.forEach((line, index) => {
    const heading = !mask[index] ? /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (heading) {
      if (current.lines.some((l) => l.trim() !== "")) sections.push(current);
      const base = slugify(heading[1]!);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      current = { id: n === 0 ? base : `${base}-${n}`, lines: [line] };
    } else {
      current.lines.push(line);
    }
  });
  if (current.lines.some((l) => l.trim() !== "")) sections.push(current);

  let merged = sections;
  while (merged.length > maxSections) {
    const next: { id: string; lines: string[] }[] = [];
    for (let i = 0; i < merged.length; i += 2) {
      const a = merged[i]!;
      const b = merged[i + 1];
      next.push(b === undefined ? a : { id: `${a.id}+${b.id}`, lines: [...a.lines, ...b.lines] });
    }
    merged = next;
  }
  return merged.map((s) => ({ id: `${docPath}#${s.id}`, text: s.lines.join("\n").trim() }));
}
