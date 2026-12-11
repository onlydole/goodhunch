import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  actionsNeedingBuild,
  gatherFacts,
  isDryRun,
  planRelease,
  renderPlan,
  type PlanInput,
  type ReleaseFacts,
} from "../../../.github/scripts/release-plan.ts";

const ROOT = join(import.meta.dir, "..", "..", "..");
const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);

const facts = (over: Partial<ReleaseFacts> = {}): ReleaseFacts => ({
  release: { draft: false, prerelease: false, immutable: true },
  versionSha: A,
  onDefaultBranch: true,
  majorSha: null,
  majorHasRelease: false,
  stableReleases: ["v1.0.0"],
  ...over,
});
const live = (version = "v1.0.0"): PlanInput => ({ event: "workflow_dispatch", version, dryRunInput: "false" });

describe("release dry run", () => {
  test("is the default for every event and only an explicit dispatch input turns it off", () => {
    expect(isDryRun({ event: "release", version: "v1.0.0", dryRunInput: "" })).toBe(true);
    expect(isDryRun({ event: "release", version: "v1.0.0", dryRunInput: "false" })).toBe(true);
    expect(isDryRun({ event: "workflow_dispatch", version: "v1.0.0", dryRunInput: "true" })).toBe(true);
    expect(isDryRun({ event: "workflow_dispatch", version: "v1.0.0", dryRunInput: "" })).toBe(true);
    expect(isDryRun({ event: "workflow_dispatch", version: "v1.0.0", dryRunInput: "false" })).toBe(false);
  });

  test("a release event plans the tag move but never runs it", () => {
    const plan = planRelease({ event: "release", version: "v1.0.0", dryRunInput: "" }, facts());
    expect(plan).toMatchObject({ dryRun: true, action: "create", major: "v1", sha: A, errors: [] });
  });
});

describe("planRelease", () => {
  test("creates the major tag on the first release of a line", () => {
    expect(planRelease(live(), facts())).toMatchObject({ action: "create", major: "v1", majorFrom: "", errors: [] });
  });

  test("moves the major tag forward to a newer release", () => {
    const plan = planRelease(live("v1.1.0"), facts({ majorSha: B, stableReleases: ["v1.0.0", "v1.1.0"] }));
    expect(plan).toMatchObject({ action: "update", majorFrom: B, sha: A, errors: [] });
  });

  test("leaves the major tag alone when it already points at the release", () => {
    expect(planRelease(live(), facts({ majorSha: A })).action).toBe("none");
  });

  test("never moves the major tag back to an older patch", () => {
    const plan = planRelease(live("v1.0.1"), facts({ majorSha: B, stableReleases: ["v1.0.1", "v1.2.0", "v2.0.0"] }));
    expect(plan.action).toBe("none");
    expect(plan.notes.join(" ")).toContain("v1 stays on the newer release v1.2.0");
  });

  test("ignores releases from other major lines when it picks the newest", () => {
    expect(planRelease(live("v1.3.0"), facts({ majorSha: B, stableReleases: ["v2.0.0", "v1.2.0"] })).action).toBe("update");
  });

  test("never moves the major tag for a prerelease", () => {
    expect(planRelease(live("v1.1.0-rc.1"), facts()).action).toBe("none");
    expect(planRelease(live("v1.1.0"), facts({ release: { draft: false, prerelease: true, immutable: true } })).action).toBe("none");
  });

  test("fails without a published release, a resolvable tag, or a commit on the default branch", () => {
    expect(planRelease(live(), facts({ release: null })).errors.join(" ")).toContain("Publish the release first");
    expect(planRelease(live(), facts({ release: { draft: true, prerelease: false, immutable: false } })).errors.join(" ")).toContain("still a draft");
    expect(planRelease(live(), facts({ versionSha: null })).errors.join(" ")).toContain("doesn't resolve");
    expect(planRelease(live(), facts({ onDefaultBranch: false })).errors.join(" ")).toContain("isn't on the default branch");
  });

  test("refuses a major tag that has its own release, because immutability would lock it", () => {
    const plan = planRelease(live(), facts({ majorSha: C, majorHasRelease: true }));
    expect(plan.action).toBe("none");
    expect(plan.errors.join(" ")).toContain("bare tag with no release");
  });

  test("requires an immutable release to move the tag, and only notes it in a dry run", () => {
    const mutable = facts({ release: { draft: false, prerelease: false, immutable: false } });
    const livePlan = planRelease(live(), mutable);
    expect(livePlan.action).toBe("none");
    expect(livePlan.errors.join(" ")).toContain("isn't immutable");
    const dry = planRelease({ event: "release", version: "v1.0.0", dryRunInput: "" }, mutable);
    expect(dry.errors).toEqual([]);
    expect(dry.notes.join(" ")).toContain("isn't immutable");
  });

  test("rejects anything that isn't a vX.Y.Z tag before it touches the API", () => {
    for (const version of ["1.0.0", "v1", "v1.0", "v01.0.0", "v1.0.0\nmajor=v9", "v1.0.0 ", "main", ""]) {
      const plan = planRelease(live(version), facts());
      expect({ version, action: plan.action, failed: plan.errors.length > 0 }).toEqual({ version, action: "none", failed: true });
    }
  });

  test("the summary shows the manual commands only when a tag would move", () => {
    const moving = renderPlan(planRelease(live(), facts()), "onlydole/goodhunch");
    expect(moving).toContain(`git tag -f v1 ${A}`);
    expect(moving).toContain("git push -f https://github.com/onlydole/goodhunch.git refs/tags/v1");
    expect(renderPlan(planRelease(live(), facts({ majorSha: A })), "onlydole/goodhunch")).not.toContain("git push");
  });
});

