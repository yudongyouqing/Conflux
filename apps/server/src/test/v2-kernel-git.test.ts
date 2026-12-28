import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { makeDb } from "./helpers.js";
import { resolveConfig } from "../config.js";
import { SCHEMA_VERSION } from "../core/db.js";
import {
  createProject,
  deleteProject,
  ensureProjectForDir,
  listProjects,
  searchProjectFiles,
} from "../core/projects.js";
import {
  checkoutPrWorktree,
  cleanupWorktree,
  createInvisibleCheckpoint,
  createWorktree,
  createWorktreePr,
  deleteThreadCheckpoints,
  getGitDiff,
  getGitStatus,
  mergeWorktreeBack,
  resolveGhBinary,
  resolveGitBinary,
  rollbackToCheckpoint,
  validateGitBranchName,
} from "../core/git-worktree.js";
import { createTemplate, deleteTemplate, listTemplates } from "../core/templates.js";
import { probeLocalClis } from "../core/cli-probe.js";
import { resolveClaudeSdkExecutable } from "../core/cli-launch.js";
import { resolveLaunchPlan } from "../core/managed-codex/process.js";

function git(cwd: string, args: string[]): string {
  return execFileSync(resolveGitBinary(), args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeTempGitRepo(): { repoDir: string; cleanup: () => void } {
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-v2-git-"));
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Conflux Test"]);
  git(repoDir, ["config", "user.email", "test@conflux.local"]);
  git(repoDir, ["config", "core.autocrlf", "false"]);
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Demo Repo\ninitial line\n", "utf8");
  writeFileSync(join(repoDir, "src", "app.ts"), "export const answer = 42;\n", "utf8");
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "initial commit"]);
  return {
    repoDir,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }),
  };
}

test("v2 config isolates conflux-v2.db from legacy data.db and initializes schema v20", () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-v2-cfg-"));
  try {
    const legacyFile = join(dir, "data.db");
    writeFileSync(legacyFile, "legacy-v1-sentinel", "utf8");
    const cfg = resolveConfig("global", dir);
    assert.equal(cfg.dbPath, join(dir, "conflux-v2.db"));
    assert.equal(readFileSync(legacyFile, "utf8"), "legacy-v1-sentinel");

    const { db, cleanup } = makeDb();
    try {
      assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION);
      const tables = (
        db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as Array<{ name: string }>
      ).map((t) => t.name);
      for (const required of [
        "projects",
        "agent_threads",
        "agent_templates",
        "thread_runs",
        "thread_events",
        "thread_approvals",
        "thread_checkpoints",
        "rooms",
        "room_members",
        "room_tasks",
        "messages",
        "edges",
        "context_entries",
        "workflows",
        "workflow_runs",
        "workflow_steps",
      ]) {
        assert.ok(tables.includes(required), `missing v2 table ${required}`);
      }
      assert.ok(!tables.includes("runtime_agents"), "legacy runtime_agents table must not exist in v2");
      assert.ok(!tables.includes("conversations"), "legacy conversations table must not exist in v2");
    } finally {
      cleanup();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("projects CRUD, auto-registration from dir, and @ file search", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupRepo } = makeTempGitRepo();
  try {
    mkdirSync(join(repoDir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repoDir, "node_modules", "pkg", "ignored.js"), "// skip\n", "utf8");
    writeFileSync(join(repoDir, "src", "workbench.tsx"), "export function Workbench() {}\n", "utf8");

    const proj = await createProject(db, { root_path: repoDir, name: "DemoProj" });
    assert.equal(proj.name, "DemoProj");
    assert.equal(proj.is_git_repo, true);
    assert.equal(proj.default_branch, "main");
    assert.equal(listProjects(db).length, 1);

    const autoFound = await ensureProjectForDir(db, join(repoDir, "src"));
    assert.equal(autoFound?.id, proj.id);

    const matches = searchProjectFiles(repoDir, "work");
    assert.equal(matches.length, 1);
    assert.equal(matches[0].path, "src/workbench.tsx");
    const ignored = searchProjectFiles(repoDir, "ignored");
    assert.equal(ignored.length, 0, "node_modules must be skipped");

    const tpl = createTemplate(db, {
      name: "Backend Claude",
      runtime: "claude",
      model: "claude-sonnet-4-6",
      approval_mode: "auto",
      use_worktree: true,
    });
    assert.equal(listTemplates(db).length, 1);
    assert.equal(tpl.approval_mode, "auto");
    assert.equal(tpl.use_worktree, true);
    assert.equal(deleteTemplate(db, tpl.id), true);

    assert.equal(deleteProject(db, proj.id), true);
  } finally {
    cleanup();
    cleanupRepo();
  }
});

