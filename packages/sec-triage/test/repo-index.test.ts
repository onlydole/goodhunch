import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStubJevRunner } from "@goodhunch/core";
import { indexRepo, parseReport, verifyReport } from "../src/deterministic.ts";
import { createFactsStubRunner, stubAnswer } from "../src/stub.ts";
import { planTriage, triageReport } from "../src/triage.ts";
import { git, gitRepo } from "./helpers.ts";

describe("git repositories only expose tracked files", () => {
  test("ignored and untracked files are not indexed or readable", () => {
    const root = mkdtempSync(join(tmpdir(), "sec-triage-git-"));
    const git = (...args: string[]) => spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    if (git("init", "-q").status !== 0) throw new Error("git init failed in test fixture");
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "app.ts"), "export const app = 1;\n");
    writeFileSync(join(root, ".gitignore"), "secrets.json\n");
    writeFileSync(join(root, "secrets.json"), '{"token":"do-not-send"}\n');
    writeFileSync(join(root, "untracked.ts"), "export const x = 1;\n");
    git("add", "src/app.ts", ".gitignore");
    const idx = indexRepo(root);
    expect(idx.source).toBe("git-tracked");
    expect(idx.files).toEqual([".gitignore", "src/app.ts"]);
    expect(idx.read("secrets.json")).toBeNull();
    const report = parseReport("Token leak in secrets.json and untracked.ts", { id: "x" });
    const facts = verifyReport(report, idx, null);
    expect(facts.paths.every((p) => p.status === "missing")).toBe(true);
    const plan = planTriage({ report, facts, policy: null, repo: idx });
    expect(JSON.stringify(plan.requests.map((r) => r.state))).not.toContain("do-not-send");
  });
});

describe("a broken Git index never falls back to a directory walk", () => {
  test("indexRepo throws inside a checkout whose index can't be read", () => {
    const root = gitRepo();
    if (root === null) return;
    writeFileSync(join(root, ".gitignore"), "secret.json\n");
    writeFileSync(join(root, "secret.json"), "{}\n");
    writeFileSync(join(root, ".git", "index"), "not an index");
    expect(() => indexRepo(root)).toThrow(/refuses to fall back/);
  });
});

describe("a dangling .git marker still counts as a checkout", () => {
  test("indexRepo refuses to walk", () => {
    const root = mkdtempSync(join(tmpdir(), "sec-triage-dangling-"));
    writeFileSync(join(root, "secret.json"), "{}\n");
    symlinkSync(join(root, "does-not-exist"), join(root, ".git"));
    expect(() => indexRepo(root)).toThrow(/refuses to fall back/);
  });
});

