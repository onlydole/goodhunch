import {
  box,
  decideBand,
  decideOnFailure,
  image,
  noul,
  withAssets,
  type BandDecision,
  type BoxCoordinates,
  type JevCallMetadata,
  type JevRunner,
} from "@goodhunch/core";
import { diffImages, sha256Hex, type PixelDiff, type PixelDiffOptions } from "./image-diff.ts";
import { decodePng, isPng, readPngHeader, UnsupportedPngError, validatePng } from "./png.ts";
import type { Thresholds } from "./text-drift.ts";

export const VISUAL_MODEL = "jev-preview";

export const VISUAL_CHECK_KEYS = ["layout_shift", "changed_label", "truncated_text", "contrast_regression"] as const;
export type VisualCheckKey = (typeof VISUAL_CHECK_KEYS)[number];

export const VISUAL_CHECK_LABELS: Record<VisualCheckKey, string> = {
  layout_shift: "Layout shift",
  changed_label: "Changed label or control",
  truncated_text: "Truncated text",
  contrast_regression: "Contrast regression",
};

const NEEDS_REGIONS: ReadonlySet<VisualCheckKey> = new Set(["layout_shift", "changed_label"]);
const BOX_PROMPTS: Record<VisualCheckKey, string> = {
  layout_shift: "The panel, section, banner, or group of controls inside the changed regions.",
  changed_label: "The button, menu item, control, or label text inside the changed regions.",
  truncated_text: "The text that is cut off, clipped, or ellipsized.",
  contrast_regression: "The text or control with the weakest contrast against its background.",
};

export interface ImageSize {
  readonly format: "png" | "jpeg";
  readonly width: number;
  readonly height: number;
}

export function readImageSize(bytes: Uint8Array): ImageSize | null {
  if (isPng(bytes)) {
    try {
      const header = readPngHeader(bytes);
      if (header.width === 0 || header.height === 0) return null;
      return { format: "png", width: header.width, height: header.height };
    } catch {
      return null;
    }
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let offset = 2;
  while (offset + 9 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = bytes[offset + 1]!;
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      return {
        format: "jpeg",
        height: (bytes[offset + 5]! << 8) | bytes[offset + 6]!,
        width: (bytes[offset + 7]! << 8) | bytes[offset + 8]!,
      };
    }
    offset += 2 + length;
  }
  return null;
}

export interface VisualDriftInput {
  readonly doc: string;
  readonly line: number;
  readonly imagePath: string;
  readonly stored: Uint8Array;
  readonly fresh: Uint8Array;
}

export interface VisualDriftOptions {
  readonly runner: JevRunner;
  readonly thresholds: Thresholds;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  readonly pixel?: PixelDiffOptions;
  /** Changed-pixel share at or below which a same-size capture counts as unchanged. */
  readonly noiseRatio?: number;
  readonly skipBoxes?: boolean;
  readonly log?: (message: string) => void;
}

export interface VisualDeterministic {
  /** Set when either file is not a readable PNG or JPEG. Such pairs never reach Jev. */
  readonly invalid: string | null;
  readonly storedSha256: string;
  readonly freshSha256: string;
  readonly identical: boolean;
  readonly stored: ImageSize | null;
  readonly fresh: ImageSize | null;
  readonly pixelDiff: PixelDiff | null;
  readonly pixelDiffSkipped: string | null;
}

export interface VisualCheckResult {
  readonly key: VisualCheckKey;
  readonly probability: number;
  readonly decision: BandDecision;
  readonly box: BoxCoordinates | null;
  readonly boxConfidence: number | null;
  readonly boxError: string | null;
}

export interface VisualDriftResult {
  readonly doc: string;
  readonly line: number;
  readonly imagePath: string;
  readonly status: "unchanged" | "scored" | "failed" | "invalid-image";
  readonly decision: BandDecision;
  readonly probability: number | null;
  readonly deterministic: VisualDeterministic;
  readonly checks: readonly VisualCheckResult[] | null;
  readonly meta: { readonly checks: JevCallMetadata | null; readonly boxes: JevCallMetadata | null };
  readonly latencyMs: number;
  readonly error: string | null;
}

function validProbability(p: unknown): p is number {
  return typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1;
}

