import { asRecord, createStubJevRunner, type JevRunner, type Questions, type SystemOneRequest, type SystemOneResult } from "@goodhunch/core";
import { Image } from "@typesafe-ai/sdk";
import { diffImages, regionStats, type DiffRegion } from "./image-diff.ts";
import { decodePng, type RgbaImage } from "./png.ts";
import type { SurfaceChange } from "./surface.ts";
import type { VisualCheckKey } from "./visual-drift.ts";

export const STUB_MODEL = "stub-heuristic";

type AnyAnswer = Record<string, unknown>;

function stubResult(answers: Record<string, AnyAnswer>): SystemOneResult<Questions> {
  return {
    model: STUB_MODEL,
    answers: answers as unknown as SystemOneResult<Questions>["answers"],
    usage: { input_tokens: null, output_tokens: null },
  };
}

function jitter(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 20) / 1000;
}

function hasToken(text: string, token: string, caseInsensitive = false): boolean {
  if (token === "") return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${escaped}(?![\\w-])`, caseInsensitive ? "i" : "").test(text);
}

export function stubFactQuestionProbability(
  questionSuffix: string,
  change: SurfaceChange,
  sectionText: string,
  seed: string,
): number {
  let p = 0.05;
  switch (change.kind) {
    case "flag_renamed":
    case "flag_removed":
      p = hasToken(sectionText, change.old_flag) ? 0.91 : 0.05;
      break;
    case "flag_added": {
      const siblingHits = change.siblings.filter((s) => hasToken(sectionText, s)).length;
      const mentionsCmd = change.command !== null && hasToken(sectionText, change.command, true);
      if (questionSuffix === "same_surface") {
        p = mentionsCmd || siblingHits >= 2 ? 0.9 : siblingHits === 1 ? 0.65 : 0.12;
      } else {
        const missing = !hasToken(sectionText, change.new_flag);
        p = missing && siblingHits >= 2 ? 0.64 : missing && mentionsCmd ? 0.58 : 0.06;
      }
      break;
    }
    case "env_renamed":
    case "env_removed":
      p = hasToken(sectionText, change.old_env) ? 0.9 : 0.05;
      break;
    case "env_added": {
      const siblingHits = change.siblings.filter((s) => hasToken(sectionText, s)).length;
      if (questionSuffix === "same_surface") p = siblingHits >= 2 ? 0.88 : 0.14;
      else p = !hasToken(sectionText, change.new_env) && siblingHits >= 2 ? 0.63 : 0.06;
      break;
    }
    case "default_changed": {
      const hasName = hasToken(sectionText, change.name);
      const hasOld = hasToken(sectionText, change.old_value);
      const hasNew = hasToken(sectionText, change.new_value);
      p = hasName && hasOld && !hasNew ? 0.84 : 0.07;
      break;
    }
    case "version_changed": {
      const stale =
        change.runtime === "image"
          ? sectionText.includes(change.old_version)
          : change.stale_numbers.some((n) => hasToken(sectionText, n));
      p = stale ? 0.87 : 0.04;
      break;
    }
    case "script_or_command_changed": {
      if (change.change_type === "removed" || change.change_type === "renamed") {
        p = change.old_name !== null && hasToken(sectionText, change.old_name) ? 0.85 : 0.06;
      } else if (change.change_type === "modified") {
        p = change.old_command !== null && sectionText.includes(change.old_command) ? 0.78 : 0.08;
      } else {
        const sibHits = change.siblings.filter((s) => hasToken(sectionText, s)).length;
        if (questionSuffix === "same_surface") p = sibHits >= 2 ? 0.84 : 0.15;
        else p = change.new_name !== null && !hasToken(sectionText, change.new_name) && sibHits >= 2 ? 0.6 : 0.06;
      }
      break;
    }
    case "config_key_changed": {
      const hasConfigKey = (key: string) =>
        hasToken(sectionText, key) || (key.includes(".") && hasToken(sectionText, key.split(".").at(-1)!));
      if (change.change_type === "removed" || change.change_type === "renamed") {
        p = change.old_key !== null && hasConfigKey(change.old_key) ? 0.86 : 0.05;
      } else {
        const sibHits = change.siblings.filter((s) => hasConfigKey(s)).length;
        if (questionSuffix === "same_surface") p = sibHits >= 2 ? 0.85 : 0.15;
        else p = change.new_key !== null && !hasConfigKey(change.new_key) && sibHits >= 2 ? 0.62 : 0.06;
      }
      break;
    }
    case "export_changed": {
      if (change.change_type === "removed" || change.change_type === "renamed") {
        p = change.old_name !== null && hasToken(sectionText, change.old_name) ? 0.84 : 0.06;
      } else if (change.change_type === "signature_changed") {
        p = change.new_name !== null && hasToken(sectionText, change.new_name) ? 0.48 : 0.06;
      } else {
        const sibHits = change.siblings.filter((s) => hasToken(sectionText, s)).length;
        if (questionSuffix === "same_surface") p = sibHits >= 2 ? 0.84 : 0.15;
        else p = change.new_name !== null && !hasToken(sectionText, change.new_name) && sibHits >= 2 ? 0.6 : 0.06;
      }
      break;
    }
    case "ui_or_usage_string_changed":
      p = hasToken(sectionText, change.old_text, true) ? 0.81 : 0.06;
      break;
    case "command_behavior_changed": {
      const mentionsSubject = hasToken(sectionText, change.subject, true);
      if (questionSuffix === "same_surface") p = mentionsSubject ? 0.82 : 0.12;
      else p = mentionsSubject ? 0.52 : 0.08;
      break;
    }
  }
  return Math.min(0.99, p + jitter(`${seed}:${questionSuffix}`));
}

function textHandler(request: SystemOneRequest<Questions>): SystemOneResult<Questions> {
  const questions = request.questions;
  const target = questions.target;
  if (target !== undefined) {
    const state = asRecord(request.state);
    const items = state !== null ? asRecord(state.items) : null;
    if (items !== null) {
      const firstKey = Object.keys(items)[0];
      const item = firstKey !== undefined ? asRecord(items[firstKey]) : null;
      if (item !== null) {
        const sectionText = String(item.doc_section ?? "");
        const change = item.change as SurfaceChange | undefined;
        const seed = String(state?.doc_path ?? "");
        const p =
          change !== undefined
            ? stubFactQuestionProbability("primary", change, sectionText, seed)
            : 0.05;
        return stubResult({ target: { type: "noul", noul: p } });
      }
    }
    const instructions = asRecord(target.instructions) ?? {};
    const change = instructions.change as SurfaceChange | undefined;
    const text = typeof request.state === "string" ? request.state : JSON.stringify(request.state);
    const seed = String(instructions.doc_path ?? "");
    const p =
      change !== undefined
        ? stubFactQuestionProbability("primary", change, text, seed)
        : 0.05;
    return stubResult({ target: { type: "noul", noul: p } });
  }
  const state = asRecord(request.state);
  if (state === null) throw new Error("text stub expects an object state");
  const items = asRecord(state.items);
  if (items === null) throw new Error("text stub expects state.items");
  const docPath = String(state.doc_path ?? "");
  const answers: Record<string, AnyAnswer> = {};
  for (const [key, question] of Object.entries(questions)) {
    if (question.type !== "noul") continue;
    const splitIdx = key.indexOf("__");
    const itemId = splitIdx === -1 ? key : key.slice(0, splitIdx);
    const suffix = splitIdx === -1 ? "primary" : key.slice(splitIdx + 2);
    const item = asRecord(items[itemId]);
    if (item === null) throw new Error(`text stub missing item ${itemId}`);
    const sectionText = String(item.doc_section ?? "");
    const change = item.change as SurfaceChange;
    const p = stubFactQuestionProbability(suffix, change, sectionText, `${docPath}:${key}`);
    answers[key] = { type: "noul", noul: p };
  }
  return stubResult(answers);
}

function assetBytes(value: unknown): Uint8Array[] {
  const out: Uint8Array[] = [];
  const visit = (v: unknown) => {
    if (v instanceof Image) {
      if (v.data instanceof Uint8Array) out.push(v.data);
      return;
    }
    const rec = asRecord(v);
    if (rec !== null && Array.isArray(rec.assets)) {
      for (const a of rec.assets) visit(a);
    }
  };
  visit(value);
  return out;
}

interface RegionFeatures {
  readonly region: DiffRegion;
  readonly areaShare: number;
  readonly inkRatio: number;
  readonly rangeRatio: number;
  readonly storedInk: number;
}

function regionFeatures(stored: RgbaImage, fresh: RgbaImage, regions: readonly DiffRegion[]): RegionFeatures[] {
  return regions.map((region) => {
    const s = regionStats(stored, region.pixelBox);
    const f = regionStats(fresh, region.pixelBox);
    return {
      region,
      areaShare: (region.pixelBox.width * region.pixelBox.height) / (fresh.width * fresh.height),
      inkRatio: f.inkPixels / Math.max(1, s.inkPixels),
      rangeRatio: f.lumRange / Math.max(1, s.lumRange),
      storedInk: s.inkPixels,
    };
  });
}

export function stubVisualProbabilities(stored: RgbaImage, fresh: RgbaImage): Record<VisualCheckKey, number> {
  const p: Record<VisualCheckKey, number> = {
    layout_shift: 0.08,
    changed_label: 0.1,
    truncated_text: 0.06,
    contrast_regression: 0.07,
  };
  const diff = diffImages(stored, fresh);
  if (!diff.sameDimensions) {
    p.layout_shift = 0.93;
    return p;
  }
  for (const f of regionFeatures(stored, fresh, diff.regions)) {
    if (f.areaShare > 0.2) p.layout_shift = Math.max(p.layout_shift, 0.86);
    if (f.storedInk > 20 && f.inkRatio < 0.3) p.truncated_text = Math.max(p.truncated_text, 0.79);
    else if (f.storedInk > 0 && f.rangeRatio < 0.6) p.contrast_regression = Math.max(p.contrast_regression, 0.84);
    else if (f.storedInk > 0) p.changed_label = Math.max(p.changed_label, 0.77);
  }
  return p;
}

function pickRegion(check: VisualCheckKey, fresh: RgbaImage, regions: readonly { top: number; left: number; bottom: number; right: number }[]) {
  if (regions.length === 0) return { top: 0, left: 0, bottom: 1, right: 1 };
  if (check === "layout_shift") {
    return {
      top: Math.min(...regions.map((r) => r.top)),
      left: Math.min(...regions.map((r) => r.left)),
      bottom: Math.max(...regions.map((r) => r.bottom)),
      right: Math.max(...regions.map((r) => r.right)),
    };
  }
  const scored = regions.map((r) => {
    const px = {
      x: Math.round(r.left * fresh.width),
      y: Math.round(r.top * fresh.height),
      width: Math.max(1, Math.round((r.right - r.left) * fresh.width)),
      height: Math.max(1, Math.round((r.bottom - r.top) * fresh.height)),
    };
    const stats = regionStats(fresh, px);
    const value = check === "contrast_regression" ? -stats.lumRange : check === "truncated_text" ? -stats.inkPixels : stats.inkPixels;
    return { r, value };
  });
  scored.sort((a, b) => b.value - a.value);
  return scored[0]!.r;
}

function visualHandler(request: SystemOneRequest<Questions>): SystemOneResult<Questions> {
  const answers: Record<string, AnyAnswer> = {};
  const boxQuestions = Object.entries(request.questions).filter(([, q]) => q.type === "box");
  if (boxQuestions.length > 0) {
    const [freshBytes] = assetBytes(request.state);
    if (freshBytes === undefined) throw new Error("visual stub box request needs a fresh image in state");
    const fresh = decodePng(freshBytes);
    for (const [key, question] of boxQuestions) {
      const instructions = asRecord(question.instructions) ?? {};
      const regions = (instructions.changed_regions ?? []) as { top: number; left: number; bottom: number; right: number }[];
      answers[key] = { type: "box", box: pickRegion(key as VisualCheckKey, fresh, regions), confidence: null };
    }
    return stubResult(answers);
  }
  const images = assetBytes(request.state);
  if (images.length < 2) throw new Error("visual stub expects the stored and fresh images in state, in that order");
  const probabilities = stubVisualProbabilities(decodePng(images[0]!), decodePng(images[1]!));
  for (const [key, question] of Object.entries(request.questions)) {
    if (question.type === "noul") {
      answers[key] = { type: "noul", noul: probabilities[key as VisualCheckKey] ?? 0.05 };
    }
  }
  return stubResult(answers);
}

function hasImages(request: SystemOneRequest<Questions>): boolean {
  return assetBytes(request.state).length > 0;
}

export function createDocsDriftStubRunner(): JevRunner {
  return createStubJevRunner((request) => (hasImages(request) ? visualHandler(request) : textHandler(request)));
}