describe("gatherFacts", () => {
  test("peels annotated tags, checks the default branch, and lists stable releases", async () => {
    const calls: string[] = [];
    const routes: Record<string, { status: number; body: unknown }> = {
      "/repos/o/r/releases/tags/v1.1.0": { status: 200, body: { draft: false, prerelease: false, immutable: true } },
      "/repos/o/r/git/ref/tags/v1.1.0": { status: 200, body: { object: { type: "tag", sha: C } } },
      [`/repos/o/r/git/tags/${C}`]: { status: 200, body: { object: { type: "commit", sha: A } } },
      "/repos/o/r": { status: 200, body: { default_branch: "main" } },
      [`/repos/o/r/compare/main...${A}`]: { status: 200, body: { status: "behind" } },
      "/repos/o/r/git/ref/tags/v1": { status: 200, body: { object: { type: "commit", sha: B } } },
      "/repos/o/r/releases/tags/v1": { status: 404, body: null },
      "/repos/o/r/releases?per_page=100": {
        status: 200,
        body: [
          { tag_name: "v1.1.0", draft: false, prerelease: false },
          { tag_name: "v1.2.0-rc.1", draft: false, prerelease: true },
          { tag_name: "v1.0.0", draft: false, prerelease: false },
          { tag_name: "v9.0.0", draft: true, prerelease: false },
        ],
      },
    };
    const got = await gatherFacts(async (path) => {
      calls.push(path);
      return routes[path] ?? { status: 404, body: null };
    }, "o/r", "v1.1.0");
    expect(got).toEqual({
      release: { draft: false, prerelease: false, immutable: true },
      versionSha: A,
      onDefaultBranch: true,
      majorSha: B,
      majorHasRelease: false,
      stableReleases: ["v1.1.0", "v1.0.0"],
    });
    expect(calls.every((p) => p.startsWith("/repos/o/r"))).toBe(true);
  });

  test("a commit ahead of the default branch isn't on it", async () => {
    const got = await gatherFacts(async (path) => {
      if (path.endsWith("/git/ref/tags/v1.0.0")) return { status: 200, body: { object: { type: "commit", sha: A } } };
      if (path === "/repos/o/r") return { status: 200, body: { default_branch: "main" } };
      if (path.includes("/compare/")) return { status: 200, body: { status: "ahead" } };
      if (path.startsWith("/repos/o/r/releases?")) return { status: 200, body: [] };
      return { status: 404, body: null };
    }, "o/r", "v1.0.0");
    expect(got.onDefaultBranch).toBe(false);
    expect(got.release).toBeNull();
  });

  test("an API error stops the plan instead of reading as a missing tag", async () => {
    await expect(gatherFacts(async () => ({ status: 500, body: null }), "o/r", "v1.0.0")).rejects.toThrow("returned 500");
  });
});