describe("explicit Git metadata is honored", () => {
  test("GIT_DIR and GIT_WORK_TREE keep ignored files out of the index", () => {
    const work = gitRepo();
    if (work === null) return;
    writeFileSync(join(work, ".gitignore"), "secret.json\n");
    writeFileSync(join(work, "secret.json"), '{"token":"do-not-send"}\n');
    git(work, "add", ".gitignore");
    const gitDir = `${work}-gitdir`;
    renameSync(join(work, ".git"), gitDir);
    const saved = { dir: process.env.GIT_DIR, tree: process.env.GIT_WORK_TREE };
    process.env.GIT_DIR = gitDir;
    process.env.GIT_WORK_TREE = work;
    try {
      const idx = indexRepo(work);
      expect(idx.source).toBe("git-tracked");
      expect(idx.files).not.toContain("secret.json");
    } finally {
      if (saved.dir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved.dir;
      if (saved.tree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = saved.tree;
      rmSync(gitDir, { recursive: true, force: true });
    }
  });
});

describe("symlinked ancestors can't redirect tracked names", () => {
  test("a tracked path whose real path differs is opaque and unreadable", () => {
    const root = gitRepo();
    if (root === null) return;
    mkdirSync(join(root, "real"));
    writeFileSync(join(root, "real", "cfg.ts"), "export const tracked = 1;\n");
    git(root, "add", "real/cfg.ts");
    rmSync(join(root, "real"), { recursive: true, force: true });
    mkdirSync(join(root, "private"));
    writeFileSync(join(root, "private", "cfg.ts"), "export const secret = 'do-not-send';\n");
    symlinkSync("private", join(root, "real"));
    const idx = indexRepo(root);
    expect(idx.files).not.toContain("real/cfg.ts");
    expect(idx.read("real/cfg.ts")).toBeNull();
    expect(idx.isOpaque("real/cfg.ts")).toBe(true);
  });
});

describe("unavailable tracked paths stay unknown", () => {
  test("an absolute path under a gitlink is unindexed", () => {
    const root = gitRepo();
    if (root === null) return;
    git(root, "update-index", "--add", "--cacheinfo", "160000,1111111111111111111111111111111111111111,vendorlib");
    const idx = indexRepo(root);
    const facts = verifyReport(parseReport("Crash at /srv/app/vendorlib/src/parse.ts:10", { id: "x" }), idx, null);
    expect(facts.paths[0]?.status).toBe("unindexed");
  });

  test("a tracked file missing from disk is unindexed and blocks the reporter lane", async () => {
    const root = gitRepo();
    if (root === null) return;
    writeFileSync(join(root, "src", "sparse.ts"), "export const s = 1;\n");
    git(root, "add", "src/sparse.ts");
    rmSync(join(root, "src", "sparse.ts"));
    const idx = indexRepo(root);
    const report = parseReport("The bug is in src/sparse.ts:1.", { id: "x" });
    const facts = verifyReport(report, idx, null);
    expect(facts.paths[0]?.status).toBe("unindexed");
    expect(facts.summary.allCitationsMissing).toBe(false);
  });
});

describe("absolute citations to unavailable root-level files are unindexed", () => {
  test("/workspace/app.ts with app.ts tracked but absent", async () => {
    const root = gitRepo();
    if (root === null) return;
    writeFileSync(join(root, "app.ts"), "export const a = 1;\n");
    git(root, "add", "app.ts");
    rmSync(join(root, "app.ts"));
    const idx = indexRepo(root);
    const report = parseReport("Crash at /workspace/app.ts:1", { id: "x" });
    const facts = verifyReport(report, idx, null);
    expect(facts.paths[0]?.status).toBe("unindexed");
    let calls = 0;
    const runner = createStubJevRunner((req) => {
      calls += 1;
      return stubAnswer(req);
    });
    const result = await triageReport({ report, facts, policy: null, repo: idx }, { runner, mode: "stub" });
    expect(calls).toBeGreaterThan(0);
    expect(result.lane).not.toBe("request-repro-template");
  });
});

describe("tracked symlinks that leave the checkout are unknown, not absent", () => {
  test("never reaches the reporter lane", async () => {
    const root = gitRepo();
    const outside = mkdtempSync(join(tmpdir(), "sec-triage-outside-index-"));
    writeFileSync(join(outside, "lib.ts"), "export const x = 1;\n");
    symlinkSync(join(outside, "lib.ts"), join(root, "src", "lib.ts"));
    git(root, "add", "src/lib.ts");
    const idx = indexRepo(root);
    const report = parseReport("The bug is in src/lib.ts:1.", { id: "x" });
    const facts = verifyReport(report, idx, null);
    expect(facts.paths[0]?.status).toBe("unindexed");
    let calls = 0;
    const runner = createStubJevRunner((req) => {
      calls += 1;
      return stubAnswer(req);
    });
    const result = await triageReport({ report, facts, policy: null, repo: idx }, { runner, mode: "stub" });
    expect(calls).toBeGreaterThan(0);
    expect(result.lane).not.toBe("request-repro-template");
  });
});

describe("symbol-only reports respect incomplete source search", () => {
  test("a symbol whose only tracked source is unavailable is unindexed", async () => {
    const root = gitRepo();
    if (root === null) return;
    writeFileSync(join(root, "src", "hidden.ts"), "export function hiddenHelper() {}\n");
    git(root, "add", "src/hidden.ts");
    rmSync(join(root, "src", "hidden.ts"));
    const idx = indexRepo(root);
    expect(idx.symbolSearchComplete).toBe(false);
    const report = parseReport("The `hiddenHelper()` function is unsafe.", { id: "x" });
    const facts = verifyReport(report, idx, null);
    expect(facts.symbols[0]?.status).toBe("unindexed");
    expect(facts.summary.allCitationsMissing).toBe(false);
    const result = await triageReport({ report, facts, policy: null, repo: idx }, { runner: createFactsStubRunner(), mode: "stub" });
    expect(result.lane).not.toBe("request-repro-template");
  });

  test("a tracked non-source symlink doesn't disable symbol search", () => {
    const root = gitRepo();
    if (root === null) return;
    writeFileSync(join(root, "AGENTS.md"), "# agents\n");
    symlinkSync("AGENTS.md", join(root, "CLAUDE.md"));
    git(root, "add", "AGENTS.md", "CLAUDE.md");
    const idx = indexRepo(root);
    expect(idx.isOpaque("CLAUDE.md")).toBe(true);
    expect(idx.symbolSearchComplete).toBe(true);
  });
});

describe("symbols in files sec-triage doesn't treat as source", () => {
  test("a symbol defined only in an .ex file is unindexed", () => {
    const root = gitRepo();
    writeFileSync(join(root, "src", "router.ex"), "defmodule Router do\n  def dispatch_conn(conn), do: conn\nend\n");
    git(root, "add", "src/router.ex");
    const facts = verifyReport(parseReport("The `dispatch_conn()` function is unsafe.", { id: "x" }), indexRepo(root), null);
    expect(facts.symbols[0]?.status).toBe("unindexed");
    expect(facts.summary.allCitationsMissing).toBe(false);
  });
});

describe("an unavailable extensionless tracked file makes symbol search incomplete", () => {
  test("no reporter shortcut for a symbol that may live in it", async () => {
    const root = gitRepo();
    writeFileSync(join(root, "Taskfile"), "handle_fixture() { :; }\n");
    git(root, "add", "Taskfile");
    rmSync(join(root, "Taskfile"));
    const idx = indexRepo(root);
    expect(idx.symbolSearchComplete).toBe(false);
    const report = parseReport("The `handle_fixture()` function is unsafe.", { id: "x" });
    const facts = verifyReport(report, idx, null);
    expect(facts.symbols[0]?.status).toBe("unindexed");
    const result = await triageReport({ report, facts, policy: null, repo: idx }, { runner: createFactsStubRunner(), mode: "stub" });
    expect(result.lane).not.toBe("request-repro-template");
  });
});
