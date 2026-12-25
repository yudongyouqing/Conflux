import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startHttpServer } from "../http/server.js";
import { resolveConfig } from "../config.js";
import { openDb } from "../core/db.js";
import {
  getGitDiff,
  getGitStatus,
  resolveGitBinary,
  revertGitFile,
  revertGitHunk,
  stageGitHunk,
} from "../core/git-worktree.js";
import {
  collectThreadAgentEditedFiles,
  setSideQuestionRunnerForTest,
} from "../core/side-question.js";
import { appendThreadEvent, insertThread, listThreadEvents } from "../core/threads/store.js";
import { makeDb } from "./helpers.js";

const CLAUDE_SHIM = fileURLToPath(new URL("./managed-claude-shim.cjs", import.meta.url));

function git(cwd: string, args: string[]): string {
  return execFileSync(resolveGitBinary(), args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

function makeBranchGitRepo(): { repoDir: string; cleanup: () => void } {
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-agy-review-"));
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Conflux Test"]);
  git(repoDir, ["config", "user.email", "test@conflux.local"]);
  git(repoDir, ["config", "core.autocrlf", "false"]);
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "base.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
  writeFileSync(join(repoDir, "src", "other.ts"), "export const other = 'orig';\n", "utf8");
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "initial commit"]);

  // Create feature branch with a committed change in src/base.ts
  git(repoDir, ["checkout", "-b", "feat/review-scopes"]);
  writeFileSync(
    join(repoDir, "src", "base.ts"),
    "export const a = 10;\nexport const b = 2;\nexport const c = 3;\n",
    "utf8",
  );
  git(repoDir, ["add", "src/base.ts"]);
  git(repoDir, ["commit", "-m", "branch edit to base.ts"]);

  // Add uncommitted modification in src/other.ts + new untracked file src/new.ts
  writeFileSync(join(repoDir, "src", "other.ts"), "export const other = 'changed';\nexport const extra = true;\n", "utf8");
  writeFileSync(join(repoDir, "src", "new.ts"), "export const x = 1;\nexport const y = 2;\nexport const z = 3;\n", "utf8");

  return {
    repoDir,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }),
  };
}

test("3-scope Git Review returns accurate uncommitted, branch, and agent file lists and diffs", async () => {
  const { repoDir, cleanup } = makeBranchGitRepo();
  try {
    // 1. Uncommitted scope: includes modified src/other.ts + untracked src/new.ts with real line totals
    const uncommitted = await getGitStatus(repoDir, "main", { scope: "uncommitted" });
    assert.equal(uncommitted.is_git_repo, true);
    assert.equal(uncommitted.scope, "uncommitted");
    const uncommittedPaths = uncommitted.files.map((f) => f.path).sort();
    assert.deepEqual(uncommittedPaths, ["src/new.ts", "src/other.ts"]);
    const newFile = uncommitted.files.find((f) => f.path === "src/new.ts");
    assert.equal(newFile?.additions, 3, "untracked file should count its real lines");
    assert.equal(uncommitted.total_additions, 5, "total additions = 2 (other.ts) + 3 (new.ts)");
    assert.equal(uncommitted.total_deletions, 1, "total deletions = 1 (other.ts)");

    // 2. Branch scope: includes committed src/base.ts + uncommitted src/other.ts + untracked src/new.ts
    const branchStatus = await getGitStatus(repoDir, "main", { scope: "branch" });
    assert.equal(branchStatus.scope, "branch");
    assert.equal(branchStatus.compare_base, "main");
    const branchPaths = branchStatus.files.map((f) => f.path).sort();
    assert.deepEqual(branchPaths, ["src/base.ts", "src/new.ts", "src/other.ts"]);
    const branchDiff = await getGitDiff(repoDir, "src/base.ts", { scope: "branch", baseBranch: "main" });
    assert.equal(branchDiff.scope, "branch");
    assert.match(branchDiff.diff, /export const c = 3;/);

    // 3. Agent scope: restricts files and diff strictly to agent-edited paths
    const agentStatus = await getGitStatus(repoDir, "main", {
      scope: "agent",
      agentFiles: ["src/base.ts", "src/new.ts"],
    });
    assert.equal(agentStatus.scope, "agent");
    assert.deepEqual(
      agentStatus.files.map((f) => f.path).sort(),
      ["src/base.ts", "src/new.ts"],
    );
    const agentDiff = await getGitDiff(repoDir, undefined, {
      scope: "agent",
      baseBranch: "main",
      agentFiles: ["src/base.ts"],
    });
    assert.equal(agentDiff.scope, "agent");
    assert.match(agentDiff.diff, /src\/base\.ts/);
    assert.doesNotMatch(agentDiff.diff, /src\/other\.ts/);
  } finally {
    cleanup();
  }
});