test("invisible Git checkpoints snapshot & rollback tracked + untracked changes with zero git log/stash pollution", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  try {
    const initialCommits = git(repoDir, ["rev-list", "--count", "HEAD"]);
    assert.equal(initialCommits, "1");
    assert.equal(git(repoDir, ["stash", "list"]), "");

    // Create dirty pre-turn state (tracked edit + pre-existing untracked file).
    writeFileSync(join(repoDir, "src", "app.ts"), "export const answer = 43;\n", "utf8");
    writeFileSync(join(repoDir, "pre-existing.txt"), "keep-me\n", "utf8");

    const snap = await createInvisibleCheckpoint(repoDir, "thread-cp-1", 1);
    assert.ok(snap, "checkpoint snapshot must be created");
    assert.match(snap.refName, /^refs\/conflux\/checkpoints\/thread-cp-1\/1$/);

    // Git history & stash remain 100% untouched.
    assert.equal(git(repoDir, ["rev-list", "--count", "HEAD"]), "1");
    assert.equal(git(repoDir, ["stash", "list"]), "");

    // Simulate agent making bad edits and adding a new untracked file.
    writeFileSync(join(repoDir, "src", "app.ts"), "BROKEN CODE\n", "utf8");
    writeFileSync(join(repoDir, "bad-new-file.ts"), "should be deleted\n", "utf8");

    await rollbackToCheckpoint(repoDir, snap.refName);

    assert.equal(readFileSync(join(repoDir, "src", "app.ts"), "utf8"), "export const answer = 43;\n");
    assert.equal(readFileSync(join(repoDir, "pre-existing.txt"), "utf8"), "keep-me\n");
    assert.equal(existsSync(join(repoDir, "bad-new-file.ts")), false);
    assert.equal(git(repoDir, ["rev-list", "--count", "HEAD"]), "1");
    assert.equal(git(repoDir, ["stash", "list"]), "");

    const deletedRefs = await deleteThreadCheckpoints(repoDir, "thread-cp-1");
    assert.equal(deletedRefs, 1);
  } finally {
    cleanup();
  }
});

test("createWorktree accepts valid custom branch names and normalizes whitespace to hyphens", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  try {
    const cases: Array<[string, string]> = [
      ["feat/my-fix", "feat/my-fix"],
      ["release/v1.2.3", "release/v1.2.3"],
      ["fix_123", "fix_123"],
      ["hotfix]guard", "hotfix]guard"],
      ["  feat   login page  ", "feat-login-page"],
      ["a".repeat(120), "a".repeat(120)],
    ];
    for (const [raw, expected] of cases) {
      const wt = await createWorktree(repoDir, "hint", raw);
      assert.equal(wt.branch, expected, `branch for ${JSON.stringify(raw)}`);
      // The worktree really sits on the requested branch and refs/heads/<branch> exists.
      assert.equal(git(wt.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]), expected);
      assert.ok(git(repoDir, ["rev-parse", "--verify", `refs/heads/${expected}`]).length > 0);
      await cleanupWorktree(repoDir, wt.worktreePath, wt.branch, true);
    }
    // Whitespace-only input routes to the auto-generated conflux/<slug> branch.
    const auto = await createWorktree(repoDir, "auto-name", "   ");
    assert.match(auto.branch, /^conflux\/auto-name-/);
    await cleanupWorktree(repoDir, auto.worktreePath, auto.branch, true);
  } finally {
    cleanup();
  }
});

