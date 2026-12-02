import { join } from "node:path";
import { deflateSync } from "node:zlib";
import type { JevRunner, JevRunnerOptions, Questions, SystemOneRequest, SystemOneResult } from "@goodhunch/core";
import { createStubJevRunner } from "@goodhunch/core";

export const CASES = join(import.meta.dir, "..", "fixtures", "cases");

export interface RecordedCall {
  readonly request: SystemOneRequest<Questions>;
  readonly options: JevRunnerOptions | undefined;
}

/** Wraps a handler in a stub runner and records every request it sees. */
export function recordingRunner(
  handler: (request: SystemOneRequest<Questions>, options?: JevRunnerOptions) => SystemOneResult<Questions>,
): { runner: JevRunner; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const runner = createStubJevRunner((request, options) => {
    calls.push({ request, options });
    return handler(request, options);
  });
  return { runner, calls };
}

/** A one-hunk `git diff` for `path` that removes `removed` and adds `added`. */
export function fileDiff(path: string, removed: string[], added: string[]): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -1,${removed.length} +1,${added.length} @@`, ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`), ""].join("\n");
}

export function noulAnswers(values: Record<string, number>, model = "test-model"): SystemOneResult<Questions> {
  const answers: Record<string, unknown> = {};
  for (const [key, p] of Object.entries(values)) answers[key] = { type: "noul", noul: p };
  return {
    model,
    answers: answers as SystemOneResult<Questions>["answers"],
    usage: { input_tokens: 1000, output_tokens: 0 },
  };
}

function crcTable() {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
}
const CRC = crcTable();
function chunk(type: string, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, body.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(body, 8);
  let c = 0xffffffff;
  for (const b of out.subarray(4, 8 + body.length)) c = CRC[(c ^ b) & 0xff]! ^ (c >>> 8);
  view.setUint32(8 + body.length, (c ^ 0xffffffff) >>> 0);
  return out;
}
/** Builds a PNG from raw filtered scanlines, for formats encodePng doesn't write. */
export function rawPng(
  width: number,
  height: number,
  bitDepth: number,
  colorType: number,
  raw: Uint8Array,
  interlace = 0,
  extra: readonly [string, Uint8Array][] = [],
): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[12] = interlace;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), ...extra.map(([t, b]) => chunk(t, b)), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array())];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