describe("release build", () => {
  test("every action is composite, so a release builds no dist", () => {
    expect(actionsNeedingBuild(ROOT)).toEqual([]);
  });
});

interface WorkflowJob {
  readonly needs?: string | readonly string[];
  readonly if?: string;
  readonly permissions?: Record<string, string>;
  readonly steps: readonly {
    readonly name?: string;
    readonly uses?: string;
    readonly run?: string;
    readonly with?: Record<string, unknown>;
    readonly env?: Record<string, string>;
  }[];
}
const workflowText = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8");
const workflow = Bun.YAML.parse(workflowText) as {
  on: { release: { types: string[] }; workflow_dispatch: { inputs: Record<string, { default?: unknown; type?: string }> } };
  permissions: Record<string, string>;
  jobs: Record<string, WorkflowJob>;
};

describe(".github/workflows/release.yml", () => {
  test("runs on a published release or a dispatch that defaults to dry run", () => {
    expect(workflow.on.release.types).toEqual(["published"]);
    expect(workflow.on.workflow_dispatch.inputs.dry_run).toMatchObject({ type: "boolean", default: true });
    expect(workflow.on.workflow_dispatch.inputs.version).toMatchObject({ type: "string" });
  });

  test("grants nothing by default and contents write only to the tag job", () => {
    expect(workflow.permissions).toEqual({});
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const expected = name === "tag" ? { contents: "write" } : { contents: "read" };
      expect({ name, permissions: job.permissions }).toEqual({ name, permissions: expected });
    }
  });

  test("tags only after CI passes, outside dry run, and when the plan moves the tag", () => {
    const tag = workflow.jobs.tag!;
    expect([...(tag.needs as string[])].sort()).toEqual(["ci", "plan"]);
    expect(tag.if).toBe("needs.plan.outputs.dry_run == 'false' && needs.plan.outputs.action != 'none'");
    expect(tag.steps.every((s) => s.uses === undefined)).toBe(true);
  });

  test("runs the full CI on the release commit", () => {
    const ci = workflow.jobs.ci!;
    const runs = ci.steps.map((s) => s.run ?? "").join("\n");
    for (const command of [
      "bun install --frozen-lockfile --ignore-scripts",
      "bun run typecheck",
      "bun test",
      "bun demo/site-data.ts --check",
      "bun packages/docs-drift/src/cli.ts replay --stub",
      "bun packages/sec-triage/src/cli.ts replay --stub --format summary",
      "bun packages/supply-chain/src/cli.ts replay --stub --markdown",
      "bun .github/scripts/release-plan.ts actions",
      "actionlint -ignore",
      "zizmor action.yml actions .github/workflows",
    ]) {
      expect(runs).toContain(command);
    }
    expect(ci.steps[0]?.with).toMatchObject({
      ref: "${{ needs.plan.outputs.sha }}",
      "fetch-depth": 0,
      "persist-credentials": false,
    });
  });

  test("pins every action by full SHA and passes expressions to scripts only through env", () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps) {
        if (step.uses !== undefined) expect(step.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
        if (step.run !== undefined) expect(step.run).not.toContain("${{");
      }
    }
  });
});

