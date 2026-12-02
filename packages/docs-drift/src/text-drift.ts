import {
  decideBand,
  decideOnFailure,
  noul,
  runChunkAblation,
  type BandDecision,
  type JevCallMetadata,
  type JevRunner,
  type Questions,
} from "@goodhunch/core";
import type { ContentValue, NoulQuestion } from "@typesafe-ai/sdk";
import type { CandidateReason } from "./deterministic.ts";
import { splitSections } from "./markdown.ts";
import type { MatchedFactCheck, SurfaceChange, SurfaceChangeKind } from "./surface.ts";

export const TEXT_MODEL = "jev-1.14.0";

export const SURFACE_CHANGE_LABELS: Record<SurfaceChangeKind, string> = {
  flag_renamed: "Renamed CLI flag",
  flag_removed: "Removed CLI flag",
  flag_added: "Added CLI flag",
  env_renamed: "Renamed env var",
  env_removed: "Removed env var",
  env_added: "Added env var",
  default_changed: "Changed default value",
  version_changed: "Changed runtime version",
  script_or_command_changed: "Changed script or command",
  config_key_changed: "Changed config key",
  export_changed: "Changed public export",
  ui_or_usage_string_changed: "Changed UI or usage string",
  command_behavior_changed: "Changed command behavior",
};

export interface TextDriftInput {
  readonly docPath: string;
  readonly docContent: string;
  readonly factChecks: readonly MatchedFactCheck[];
  readonly signals?: readonly CandidateReason[];
}

export interface Thresholds {
  readonly low: number;
  readonly high: number;
}

export interface TextDriftOptions {
  readonly runner: JevRunner;
  readonly thresholds: Thresholds;
  readonly model?: string;
  readonly xray?: boolean;
  readonly timeoutMs?: number;
  readonly concurrency?: number;
  readonly log?: (message: string) => void;
}

export interface SectionAttribution {
  readonly section: string;
  readonly ablatedProbability: number | null;
  readonly delta: number | null;
  readonly error?: string;
}

export type XrayReport =
  | {
      readonly ok: true;
      readonly check: SurfaceChangeKind;
      readonly baselineProbability: number;
      readonly totalCostUsd: number;
      readonly calls: number;
      readonly sections: readonly SectionAttribution[];
    }
  | { readonly ok: false; readonly check: SurfaceChangeKind; readonly error: string };

export interface FactCheckResult {
  readonly id: string;
  readonly kind: SurfaceChangeKind;
  readonly section: string;
  readonly heading: string;
  readonly matchedLines: readonly number[];
  readonly subject: string;
  readonly probability: number;
  readonly decision: BandDecision;
  readonly questions: Readonly<Record<string, number>>;
}

export interface TextDriftResult {
  readonly doc: string;
  readonly status: "scored" | "failed" | "skipped";
  readonly decision: BandDecision;
  /** Max combined routing score across the matched fact checks, or null when Jev failed. */
  readonly probability: number | null;
  readonly factChecks: readonly FactCheckResult[] | null;
  readonly topFactCheck: FactCheckResult | null;
  readonly topCheck: SurfaceChangeKind | null;
  readonly meta: JevCallMetadata | null;
  readonly latencyMs: number;
  readonly error: string | null;
  readonly truncated: { readonly diff: boolean; readonly doc: boolean };
  readonly projectedInputTokens: number;
  readonly xray?: XrayReport;
}