test("collectThreadAgentEditedFiles extracts normalized relative paths from tool events", () => {
  const { db, cleanup } = makeDb();
  try {
    const workdir = join(tmpdir(), "conflux-agent-files-proj");
    const thread = insertThread(db, {
      name: "agent-edits",
      kind: "managed",
      runtime: "claude",
      workdir,
    });
    appendThreadEvent(db, {
      threadId: thread.id,
      type: "tool",
      payload: {
        tools: [
          { name: "Edit", filePath: join(workdir, "src", "alpha.ts") },
          { name: "Read", filePath: join(workdir, "src", "ignored-read.ts") },
          { name: "Write", diff: { filePath: "./src/beta.ts" } },
        ],
      },
    });
    appendThreadEvent(db, {
      threadId: thread.id,
      type: "tool",
      payload: {
        name: "apply_patch",
        changes: [
          { path: "src/gamma.ts" },
          { path: "../outside.ts" },
          { path: "D:\\secret.txt" },
          { path: "D:/secret.txt" },
        ],
      },
    });
    const edited = collectThreadAgentEditedFiles(db, thread).sort();
    assert.deepEqual(edited, ["src/alpha.ts", "src/beta.ts", "src/gamma.ts"]);
  } finally {
    cleanup();
  }
});

test("HTTP 3-scope Git Review routes and /btw Side Question never pollute thread_events", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-agy-http-data-"));
  const { repoDir, cleanup: cleanupRepo } = makeBranchGitRepo();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    discoveryOptions: { enabled: false },
    threadManagerOptions: {
      resolveLaunch: (_runtime, spec) => ({
        executable: CLAUDE_SHIM,
        args: [],
        cwd: spec.workdir,
        env: { ...process.env },
      }),
    },
  });

  const capturedPrompts: string[] = [];
  setSideQuestionRunnerForTest(async (input) => {
    capturedPrompts.push(input.prompt);
    return {
      answer: `Read-only answer for: ${input.question}`,
      model: input.model ?? "claude-sonnet-4-6",
    };
  });

  try {
    const createRes = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "AGY Parity Thread",
        runtime: "claude",
        workdir: repoDir,
        base_branch: "main",
        model: "claude-sonnet-4-6@high",
      }),
    });
    assert.equal(createRes.status, 201);
    const { thread } = (await createRes.json()) as { thread: { id: string } };

    // Seed one user message and one agent file edit event directly in sqlite
    const db = openDb(resolveConfig("global", dataDir));
    let eventsBefore = 0;
    try {
      appendThreadEvent(db, {
        threadId: thread.id,
        type: "user",
        payload: { text: "Please update src/base.ts" },
      });
      appendThreadEvent(db, {
        threadId: thread.id,
        type: "tool",
        payload: {
          name: "Edit",
          filePath: join(repoDir, "src", "base.ts"),
        },
      });
      eventsBefore = listThreadEvents(db, thread.id, 0, 100).length;
    } finally {
      db.close();
    }

    // 1. Git status & diff across all 3 scopes over HTTP
    const branchStatusRes = await fetch(`${baseUrl}/threads/${thread.id}/git/status?scope=branch`);
    assert.equal(branchStatusRes.status, 200);
    const branchStatus = (await branchStatusRes.json()) as {
      scope: string;
      compare_base: string;
      files: Array<{ path: string }>;
      total_additions: number;
    };
    assert.equal(branchStatus.scope, "branch");
    assert.equal(branchStatus.compare_base, "main");
    assert.ok(branchStatus.files.some((f) => f.path === "src/base.ts"));
    assert.ok(branchStatus.total_additions > 0);

    const agentStatusRes = await fetch(`${baseUrl}/threads/${thread.id}/git/status?scope=agent`);
    assert.equal(agentStatusRes.status, 200);
    const agentStatus = (await agentStatusRes.json()) as {
      scope: string;
      files: Array<{ path: string }>;
    };
    assert.equal(agentStatus.scope, "agent");
    assert.deepEqual(
      agentStatus.files.map((f) => f.path),
      ["src/base.ts"],
    );

    const agentDiffRes = await fetch(`${baseUrl}/threads/${thread.id}/git/diff?scope=agent&path=src/base.ts`);
    assert.equal(agentDiffRes.status, 200);
    const agentDiff = (await agentDiffRes.json()) as { scope: string; diff: string };
    assert.equal(agentDiff.scope, "agent");
    assert.match(agentDiff.diff, /export const c = 3;/);

    // 2. Empty /btw question rejected with 400
    const badRes = await fetch(`${baseUrl}/threads/${thread.id}/side-question`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "   " }),
    });
    assert.equal(badRes.status, 400);

    // 3. Valid /btw question succeeds, includes thread context, and appends ZERO rows to thread_events
    const btwRes = await fetch(`${baseUrl}/threads/${thread.id}/side-question`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: "Why does base.ts export c?" }),
    });
    assert.equal(btwRes.status, 200);
    const btwBody = (await btwRes.json()) as {
      ok: boolean;
      answer: string;
      runtime: string;
      model: string | null;
    };
    assert.equal(btwBody.ok, true);
    assert.equal(btwBody.runtime, "claude");
    assert.equal(btwBody.model, "claude-sonnet-4-6");
    assert.equal(btwBody.answer, "Read-only answer for: Why does base.ts export c?");
    assert.equal(capturedPrompts.length, 1);
    assert.match(capturedPrompts[0], /Please update src\/base\.ts/);

    const eventsRes = await fetch(`${baseUrl}/threads/${thread.id}/events`);
    assert.equal(eventsRes.status, 200);
    const { events } = (await eventsRes.json()) as { events: unknown[] };
    assert.equal(events.length, eventsBefore, "/btw side-question must never write to thread_events");

    // 4. Hunk-level Stage / Revert & File-level Revert over HTTP
    const rawDiffRes = await fetch(`${baseUrl}/threads/${thread.id}/git/diff?scope=uncommitted&path=src/other.ts`);
    assert.equal(rawDiffRes.status, 200);
    const { diff: otherPatch } = (await rawDiffRes.json()) as { diff: string };
    assert.match(otherPatch, /@@ /);

    const stageHunkRes = await fetch(`${baseUrl}/threads/${thread.id}/git/stage-hunk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ patch: otherPatch }),
    });
    assert.equal(stageHunkRes.status, 200);
    const stageHunkBody = (await stageHunkRes.json()) as { ok: boolean; status?: { files: Array<{ path: string; staged: boolean }> } };
    assert.equal(stageHunkBody.ok, true);
    assert.equal(stageHunkBody.status?.files.find((f) => f.path === "src/other.ts")?.staged, true);

    const revertHunkRes = await fetch(`${baseUrl}/threads/${thread.id}/git/revert-hunk`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ patch: otherPatch }),
    });
    assert.equal(revertHunkRes.status, 200);
    const revertHunkBody = (await revertHunkRes.json()) as { ok: boolean; status?: { files: Array<{ path: string }> } };
    assert.equal(revertHunkBody.ok, true);
    assert.equal(revertHunkBody.status?.files.some((f) => f.path === "src/other.ts"), false);

    // Revert untracked file src/new.ts removes it cleanly
    const revertFileRes = await fetch(`${baseUrl}/threads/${thread.id}/git/revert-file`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: "src/new.ts" }),
    });
    assert.equal(revertFileRes.status, 200);
    const revertFileBody = (await revertFileRes.json()) as { ok: boolean; status?: { files: Array<{ path: string }> } };
    assert.equal(revertFileBody.ok, true);
    assert.equal(revertFileBody.status?.files.some((f) => f.path === "src/new.ts"), false);
  } finally {
    setSideQuestionRunnerForTest(null);
    await app.close();
    cleanupRepo();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("stageGitHunk, revertGitHunk, and revertGitFile operate directly on single hunks and files", async () => {
  const { repoDir, cleanup } = makeBranchGitRepo();
  try {
    // Malformed, traversal, and oversized patches are rejected at boundary with 400
    await assert.rejects(
      () => stageGitHunk(repoDir, "diff --git a/x b/x\n--- a/x\n+++ b/x\nno hunk header"),
      (err: { statusCode?: number }) => err.statusCode === 400,
    );
    await assert.rejects(
      () =>
        revertGitHunk(
          repoDir,
          "diff --git a/../../evil.ts b/../../evil.ts\n--- a/../../evil.ts\n+++ b/../../evil.ts\n@@ -1 +1 @@\n-a\n+b\n",
        ),
      (err: { statusCode?: number }) => err.statusCode === 400,
    );
    await assert.rejects(
      () => stageGitHunk(repoDir, `@@ -1 +1 @@\n+${"x".repeat(260 * 1024)}\n`),
      (err: { statusCode?: number }) => err.statusCode === 400,
    );

    // Non-ASCII (Chinese) filenames stay unquoted in getGitStatus and getGitDiff
    writeFileSync(join(repoDir, "src", "中文配置.ts"), "export const v = 1;\n", "utf8");
    git(repoDir, ["add", "src/中文配置.ts"]);
    git(repoDir, ["commit", "-m", "add unicode file"]);
    writeFileSync(join(repoDir, "src", "中文配置.ts"), "export const v = 2;\n", "utf8");
    const unicodeStatus = await getGitStatus(repoDir, "main", { scope: "uncommitted" });
    assert.ok(
      unicodeStatus.files.some((f) => f.path === "src/中文配置.ts"),
      `expected unquoted Chinese path in status: ${unicodeStatus.files.map((f) => f.path).join(", ")}`,
    );
    const unicodeDiff = await getGitDiff(repoDir, "src/中文配置.ts", { scope: "uncommitted" });
    assert.match(unicodeDiff.diff, /diff --git a\/src\/中文配置\.ts b\/src\/中文配置\.ts/);

    const diff = (await getGitDiff(repoDir, "src/other.ts", { scope: "uncommitted" })).diff;
    const staged = await stageGitHunk(repoDir, diff, false);
    assert.equal(staged.ok, true);
    assert.equal(staged.status?.files.find((f) => f.path === "src/other.ts")?.staged, true);

    const unstaged = await stageGitHunk(repoDir, diff, true);
    assert.equal(unstaged.ok, true);
    assert.equal(unstaged.status?.files.find((f) => f.path === "src/other.ts")?.staged, false);

    const reverted = await revertGitHunk(repoDir, diff);
    assert.equal(reverted.ok, true);
    assert.equal(reverted.status?.files.some((f) => f.path === "src/other.ts"), false);

    const removedUntracked = await revertGitFile(repoDir, "src/new.ts");
    assert.equal(removedUntracked.ok, true);
    assert.equal(removedUntracked.status?.files.some((f) => f.path === "src/new.ts"), false);
  } finally {
    cleanup();
  }
});