/** Runs the tag job's script against a fake gh that serves refs from a directory and logs writes. */
function runTagJob(opts: { refs: Record<string, string>; env: Record<string, string>; writeStatus?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "goodhunch-release-"));
  try {
    const bin = join(dir, "bin");
    const refs = join(dir, "refs");
    mkdirSync(bin);
    mkdirSync(refs);
    for (const [tag, line] of Object.entries(opts.refs)) writeFileSync(join(refs, tag), `${line}\n`);
    const gh = [
      "#!/usr/bin/env bash",
      'echo "$*" >> "$FAKE/calls.log"',
      'if [ "$2" = "--method" ]; then exit "${FAKE_WRITE_STATUS:-0}"; fi',
      'case "$2" in',
      '  */git/ref/tags/*) f="$FAKE/refs/${2##*/git/ref/tags/}"; [ -f "$f" ] && cat "$f" && exit 0; echo "Not Found" >&2; exit 1 ;;',
      '  */git/tags/*) f="$FAKE/refs/tagobj-${2##*/git/tags/}"; [ -f "$f" ] && cat "$f" && exit 0; exit 1 ;;',
      "esac",
      "exit 1",
    ].join("\n");
    writeFileSync(join(bin, "gh"), `${gh}\n`);
    chmodSync(join(bin, "gh"), 0o755);
    const summary = join(dir, "summary.md");
    const script = workflow.jobs.tag!.steps[0]!.run!;
    const run = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        FAKE: dir,
        FAKE_WRITE_STATUS: String(opts.writeStatus ?? 0),
        GITHUB_STEP_SUMMARY: summary,
        REPO: "onlydole/goodhunch",
        ...opts.env,
      },
    });
    const calls = existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8") : "";
    return { status: run.status, stdout: run.stdout, calls, summary: existsSync(summary) ? readFileSync(summary, "utf8") : "" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("the tag job", () => {
  const base = { VERSION: "v1.1.0", SHA: A, MAJOR: "v1" };

  test("creates a missing major tag at the release commit", () => {
    const run = runTagJob({ refs: { "v1.1.0": `commit ${A}` }, env: { ...base, MAJOR_FROM: "", ACTION: "create" } });
    expect(run.status).toBe(0);
    expect(run.calls).toContain(`api --method POST repos/onlydole/goodhunch/git/refs -f ref=refs/tags/v1 -f sha=${A}`);
  });

  test("moves an existing major tag and peels an annotated version tag", () => {
    const run = runTagJob({
      refs: { "v1.1.0": `tag ${C}`, [`tagobj-${C}`]: `commit ${A}`, v1: `commit ${B}` },
      env: { ...base, MAJOR_FROM: B, ACTION: "update" },
    });
    expect(run.status).toBe(0);
    expect(run.calls).toContain(`api --method PATCH repos/onlydole/goodhunch/git/refs/tags/v1 -f sha=${A} -F force=true`);
  });

  test("refuses when the version tag or the major tag moved after the plan", () => {
    const moved = runTagJob({ refs: { "v1.1.0": `commit ${C}` }, env: { ...base, MAJOR_FROM: "", ACTION: "create" } });
    expect(moved.status).toBe(1);
    expect(moved.calls).not.toContain("--method");
    const raced = runTagJob({ refs: { "v1.1.0": `commit ${A}`, v1: `commit ${C}` }, env: { ...base, MAJOR_FROM: B, ACTION: "update" } });
    expect(raced.status).toBe(1);
    expect(raced.calls).not.toContain("--method");
  });

  test("prints the manual commands when GitHub refuses the write", () => {
    const run = runTagJob({ refs: { "v1.1.0": `commit ${A}` }, env: { ...base, MAJOR_FROM: "", ACTION: "create" }, writeStatus: 1 });
    expect(run.status).toBe(1);
    expect(run.summary).toContain(`git tag -f v1 ${A}`);
    expect(run.summary).toContain("git push -f https://github.com/onlydole/goodhunch.git refs/tags/v1");
  });

  test("rejects bad plan outputs before any API call", () => {
    for (const env of [
      { ...base, VERSION: "v1.1.0-rc.1" },
      { ...base, MAJOR: "v1; rm -rf /" },
      { ...base, SHA: "HEAD" },
    ]) {
      const run = runTagJob({ refs: {}, env: { ...env, MAJOR_FROM: "", ACTION: "create" } });
      expect(run.status).toBe(1);
      expect(run.calls).toBe("");
    }
  });
});