function toObject(value: Record<string, unknown>): { [key: string]: ContentValue } {
  return JSON.parse(JSON.stringify(value)) as { [key: string]: ContentValue };
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function describeFactSubject(fact: SurfaceChange): string {
  switch (fact.kind) {
    case "flag_renamed":
      return `${fact.old_flag} -> ${fact.new_flag}`;
    case "flag_removed":
      return fact.old_flag;
    case "flag_added":
      return fact.new_flag;
    case "env_renamed":
      return `${fact.old_env} -> ${fact.new_env}`;
    case "env_removed":
      return fact.old_env;
    case "env_added":
      return fact.new_env;
    case "default_changed":
      return `${fact.name} (${fact.old_value} -> ${fact.new_value})`;
    case "version_changed":
      return `${fact.runtime} (${fact.old_version} -> ${fact.new_version})`;
    case "script_or_command_changed":
      return fact.change_type === "renamed"
        ? `${fact.old_name} -> ${fact.new_name}`
        : (fact.old_name ?? fact.new_name ?? fact.file);
    case "config_key_changed":
      return fact.change_type === "renamed"
        ? `${fact.old_key} -> ${fact.new_key}`
        : (fact.old_key ?? fact.new_key ?? fact.file);
    case "export_changed":
      return fact.change_type === "renamed"
        ? `${fact.old_name} -> ${fact.new_name}`
        : (fact.old_name ?? fact.new_name ?? fact.file);
    case "ui_or_usage_string_changed":
      return fact.new_text !== null ? `${fact.old_text} -> ${fact.new_text}` : fact.old_text;
    case "command_behavior_changed":
      return fact.subject;
  }
}

interface QuestionPlanEntry {
  readonly check: MatchedFactCheck;
  readonly questionKeys: readonly string[];
  readonly combine: "single" | "min";
}

function buildFactQuestions(id: string, fact: SurfaceChange): { questions: Record<string, NoulQuestion>; combine: "single" | "min" } {
  const sec = `\`items.${id}.doc_section\``;
  const ch = `items.${id}.change`;

  switch (fact.kind) {
    case "flag_renamed":
    case "flag_removed":
      return {
        combine: "single",
        questions: {
          [`${id}__old_flag_as_current`]: noul(
            `Does ${sec} present \`${ch}.old_flag\` as a currently supported CLI flag or option?`,
            {
              true: `${sec} tells readers to pass \`${ch}.old_flag\` in current usage, examples, or an options list.`,
              false: `${sec} only mentions \`${ch}.old_flag\` as deprecated, removed, or historical, or refers to a different tool.`,
            },
          ),
        },
      };

    case "flag_added": {
      const target = fact.command !== null ? `\`${ch}.command\`` : `the CLI in \`${ch}.file\``;
      return {
        combine: "min",
        questions: {
          [`${id}__same_surface`]: noul(
            `Is ${sec} documenting the same CLI command or tool as ${target}?`,
            {
              true: `${sec} documents the same CLI tool or subcommand implemented by \`${ch}.file\`.`,
              false: `${sec} documents a different tool, subcommand, or package.`,
            },
          ),
          [`${id}__lists_options_without_new_flag`]: noul(
            `Does ${sec} document the flags, options, or option usage of ${target} where \`${ch}.new_flag\` belongs without including \`${ch}.new_flag\`?`,
            {
              true: `${sec} is a general command usage section, options reference, or flag table for ${target} (or documents the specific feature controlled by \`${ch}.new_flag\`) where \`${ch}.new_flag\` belongs alongside the shown option(s), and \`${ch}.new_flag\` is missing.`,
              false: `${sec} already mentions \`${ch}.new_flag\`, is scoped to a single specific client or unrelated sub-feature where \`${ch}.new_flag\` does not belong, or only shows a brief quickstart snippet that points elsewhere for options.`,
            },
          ),
        },
      };
    }

    case "env_renamed":
    case "env_removed":
      return {
        combine: "single",
        questions: {
          [`${id}__old_env_as_current`]: noul(
            `Does ${sec} tell readers to set or use \`${ch}.old_env\` as a current environment variable?`,
            {
              true: `${sec} documents \`${ch}.old_env\` as a currently active environment variable to configure.`,
              false: `${sec} only mentions \`${ch}.old_env\` as deprecated, removed, or historical, or does not instruct setting it.`,
            },
          ),
        },
      };

    case "env_added":
      return {
        combine: "min",
        questions: {
          [`${id}__same_surface`]: noul(
            `Is ${sec} documenting configuration for the component in \`${ch}.file\`?`,
            {
              true: `${sec} documents environment variables for the same component as \`${ch}.file\`.`,
              false: `${sec} documents a different component or tool.`,
            },
          ),
          [`${id}__lists_envs_without_new_env`]: noul(
            `Does ${sec} list configuration environment variables where \`${ch}.new_env\` belongs without including \`${ch}.new_env\`?`,
            {
              true: `${sec} contains a general environment variable reference or a section for the feature controlled by \`${ch}.new_env\`, and \`${ch}.new_env\` is absent.`,
              false: `${sec} already mentions \`${ch}.new_env\`, only documents environment variables for a different unrelated feature, or only mentions an environment variable in passing.`,
            },
          ),
        },
      };

    case "default_changed":
      return {
        combine: "single",
        questions: {
          [`${id}__states_old_default`]: noul(
            `Does ${sec} state that the default value of \`${ch}.name\` is \`${ch}.old_value\` (now changed to \`${ch}.new_value\`)?`,
            {
              true: `${sec} states or shows that \`${ch}.name\` defaults to \`${ch}.old_value\` rather than \`${ch}.new_value\`.`,
              false: `${sec} already states \`${ch}.new_value\`, uses \`${ch}.old_value\` only as an arbitrary example or for a different setting, or does not state a default for \`${ch}.name\`.`,
            },
          ),
        },
      };

    case "version_changed":
      return {
        combine: "single",
        questions: {
          [`${id}__states_old_version`]: noul(
            `Does ${sec} state a requirement or version for \`${ch}.runtime\` that conflicts with \`${ch}.new_version\` (which replaced \`${ch}.old_version\`)?`,
            {
              true: `${sec} instructs readers to install or require \`${ch}.old_version\` or an older version incompatible with \`${ch}.new_version\`.`,
              false: `${sec} already matches \`${ch}.new_version\`, only mentions the old version in a changelog or history note, or refers to a different tool.`,
            },
          ),
        },
      };

    case "script_or_command_changed":
      if (fact.change_type === "removed" || fact.change_type === "renamed") {
        return {
          combine: "single",
          questions: {
            [`${id}__uses_old_command`]: noul(
              `Does ${sec} instruct readers to run the script or command \`${ch}.old_name\` as a current command?`,
              {
                true: `${sec} tells readers to run \`${ch}.old_name\` (which was removed or replaced by \`${ch}.new_name\`).`,
                false: `${sec} already uses \`${ch}.new_name\`, only mentions \`${ch}.old_name\` as removed or historical, or refers to a different tool.`,
              },
            ),
          },
        };
      }
      if (fact.change_type === "modified") {
        return {
          combine: "single",
          questions: {
            [`${id}__contradicts_command_behavior`]: noul(
              `Does ${sec} describe \`${ch}.old_name\` as behaving like \`${ch}.old_command\` in a way that contradicts \`${ch}.new_command\`?`,
              {
                true: `${sec} explicitly states behavior from \`${ch}.old_command\` (such as watch mode, arguments, or output) that \`${ch}.new_command\` no longer performs.`,
                false: `${sec} matches \`${ch}.new_command\` or only names the command without describing the changed behavior.`,
              },
            ),
          },
        };
      }
      return {
        combine: "min",
        questions: {
          [`${id}__same_surface`]: noul(
            `Is ${sec} documenting scripts or commands from \`${ch}.file\`?`,
            {
              true: `${sec} documents commands or scripts defined in \`${ch}.file\`.`,
              false: `${sec} documents a different package or tool.`,
            },
          ),
          [`${id}__lists_commands_without_new`]: noul(
            `Does ${sec} list the available scripts or commands without including \`${ch}.new_name\`?`,
            {
              true: `${sec} presents a command reference list where \`${ch}.new_name\` belongs, and omits it.`,
              false: `${sec} already mentions \`${ch}.new_name\` or only shows selected workflow examples.`,
            },
          ),
        },
      };

    case "config_key_changed":
      if (fact.change_type === "removed" || fact.change_type === "renamed") {
        return {
          combine: "single",
          questions: {
            [`${id}__uses_old_config_key`]: noul(
              `Does ${sec} document \`${ch}.old_key\` as a currently valid configuration key?`,
              {
                true: `${sec} shows \`${ch}.old_key\` as a current config key in prose, a table, or a config example.`,
                false: `${sec} only mentions \`${ch}.old_key\` as deprecated or removed, or uses the word in an unrelated context.`,
              },
            ),
          },
        };
      }
      return {
        combine: "min",
        questions: {
          [`${id}__same_surface`]: noul(
            `Is ${sec} documenting the configuration schema defined in \`${ch}.file\`?`,
            {
              true: `${sec} documents configuration keys for the same component as \`${ch}.file\`.`,
              false: `${sec} documents a different component or schema.`,
            },
          ),
          [`${id}__lists_config_without_new_key`]: noul(
            `Does ${sec} list configuration keys for that schema without including \`${ch}.new_key\`?`,
            {
              true: `${sec} is a config key reference or schema listing where \`${ch}.new_key\` belongs, and \`${ch}.new_key\` is absent.`,
              false: `${sec} already documents \`${ch}.new_key\` or only shows a minimal snippet.`,
            },
          ),
        },
      };

    case "export_changed":
      if (fact.change_type === "removed" || fact.change_type === "renamed") {
        return {
          combine: "single",
          questions: {
            [`${id}__uses_old_export`]: noul(
              `Does ${sec} document \`${ch}.old_name\` as a currently provided export, type, method, or tool of this project (from \`${ch}.file\`)?`,
              {
                true: `${sec} describes or instructs using \`${ch}.old_name\` as a current built-in API or component provided by this project (matching \`${ch}.file\`).`,
                false: `${sec} already uses \`${ch}.new_name\`, mentions \`${ch}.old_name\` only as removed or deprecated, or quotes an external demo or user-defined example's own symbol rather than this project's export.`,
              },
            ),
          },
        };
      }
      if (fact.change_type === "signature_changed") {
        return {
          combine: "single",
          questions: {
            [`${id}__contradicts_signature`]: noul(
              `Does ${sec} show a call or parameter description for \`${ch}.new_name\` that conflicts with \`${ch}.new_signature\` (changed from \`${ch}.old_signature\`)?`,
              {
                true: `A snippet or parameter description in ${sec} uses old arguments, types, or return shape from \`${ch}.old_signature\` that fails or disagrees with \`${ch}.new_signature\`.`,
                false: `Every usage and description of \`${ch}.new_name\` in ${sec} stays valid under \`${ch}.new_signature\`.`,
              },
            ),
          },
        };
      }
      return {
        combine: "min",
        questions: {
          [`${id}__same_surface`]: noul(
            `Is ${sec} documenting the API or tools defined in \`${ch}.file\`?`,
            {
              true: `${sec} documents public APIs or tools from \`${ch}.file\`.`,
              false: `${sec} documents a different module or package.`,
            },
          ),
          [`${id}__lists_exports_without_new`]: noul(
            `Does ${sec} enumerate the public APIs or tools from \`${ch}.file\` without including \`${ch}.new_name\`?`,
            {
              true: `${sec} presents a reference list or table of tools or exports where \`${ch}.new_name\` belongs, and omits it.`,
              false: `${sec} already mentions \`${ch}.new_name\` or is not a reference list.`,
            },
          ),
        },
      };

    case "ui_or_usage_string_changed":
      return {
        combine: "single",
        questions: {
          [`${id}__states_old_ui_text`]: noul(
            `Does ${sec} refer to \`${ch}.old_text\` as the current UI label, button text, or CLI message (which changed to \`${ch}.new_text\`)?`,
            {
              true: `${sec} tells readers to click, look for, or expect \`${ch}.old_text\` as current behavior.`,
              false: `${sec} already uses \`${ch}.new_text\`, does not refer to that UI element or message, or only mentions it historically.`,
            },
          ),
        },
      };

    case "command_behavior_changed": {
      const isFlagBehavior = /(?:^|\s)--[a-z][a-z0-9-]*/.test(fact.subject);
      return {
        combine: "min",
        questions: {
          [`${id}__same_surface`]: noul(
            `Is ${sec} documenting \`${ch}.subject\` implemented in \`${ch}.file\`?`,
            {
              true: `${sec} directly documents \`${ch}.subject\` from \`${ch}.file\`.`,
              false: `${sec} documents a different command, package, or tool.`,
            },
          ),
          [`${id}__contradicts_behavior`]: isFlagBehavior
            ? noul(
                `Does ${sec} document \`${ch}.subject\` with an outdated rule or without a newly enforced input constraint or special value shown in \`${ch}.after_lines\` (replacing \`${ch}.before_lines\`)?`,
                {
                  true: `${sec} describes \`${ch}.subject\` (such as in a flag table or option reference) in a way that contradicts \`${ch}.after_lines\` or omits a concrete newly enforced validation rule, range limit, or special accepted value introduced in \`${ch}.after_lines\`.`,
                  false: `${sec} already reflects the validation rule and accepted values in \`${ch}.after_lines\`, only shows a passing usage example without describing accepted values, or the change is an internal detail.`,
                },
              )
            : noul(
                `Does ${sec} state a concrete rule, requirement, or behavior for \`${ch}.subject\` that is directly contradicted by \`${ch}.after_lines\` (replacing \`${ch}.before_lines\`)?`,
                {
                  true: `${sec} explicitly states a behavior, requirement, or constraint that is now false after replacing \`${ch}.before_lines\` with \`${ch}.after_lines\`.`,
                  false: `${sec} already reflects \`${ch}.after_lines\`, makes no claim contradicted by the code change, or the change is an internal detail not described in ${sec}.`,
                },
              ),
        },
      };
    }
  }
}

export function buildTextDriftRequest(input: TextDriftInput, model = TEXT_MODEL) {
  const items: Record<string, Record<string, unknown>> = {};
  const questions: Record<string, NoulQuestion> = {};
  const plan: QuestionPlanEntry[] = [];
  let docTruncated = false;

  for (const check of input.factChecks) {
    if (check.sectionTruncated) docTruncated = true;
    items[check.id] = {
      section_id: check.section.id,
      section_heading: check.section.headingPath.length > 0 ? check.section.headingPath.join(" > ") : check.section.heading,
      doc_section: check.sectionText,
      change: check.fact,
    };
    const built = buildFactQuestions(check.id, check.fact);
    for (const [key, q] of Object.entries(built.questions)) questions[key] = q;
    plan.push({
      check,
      questionKeys: Object.keys(built.questions),
      combine: built.combine,
    });
  }

  const state = toObject({
    doc_path: input.docPath,
    items,
  });

  return {
    request: { state, questions: questions as Questions, model },
    plan,
    truncated: { diff: false, doc: docTruncated },
  };
}

async function pool<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

function validProbability(p: unknown): p is number {
  return typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1;
}

async function runXray(
  input: TextDriftInput,
  topFact: MatchedFactCheck,
  options: TextDriftOptions,
): Promise<XrayReport> {
  const built = buildFactQuestions(topFact.id, topFact.fact);
  const primaryKey = Object.keys(built.questions).at(-1)!;
  const question = built.questions[primaryKey]!;
  const sectionHeading =
    topFact.section.headingPath.length > 0 ? topFact.section.headingPath.join(" > ") : topFact.section.heading;
  const ablationRunner: JevRunner = {
    evaluate(request, runnerOptions) {
      const docSection = typeof request.state === "string" ? request.state : JSON.stringify(request.state);
      return options.runner.evaluate(
        {
          ...request,
          state: toObject({
            doc_path: input.docPath,
            items: {
              [topFact.id]: {
                section_id: topFact.section.id,
                section_heading: sectionHeading,
                doc_section: docSection,
                change: topFact.fact,
              },
            },
          }),
        },
        runnerOptions,
      );
    },
  };
  const chunks = splitSections(input.docPath, input.docContent);
  try {
    const result = await runChunkAblation({
      runner: ablationRunner,
      chunks,
      question,
      model: options.model ?? TEXT_MODEL,
      ...(options.timeoutMs !== undefined ? { runnerOptions: { timeoutMs: options.timeoutMs } } : {}),
    });
    for (const a of result.attributions) {
      if (a.error !== undefined) options.log?.(`xray ${input.docPath}: ablation of ${a.chunkId} failed open (${a.error})`);
    }
    return {
      ok: true,
      check: topFact.fact.kind,
      baselineProbability: result.baselineProbability,
      totalCostUsd: result.totalCostUsd,
      calls: chunks.length + 1,
      sections: result.attributions.map((a) => ({
        section: a.chunkId,
        ablatedProbability: a.ablatedProbability,
        delta: a.delta,
        ...(a.error !== undefined ? { error: a.error } : {}),
      })),
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    options.log?.(`xray ${input.docPath}: ablation failed open (${error})`);
    return { ok: false, check: topFact.fact.kind, error };
  }
}

/** Scores one candidate doc via atomic fact-section Noul questions. Advisory: failures fail open. */
export async function evaluateTextDrift(input: TextDriftInput, options: TextDriftOptions): Promise<TextDriftResult> {
  if (input.factChecks.length === 0) {
    return {
      doc: input.docPath,
      status: "skipped",
      decision: decideBand(0, { ...options.thresholds }),
      probability: 0,
      factChecks: [],
      topFactCheck: null,
      topCheck: null,
      meta: null,
      latencyMs: 0,
      error: null,
      truncated: { diff: false, doc: false },
      projectedInputTokens: 0,
    };
  }

  const { request, plan, truncated } = buildTextDriftRequest(input, options.model ?? TEXT_MODEL);
  const projectedInputTokens = estimateTokens(JSON.stringify(request));
  const outcome = await options.runner.evaluate(
    request,
    options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : undefined,
  );

  const failed = (error: string, latencyMs: number): TextDriftResult => {
    options.log?.(`text ${input.docPath}: Jev check failed open (${error})`);
    return {
      doc: input.docPath,
      status: "failed",
      decision: decideOnFailure(error, "fail-open"),
      probability: null,
      factChecks: null,
      topFactCheck: null,
      topCheck: null,
      meta: null,
      latencyMs,
      error,
      truncated,
      projectedInputTokens,
    };
  };

  if (!outcome.ok) {
    return failed(outcome.status !== undefined ? `HTTP ${outcome.status}: ${outcome.error}` : outcome.error, outcome.latencyMs);
  }

  const answers = outcome.result.answers as Record<string, { type?: string; noul?: unknown } | undefined>;
  const factResults: FactCheckResult[] = [];

  for (const entry of plan) {
    const questionProbs: Record<string, number> = {};
    const values: number[] = [];
    for (const key of entry.questionKeys) {
      const p = answers[key]?.noul;
      if (!validProbability(p)) {
        return failed(`invalid probability for ${key}: ${String(p)}`, outcome.meta.latencyMs);
      }
      questionProbs[key] = p;
      values.push(p);
    }
    const probability = entry.combine === "min" ? Math.min(...values) : values[0]!;
    factResults.push({
      id: entry.check.id,
      kind: entry.check.fact.kind,
      section: entry.check.section.id,
      heading: entry.check.section.heading,
      matchedLines: entry.check.matchedLines,
      subject: describeFactSubject(entry.check.fact),
      probability,
      decision: decideBand(probability, { ...options.thresholds }),
      questions: questionProbs,
    });
  }

  let topIndex = 0;
  for (let i = 1; i < factResults.length; i++) {
    if (factResults[i]!.probability > factResults[topIndex]!.probability) topIndex = i;
  }
  const topFactCheck = factResults[topIndex]!;
  const probability = topFactCheck.probability;
  const decision = decideBand(probability, { ...options.thresholds });

  const result: TextDriftResult = {
    doc: input.docPath,
    status: "scored",
    decision,
    probability,
    factChecks: factResults,
    topFactCheck,
    topCheck: topFactCheck.kind,
    meta: outcome.meta,
    latencyMs: outcome.meta.latencyMs,
    error: null,
    truncated,
    projectedInputTokens,
  };
  if (options.xray === true && decision.band !== "clear") {
    return { ...result, xray: await runXray(input, plan[topIndex]!.check, options) };
  }
  return result;
}

export async function evaluateTextDriftBatch(
  inputs: readonly TextDriftInput[],
  options: TextDriftOptions,
): Promise<TextDriftResult[]> {
  return pool(inputs, options.concurrency ?? 8, (input) => evaluateTextDrift(input, options));
}