function validBox(b: BoxCoordinates | undefined): b is BoxCoordinates {
  return (
    b !== undefined &&
    [b.top, b.bottom, b.left, b.right].every((v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1)
  );
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function normalizeHintCoord(value: number): number | null {
  const rounded = round3(value);
  if (!Number.isFinite(rounded)) return null;
  return rounded === 0 ? 0 : rounded;
}

function decodeOrClassify(bytes: Uint8Array, label: string) {
  try {
    return decodePng(bytes);
  } catch (err) {
    if (err instanceof UnsupportedPngError) throw err;
    throw new Error(`${label} is not a readable PNG (${err instanceof Error ? err.message : String(err)})`);
  }
}

export function analyzeScreenshotPair(input: VisualDriftInput, options: Pick<VisualDriftOptions, "pixel"> = {}): VisualDeterministic {
  const storedSha256 = sha256Hex(input.stored);
  const freshSha256 = sha256Hex(input.fresh);
  const stored = readImageSize(input.stored);
  const fresh = readImageSize(input.fresh);
  let pixelDiff: PixelDiff | null = null;
  let pixelDiffSkipped: string | null = null;
  let invalid: string | null =
    stored === null
      ? `${input.imagePath} is not a readable PNG or JPEG`
      : fresh === null
        ? `fresh capture of ${input.imagePath} is not a readable PNG or JPEG`
        : null;
  if (invalid === null) {
    for (const [bytes, size, label] of [
      [input.stored, stored, input.imagePath],
      [input.fresh, fresh, `fresh capture of ${input.imagePath}`],
    ] as const) {
      if (size?.format !== "png") continue;
      try {
        validatePng(bytes);
      } catch (err) {
        invalid = `${label} is not a readable PNG (${err instanceof Error ? err.message : String(err)})`;
        break;
      }
    }
  }
  if (invalid !== null) {
    pixelDiffSkipped = invalid;
  } else if (stored?.format !== "png" || fresh?.format !== "png") {
    pixelDiffSkipped = "pixel diff needs two PNGs";
  } else {
    try {
      const storedImg = decodeOrClassify(input.stored, input.imagePath);
      const freshImg = decodeOrClassify(input.fresh, `fresh capture of ${input.imagePath}`);
      pixelDiff = diffImages(storedImg, freshImg, options.pixel);
    } catch (err) {
      if (err instanceof UnsupportedPngError) pixelDiffSkipped = err.message;
      else invalid = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    invalid,
    storedSha256,
    freshSha256,
    identical: storedSha256 === freshSha256,
    stored,
    fresh,
    pixelDiff,
    pixelDiffSkipped,
  };
}

export function buildVisualCheckRequest(input: VisualDriftInput, model = VISUAL_MODEL) {
  const stored = image(input.stored);
  const fresh = image(input.fresh);
  return {
    model,
    state: withAssets`Documentation page ${input.doc} embeds the screenshot ${stored}, stored at ${input.imagePath}. After this pull request, a fresh capture of the same screen is ${fresh}.`,
    questions: {
      layout_shift: noul(
        withAssets`Compared with ${stored}, has the layout in ${fresh} shifted, with panels, sections, or controls moved, resized, added, or removed?`,
      ),
      changed_label: noul(
        withAssets`Does ${fresh} show a button, menu item, control, or label whose text differs from the same element in ${stored}?`,
      ),
      truncated_text: noul(
        withAssets`Does ${fresh} show text that is cut off, clipped, or ellipsized where ${stored} shows it in full?`,
      ),
      contrast_regression: noul(
        withAssets`Does ${fresh} show text or controls with noticeably lower contrast against their background than in ${stored}?`,
      ),
    },
  };
}

export function buildBoxRequest(
  fresh: Uint8Array,
  keys: readonly VisualCheckKey[],
  pixelDiff: PixelDiff | null,
  model = VISUAL_MODEL,
) {
  const hint = (pixelDiff?.regions ?? []).map((r) => ({
    top: normalizeHintCoord(r.box.top),
    left: normalizeHintCoord(r.box.left),
    bottom: normalizeHintCoord(r.box.bottom),
    right: normalizeHintCoord(r.box.right),
  }));
  const questions: Record<string, ReturnType<typeof box>> = {};
  for (const key of keys) {
    questions[key] = box({
      check: key,
      find: BOX_PROMPTS[key],
      ...(hint.length > 0
        ? { changed_regions: hint.map((region) => ({ ...region })), changed_regions_note: "Pixel diffing found changes inside these regions, as fractions of width and height." }
        : {}),
    });
  }
  return { model, state: image(fresh), questions };
}

function unchanged(input: VisualDriftInput, deterministic: VisualDeterministic, reason: string): VisualDriftResult {
  return {
    doc: input.doc,
    line: input.line,
    imagePath: input.imagePath,
    status: "unchanged",
    decision: { band: "clear", probability: 0, reason, escalatedDueToFailure: false },
    probability: 0,
    deterministic,
    checks: null,
    meta: { checks: null, boxes: null },
    latencyMs: 0,
    error: null,
  };
}

/** Compares a stored doc screenshot with a fresh capture. Advisory, so Jev errors fail open. */
export async function evaluateVisualDrift(input: VisualDriftInput, options: VisualDriftOptions): Promise<VisualDriftResult> {
  const deterministic = analyzeScreenshotPair(input, options);
  if (deterministic.invalid !== null) {
    const error = deterministic.invalid;
    options.log?.(`visual ${input.imagePath}: ${error}`);
    return {
      ...unchanged(input, deterministic, error),
      status: "invalid-image",
      decision: { band: "uncertain", probability: null, reason: error, escalatedDueToFailure: false },
      probability: null,
      error,
    };
  }
  if (deterministic.identical) {
    return unchanged(input, deterministic, "byte-identical capture, Jev not called");
  }
  const noiseRatio = options.noiseRatio ?? 0.0005;
  const diff = deterministic.pixelDiff;
  if (diff !== null && diff.sameDimensions && diff.changedRatio <= noiseRatio) {
    return unchanged(
      input,
      deterministic,
      `pixel diff ${(diff.changedRatio * 100).toFixed(3)}% <= noise ${(noiseRatio * 100).toFixed(3)}%, Jev not called`,
    );
  }

  const model = options.model ?? VISUAL_MODEL;
  const runnerOptions = { enableImages: true, timeoutMs: options.timeoutMs ?? 30_000 };
  const outcome = await options.runner.evaluate(buildVisualCheckRequest(input, model), runnerOptions);
  if (!outcome.ok) {
    const error = outcome.status !== undefined ? `HTTP ${outcome.status}: ${outcome.error}` : outcome.error;
    options.log?.(`visual ${input.imagePath}: Jev check failed open (${error})`);
    return {
      doc: input.doc,
      line: input.line,
      imagePath: input.imagePath,
      status: "failed",
      decision: decideOnFailure(error, "fail-open"),
      probability: null,
      deterministic,
      checks: null,
      meta: { checks: null, boxes: null },
      latencyMs: outcome.latencyMs,
      error,
    };
  }

  const routing = { ...options.thresholds };
  const scored: { key: VisualCheckKey; probability: number; decision: BandDecision }[] = [];
  for (const key of VISUAL_CHECK_KEYS) {
    const p = outcome.result.answers[key]?.noul;
    if (!validProbability(p)) {
      const error = `invalid probability for ${key}: ${String(p)}`;
      options.log?.(`visual ${input.imagePath}: Jev check failed open (${error})`);
      return {
        doc: input.doc,
        line: input.line,
        imagePath: input.imagePath,
        status: "failed",
        decision: decideOnFailure(error, "fail-open"),
        probability: null,
        deterministic,
        checks: null,
        meta: { checks: outcome.meta, boxes: null },
        latencyMs: outcome.meta.latencyMs,
        error,
      };
    }
    scored.push({ key, probability: p, decision: decideBand(p, routing) });
  }

  const hasRegions = diff !== null && diff.sameDimensions && diff.regions.length > 0;
  const needBoxes =
    options.skipBoxes === true
      ? []
      : scored.filter((s) => s.decision.band !== "clear" && (hasRegions || !NEEDS_REGIONS.has(s.key))).map((s) => s.key);
  const boxes = new Map<VisualCheckKey, { box: BoxCoordinates; confidence: number | null }>();
  let boxMeta: JevCallMetadata | null = null;
  let boxError: string | null = null;
  let boxLatency = 0;
  if (needBoxes.length > 0) {
    const boxOutcome = await options.runner.evaluate(buildBoxRequest(input.fresh, needBoxes, diff, model), runnerOptions);
    boxLatency = boxOutcome.ok ? boxOutcome.meta.latencyMs : boxOutcome.latencyMs;
    if (boxOutcome.ok) {
      boxMeta = boxOutcome.meta;
      for (const key of needBoxes) {
        const answer = boxOutcome.result.answers[key];
        if (answer?.type === "box" && validBox(answer.box)) {
          boxes.set(key, { box: answer.box, confidence: answer.confidence });
        }
      }
    } else {
      boxError = boxOutcome.status !== undefined ? `HTTP ${boxOutcome.status}: ${boxOutcome.error}` : boxOutcome.error;
      options.log?.(`visual ${input.imagePath}: box localization failed open (${boxError})`);
    }
  }

  const checks: VisualCheckResult[] = scored.map((s) => {
    const located = boxes.get(s.key);
    const requested = needBoxes.includes(s.key);
    return {
      ...s,
      box: located?.box ?? null,
      boxConfidence: located?.confidence ?? null,
      boxError: requested && located === undefined ? (boxError ?? "box answer missing or out of range") : null,
    };
  });
  const top = scored.reduce((a, b) => (b.probability > a.probability ? b : a));
  return {
    doc: input.doc,
    line: input.line,
    imagePath: input.imagePath,
    status: "scored",
    decision: top.decision,
    probability: top.probability,
    deterministic,
    checks,
    meta: { checks: outcome.meta, boxes: boxMeta },
    latencyMs: outcome.meta.latencyMs + boxLatency,
    error: null,
  };
}

export async function evaluateVisualDriftBatch(
  inputs: readonly VisualDriftInput[],
  options: VisualDriftOptions,
): Promise<VisualDriftResult[]> {
  const results = new Array<VisualDriftResult>(inputs.length);
  let next = 0;
  const limit = Math.max(1, Math.min(options.concurrency ?? 4, inputs.length));
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (next < inputs.length) {
        const index = next++;
        results[index] = await evaluateVisualDrift(inputs[index]!, options);
      }
    }),
  );
  return results;
}