test("createWorktree rejects invalid custom branch names with a clean 400 before spawning git", async () => {
  const { repoDir, cleanup: cleanupRepo } = makeTempGitRepo();
  const nonRepo = mkdtempSync(join(tmpdir(), "conflux-v2-nonrepo-"));
  try {
    const invalid = [
      "--force",
      "-x",
      "a..b",
      "foo~1",
      "foo^",
      "foo:bar",
      "foo@{1}",
      "@",
      "HEAD",
      "foo.lock",
      "a//b",
      "/leading",
      "trailing/",
      ".hidden",
      "a/.b",
      "a./b",
      "feat./login",
      "a/b.lock",
      "refs/heads/main",
      "a.",
      "x@{",
      "a?b",
      "a*b",
      "a[b",
      "a\\b",
      "a\x01b",
      "a\x7fb",
      "a".repeat(121),
    ];
    for (const bad of invalid) {
      // Validation runs before the git-repo probe: even a non-repo directory
      // surfaces the branch-name error, proving no git subprocess was spawned
      // and raw git stderr can never leak into the response.
      await assert.rejects(
        () => createWorktree(nonRepo, "hint", bad),
        (err: unknown) => {
          const e = err as Error & { statusCode?: number };
          assert.equal(e.statusCode, 400, `status for ${JSON.stringify(bad)}`);
          assert.ok(
            e.message.startsWith("无效的分支名"),
            `message for ${JSON.stringify(bad)}: ${e.message}`,
          );
          return true;
        },
        `expected ${JSON.stringify(bad)} to be rejected`,
      );
    }
    // A real repo rejects too and leaves no worktree directory or branch behind.
    await assert.rejects(() => createWorktree(repoDir, "guard", "--force"));
    assert.equal(existsSync(join(repoDir, ".conflux-worktrees")), false);
    assert.equal(git(repoDir, ["branch", "--list", "*force*"]), "");
  } finally {
    cleanupRepo();
    rmSync(nonRepo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("resolveGhBinary returns an existing explicit path and falls back to discovery for dead paths", () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-v2-ghbin-"));
  try {
    const fakeGh = join(dir, "gh-fake.exe");
    writeFileSync(fakeGh, "", "utf8");
    assert.equal(resolveGhBinary(fakeGh), fakeGh);

    // A dead explicit path must not short-circuit candidate discovery; the
    // result is whatever discovery finds (null or one of the gh candidates).
    const dead = join(dir, "no-such-gh.exe");
    const resolved = resolveGhBinary(dead);
    assert.notEqual(resolved, dead);
    assert.ok(resolved === null || resolved === "gh" || resolved.endsWith("gh.exe"));
    // Repeated override calls keep probing instead of regressing to the dead
    // explicit path (explicit-override calls never read the shared cache).
    assert.notEqual(resolveGhBinary(dead), dead);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("checkoutPrWorktree validates PR head branch names (hostile fallback + valid passthrough)", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  const bareOrigin = mkdtempSync(join(tmpdir(), "conflux-v2-origin-"));
  const ghShimDir = mkdtempSync(join(tmpdir(), "conflux-v2-gh-"));
  try {
    git(bareOrigin, ["init", "--bare"]);
    git(repoDir, ["remote", "add", "origin", bareOrigin]);
    git(repoDir, ["push", "-u", "origin", "main"]);
    // Serve the PR heads through GitHub's pull/<n>/head pseudo-refs.
    const mainSha = git(bareOrigin, ["rev-parse", "refs/heads/main"]);
    git(bareOrigin, ["update-ref", "refs/pull/7/head", mainSha]);
    git(bareOrigin, ["update-ref", "refs/pull/8/head", mainSha]);

    const writeShim = (file: string, headRefName: string, prNum: number) => {
      const shim = join(ghShimDir, file);
      writeFileSync(
        shim,
        `const args = process.argv.slice(2);
if (args[0] === "pr" && args[1] === "view") {
  process.stdout.write(JSON.stringify({
    headRefName: ${JSON.stringify(headRefName)},
    baseRefName: "main",
    url: "https://github.com/demo/repo/pull/${prNum}",
  }) + "\\n");
  process.exit(0);
}
process.exit(1);
`,
        "utf8",
      );
      return shim;
    };

    // Hostile head name: replaced by the neutral fallback label; the worktree
    // itself always sits on the locally generated fetch branch.
    const wt7 = await checkoutPrWorktree(repoDir, 7, writeShim("gh-hostile.cjs", "--force", 7));
    assert.notEqual(wt7.branch, "--force");
    assert.equal(wt7.branch, "pr-7");
    assert.equal(wt7.baseBranch, "main");
    assert.equal(wt7.prUrl, "https://github.com/demo/repo/pull/7");
    assert.match(git(wt7.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]), /^pr-7-[0-9a-f]{4}$/);
    await cleanupWorktree(repoDir, wt7.worktreePath, wt7.branch, true);

    // Well-formed head name: kept verbatim as the branch label.
    const wt8 = await checkoutPrWorktree(repoDir, 8, writeShim("gh-valid.cjs", "feat/auth", 8));
    assert.equal(wt8.branch, "feat/auth");
    assert.equal(wt8.prUrl, "https://github.com/demo/repo/pull/8");
    assert.match(git(wt8.worktreePath, ["rev-parse", "--abbrev-ref", "HEAD"]), /^pr-8-[0-9a-f]{4}$/);
    await cleanupWorktree(repoDir, wt8.worktreePath, wt8.branch, true);
  } finally {
    cleanup();
    rmSync(bareOrigin, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(ghShimDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("web mirror of branch name validation stays rule-for-rule identical to the server validator", async () => {
  const webMirror = await import("../../../web/src/git-branch.ts");
  const corpus = [
    "",
    " ",
    "feat/my-fix",
    "release/v1.2.3",
    "fix_123",
    "hotfix]guard",
    "中文分支",
    "a./b",
    "feat login page",
    "  spaced   out  ",
    "--force",
    "-x",
    "a..b",
    "foo~1",
    "foo^",
    "foo:bar",
    "foo@{1}",
    "@",
    "@{-1}",
    "a@b",
    "HEAD",
    "head",
    "foo.lock",
    "a//b",
    "/leading",
    "trailing/",
    ".hidden",
    "a/.b",
    "a/b.lock",
    "refs/heads/main",
    "refs",
    "a.",
    "x@{",
    "a?b",
    "a*b",
    "a[b",
    "a\\b",
    "a\x01b",
    "a\x7fb",
    "a".repeat(120),
    "a".repeat(121),
    "v1.0..x",
    "slash//deep",
    ".git",
    "x/.git",
  ];
  for (const name of corpus) {
    assert.equal(
      webMirror.validateGitBranchName(name),
      validateGitBranchName(name),
      `parity divergence at ${JSON.stringify(name)}`,
    );
  }
});

test("Git worktree create, live diff, merge-back, conflict auto-abort, and cleanup", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  try {
    // 1. Happy path: create worktree, edit tracked + untracked files, inspect status/diff, merge back.
    const wt1 = await createWorktree(repoDir, "feature-alpha");
    assert.ok(existsSync(wt1.worktreePath));
    assert.match(wt1.branch, /^conflux\/feature-alpha-/);
    // `.gitignore` is untouched; `.git/info/exclude` gets `.conflux-worktrees/`.
    assert.equal(existsSync(join(repoDir, ".gitignore")), false);
    const excludeText = readFileSync(join(repoDir, ".git", "info", "exclude"), "utf8");
    assert.ok(excludeText.includes(".conflux-worktrees/"));

    writeFileSync(join(wt1.worktreePath, "src", "app.ts"), "export const answer = 99;\n", "utf8");
    writeFileSync(join(wt1.worktreePath, "notes.md"), "new note\n", "utf8");

    const status = await getGitStatus(wt1.worktreePath, wt1.baseBranch);
    assert.equal(status.dirty, true);
    assert.ok(status.files.some((f) => f.path === "src/app.ts" && f.status === "modified"));
    assert.ok(status.files.some((f) => f.path === "notes.md" && f.status === "untracked"));

    const diffAll = await getGitDiff(wt1.worktreePath);
    assert.ok(diffAll.diff.includes("+export const answer = 99;"));
    assert.ok(diffAll.diff.includes("+new note"));

    const mergeOk = await mergeWorktreeBack(repoDir, wt1.worktreePath, wt1.branch, wt1.baseBranch);
    assert.equal(mergeOk.ok, true);
    assert.equal(readFileSync(join(repoDir, "src", "app.ts"), "utf8"), "export const answer = 99;\n");

    await cleanupWorktree(repoDir, wt1.worktreePath, wt1.branch, true);
    assert.equal(existsSync(wt1.worktreePath), false);

    // 2. Conflict path: divergent edits on main and worktree -> auto merge --abort + conflict list.
    const wt2 = await createWorktree(repoDir, "conflict-case");
    writeFileSync(join(wt2.worktreePath, "README.md"), "# Demo Repo\nfrom worktree\n", "utf8");
    writeFileSync(join(repoDir, "README.md"), "# Demo Repo\nfrom main branch\n", "utf8");
    git(repoDir, ["add", "README.md"]);
    git(repoDir, ["commit", "-m", "main edit"]);

    const mergeConflict = await mergeWorktreeBack(repoDir, wt2.worktreePath, wt2.branch, wt2.baseBranch);
    assert.equal(mergeConflict.ok, false);
    assert.ok(mergeConflict.conflicts?.includes("README.md"));
    // Main repo must remain completely clean after automatic merge --abort.
    assert.equal((await getGitStatus(repoDir)).dirty, false);

    await cleanupWorktree(repoDir, wt2.worktreePath, wt2.branch, true);
  } finally {
    cleanup();
  }
});

test("resolveLaunchPlan ignores sibling node.exe in nvm-windows style cmd shims & cli-probe returns catalog", () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-v2-shim-"));
  try {
    const pkgDir = join(dir, "node_modules", "@openai", "codex", "bin");
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(join(dir, "node.exe"), "fake-node");
    const script = join(pkgDir, "codex.js");
    writeFileSync(script, "// entry\n");
    writeFileSync(
      join(dir, "codex.cmd"),
      '@ECHO off\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n)\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
    );
    const plan = resolveLaunchPlan(join(dir, "codex.cmd"), ["app-server"], "win32");
    assert.equal(plan.command, process.execPath);
    assert.equal(plan.args[0], resolve(script));

    // resolveClaudeSdkExecutable unwraps Windows .cmd shims to native .exe or JS entrypoints
    const claudeBinDir = join(dir, "node_modules", "@anthropic-ai", "claude-code", "bin");
    mkdirSync(claudeBinDir, { recursive: true });
    const claudeExe = join(claudeBinDir, "claude.exe");
    writeFileSync(claudeExe, "fake-exe");
    const claudeCmd = join(dir, "claude.cmd");
    writeFileSync(
      claudeCmd,
      '@ECHO off\r\nSET dp0=%~dp0\r\n"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
    );
    assert.equal(resolveClaudeSdkExecutable(claudeCmd, "win32"), resolve(claudeExe));
    assert.equal(resolveClaudeSdkExecutable(join(dir, "codex.cmd"), "win32"), resolve(script));
    assert.equal(resolveClaudeSdkExecutable("/usr/local/bin/claude", "linux"), "/usr/local/bin/claude");
    assert.equal(resolveClaudeSdkExecutable("claude", "darwin"), "claude");

    // Bare "claude" on Windows PATH resolves through PATHEXT + .cmd shim unwrap
    const prevPath = process.env.PATH;
    const prevPathext = process.env.PATHEXT;
    try {
      process.env.PATH = dir;
      process.env.PATHEXT = ".com;.exe;.bat;.cmd";
      assert.equal(resolveClaudeSdkExecutable("claude", "win32"), resolve(claudeExe));
    } finally {
      process.env.PATH = prevPath;
      process.env.PATHEXT = prevPathext;
    }

    // %~dp0 without an extra backslash also unwraps cleanly
    const claudeNoSlashCmd = join(dir, "claude-noslash.cmd");
    writeFileSync(
      claudeNoSlashCmd,
      '@ECHO off\r\n"%~dp0node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" %*\r\n',
    );
    assert.equal(resolveClaudeSdkExecutable(claudeNoSlashCmd, "win32"), resolve(claudeExe));

    const probes = probeLocalClis();
    assert.equal(probes.length, 4);
    assert.deepEqual(
      probes.map((p) => p.runtime).sort(),
      ["acp", "antigravity", "claude", "codex"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createWorktreePr auto-commits, pushes to origin, creates PR via gh CLI, and reuses existing PR", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  const bareOrigin = mkdtempSync(join(tmpdir(), "conflux-v2-origin-"));
  const ghShimDir = mkdtempSync(join(tmpdir(), "conflux-v2-gh-"));
  try {
    git(bareOrigin, ["init", "--bare"]);
    git(repoDir, ["remote", "add", "origin", bareOrigin]);
    git(repoDir, ["push", "-u", "origin", "main"]);

    const stateFile = join(ghShimDir, "pr-created.flag");
    const ghShim = join(ghShimDir, "gh-mock.cjs");
    writeFileSync(
      ghShim,
      `const fs = require("node:fs");
const args = process.argv.slice(2);
const flag = ${JSON.stringify(stateFile)};
if (args[0] === "pr" && args[1] === "view") {
  if (fs.existsSync(flag)) {
    process.stdout.write(JSON.stringify({ url: "https://github.com/demo/repo/pull/42" }) + "\\n");
    process.exit(0);
  }
  process.stderr.write("no pull requests found");
  process.exit(1);
}
if (args[0] === "pr" && args[1] === "create") {
  fs.writeFileSync(flag, "1");
  process.stdout.write("https://github.com/demo/repo/pull/42\\n");
  process.exit(0);
}
process.exit(1);
`,
      "utf8",
    );

    const wt = await createWorktree(repoDir, "pr-feature");
    writeFileSync(join(wt.worktreePath, "src", "pr-file.ts"), "export const pr = 1;\n", "utf8");

    const first = await createWorktreePr(wt.worktreePath, wt.branch, "main", {
      title: "feat: lightweight PR",
      draft: true,
      ghPath: ghShim,
    });
    assert.equal(first.ok, true, first.message);
    assert.equal(first.existing, false);
    assert.equal(first.pr_url, "https://github.com/demo/repo/pull/42");

    // Second invocation after a follow-up edit pushes cleanly and links existing PR
    writeFileSync(join(wt.worktreePath, "src", "pr-file.ts"), "export const pr = 2;\n", "utf8");
    const second = await createWorktreePr(wt.worktreePath, wt.branch, "main", { ghPath: ghShim });
    assert.equal(second.ok, true, second.message);
    assert.equal(second.existing, true);
    assert.equal(second.pr_url, "https://github.com/demo/repo/pull/42");

    await cleanupWorktree(repoDir, wt.worktreePath, wt.branch, true);
  } finally {
    cleanup();
    rmSync(bareOrigin, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(ghShimDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
