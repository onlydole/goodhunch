import { createStubJevRunner, isRecord, type JevRunner, type Questions, type SystemOneRequest, type SystemOneResult } from "@goodhunch/core";
import type { BehaviorKey } from "./gate.ts";

export const STUB_MODEL = "stub-heuristic";

const SIGNALS: Readonly<Record<BehaviorKey, RegExp>> = {
  network_egress:
    /\b(?:https?\.(?:request|get)\s*\(|fetch\s*\(|net\.(?:connect|createConnection)\s*\(|dns\.(?:lookup|resolve\w*)\s*\(|new\s+WebSocket\s*\(|XMLHttpRequest|axios\.(?:post|get|request)\s*\()/,
  credential_access:
    /process\.env(?:\.|\[\s*['"`])[A-Z0-9_]*(?:TOKEN|SECRET|KEY|PASSWORD|NPM|AWS)|\.npmrc|\.aws\/credentials|\.ssh\/|JSON\.stringify\(\s*process\.env\s*\)/,
  install_script: /"(?:preinstall|install|postinstall)"\s*:\s*"|"hasInstallScript"\s*:\s*true|\brequiresBuild\s*:\s*true/,
  obfuscated_code: /\b_0x[0-9a-f]{4,}\b|(?:\\x[0-9a-fA-F]{2}){6,}|[A-Za-z0-9+/]{160,}={0,2}|\batob\s*\(|String\.fromCharCode\s*\(/,
  process_execution: /(?:require\s*\(\s*|from\s+|import\s*\(\s*)['"`](?:node:)?child_process['"`]|\b(?:Bun\.spawn(?:Sync)?|os\.system|subprocess\.(?:run|Popen)|exec\.getExecOutput)\s*\(/,
  destructive_filesystem: /\b(?:rmSync|rmdirSync|unlinkSync|writeFileSync)\s*\([^)]*(?:os\.homedir|\.\.\/|recursive\s*:\s*true|peacenotwar|wiper|corrupt|overwrite)/i,
  untrusted_source: /"resolved"\s*:\s*"http:\/\/|http:\/\/[^\s"']+\.tgz|insecure source/,
  workflow_permissions_broadened: /^\s*(?:-\s*)?[a-z-]+\s*:\s*write\s*$|write-all|secrets\s*:\s*inherit|permissions\s+.*->.*\bwrite\b/,
  workflow_unpinned_ref: /^\s*(?:-\s*)?uses\s*:\s*[^@\s]+@(?![0-9a-f]{40}\b)\S+/,
  workflow_privileged_trigger: /\bpull_request_target\b|\bworkflow_run\b/,
  workflow_untrusted_checkout: /github\.event\.pull_request\.head\.(?:sha|ref)/,
  workflow_command_exfil_or_rce: /\b(?:curl|wget)\s+[^\n]*\|\s*(?:ba|z|da)?sh\b|\$\{\{\s*secrets\./,
};

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value !== null && typeof value === "object") {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
}

function scopedLinesFromState(state: unknown): { readonly pkg: string[]; readonly wf: string[] } {
  if (typeof state === "string") {
    const lines = state
      .split("\n")
      .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
      .map((l) => l.slice(1));
    return { pkg: lines, wf: lines };
  }
  if (isRecord(state) && (isRecord(state.package_change) || isRecord(state.workflow_change))) {
    const pkgLines: string[] = [];
    const wfLines: string[] = [];
    const pkg = state.package_change;
    if (isRecord(pkg)) {
      if (Array.isArray(pkg.added_code)) {
        for (const f of pkg.added_code) {
          if (!isRecord(f) || !Array.isArray(f.hunks)) continue;
          for (const h of f.hunks) {
            if (isRecord(h) && Array.isArray(h.added_lines)) collectStrings(h.added_lines, pkgLines);
          }
        }
      }
      if (Array.isArray(pkg.manifest_changes)) {
        for (const m of pkg.manifest_changes) {
          if (isRecord(m) && Array.isArray(m.added_lines)) collectStrings(m.added_lines, pkgLines);
        }
      }
      if (isRecord(pkg.lockfile_changes)) {
        collectStrings(pkg.lockfile_changes.suspicious_added_lines, pkgLines);
        collectStrings(pkg.lockfile_changes.anomalies, pkgLines);
      }
    }
    const wf = state.workflow_change;
    if (isRecord(wf)) {
      collectStrings(wf.non_pin_added_lines, wfLines);
      collectStrings(wf.permission_changes, wfLines);
      if (isRecord(wf.trigger_changes)) {
        collectStrings(wf.trigger_changes.added_triggers, wfLines);
        collectStrings(wf.trigger_changes.unverified_trigger_lines, wfLines);
      }
      collectStrings(wf.checkout_changes, wfLines);
      collectStrings(wf.command_changes, wfLines);
    }
    return { pkg: pkgLines, wf: wfLines };
  }
  const strings: string[] = [];
  collectStrings(state, strings);
  const lines = strings
    .flatMap((s) => s.split("\n"))
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1));
  return { pkg: lines, wf: lines };
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

export function stubSignalProbabilities(state: unknown): Record<BehaviorKey, number> {
  const { pkg, wf } = scopedLinesFromState(state);
  const totalLines = pkg.length + wf.length;
  const base = 0.02 + Math.min(0.06, totalLines / 5000);
  const result = {} as Record<BehaviorKey, number>;
  for (const key of Object.keys(SIGNALS) as BehaviorKey[]) {
    const scope = key.startsWith("workflow_") ? wf : pkg;
    const hits = scope.filter((l) => SIGNALS[key].test(l)).length;
    result[key] = round(hits > 0 ? Math.min(0.97, 0.84 + 0.025 * Math.min(hits, 5)) : base);
  }
  return result;
}

function estimateTokens(request: SystemOneRequest<Questions>): number {
  return Math.ceil(JSON.stringify({ state: request.state, questions: request.questions }).length / 4);
}

export function createHeuristicStubRunner(): JevRunner {
  return createStubJevRunner((request) => {
    const signals = stubSignalProbabilities(request.state);
    const m = Math.max(...Object.values(signals));
    const answers: Record<string, unknown> = {};
    for (const [name, question] of Object.entries(request.questions)) {
      if (question.type === "noul") {
        answers[name] = { type: "noul", noul: name in signals ? signals[name as BehaviorKey] : m };
      } else {
        throw new Error(`stub runner does not answer ${question.type} questions`);
      }
    }
    return {
      model: STUB_MODEL,
      answers,
      usage: { input_tokens: estimateTokens(request), output_tokens: 0 },
    } as SystemOneResult<Questions>;
  });
}
