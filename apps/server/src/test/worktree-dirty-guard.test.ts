import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WEB_CONSOLE_ID } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { createInvisibleCheckpoint, resolveGitBinary } from "../core/git-worktree.js";

const ACP_SHIM = fileURLToPath(new URL("./managed-acp-shim.cjs", import.meta.url));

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

function listCheckpointRefs(repoDir: string, threadId: string): string[] {
  const gitBin = resolveGitBinary();
  const out = execFileSync(
    gitBin,
    ["for-each-ref", "--format=%(refname)", `refs/conflux/checkpoints/${threadId}/`],
    { cwd: repoDir, encoding: "utf8", windowsHide: true },
  );
  return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
}

test("worktree cleanup & PR merge refuse dirty worktrees with structured 409 until forced", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-dirty-guard-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-dirty-guard-repo-"));
  const prevGhPath = process.env.GH_PATH;
  // Pin gh resolution to a missing binary so the force-merge branch fails at
  // the CLI-detection step instead of depending on the host's gh login state.
  process.env.GH_PATH = join(tmpdir(), "conflux-no-gh.exe");
  const gitBin = resolveGitBinary();
  const git = (args: string[], cwd = repoDir) =>
    execFileSync(gitBin, args, { cwd, encoding: "utf8", windowsHide: true });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@local"]);
  writeFileSync(join(repoDir, "hello.ts"), "export const greeting = 'hi';\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-m", "init"]);

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    discoveryOptions: { enabled: false },
    threadManagerOptions: {
      resolveLaunch: (_runtime, spec) => ({
        executable: ACP_SHIM,
        args: [],
        cwd: spec.workdir,
        env: { ...process.env },
      }),
    },
  });

  const jsonHeaders = { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID };

  const createWorktreeThread = async (projectId: number, name: string) => {
    const res = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ project_id: projectId, name, runtime: "antigravity", use_worktree: true }),
    });
    assert.equal(res.status, 201);
    const { thread } = (await res.json()) as { thread: { id: string; worktree_path: string } };
    const stop = await fetch(`${baseUrl}/threads/${thread.id}/stop`, { method: "POST" });
    assert.equal(stop.status, 200);
    return thread;
  };

  try {
    const projRes = await fetch(`${baseUrl}/projects`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ root_path: repoDir, name: "DirtyGuardRepo" }),
    });
    assert.equal(projRes.status, 201);
    const { project } = (await projRes.json()) as { project: { id: number } };

    await t.test("cleanup of a dirty worktree without force returns 409 WORKTREE_DIRTY and preserves everything", async () => {
      const thread = await createWorktreeThread(project.id, "dirty-agent");
      const dirtyPath = join(thread.worktree_path, "hello.ts");
      writeFileSync(dirtyPath, "export const greeting = 'dirty';\n", "utf8");
      writeFileSync(join(thread.worktree_path, "untracked.txt"), "precious\n", "utf8");
      const snapshot = await createInvisibleCheckpoint(thread.worktree_path, thread.id, "run-1");
      assert.ok(snapshot, "checkpoint snapshot must be created for the preservation assert");
      assert.ok(listCheckpointRefs(repoDir, thread.id).length > 0);

      const res = await fetch(`${baseUrl}/threads/${thread.id}/worktree/cleanup`, {
        method: "POST",
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { code: string; message: string; dirty_count: number };
      assert.equal(body.code, "WORKTREE_DIRTY");
      assert.equal(body.dirty_count, 2);
      assert.match(body.message, /未提交/);

      // Refusal must leave uncommitted files AND checkpoint refs untouched.
      assert.ok(existsSync(thread.worktree_path), "worktree directory must survive the refusal");
      assert.equal(readFileSync(dirtyPath, "utf8"), "export const greeting = 'dirty';\n");
      assert.equal(readFileSync(join(thread.worktree_path, "untracked.txt"), "utf8"), "precious\n");
      assert.ok(listCheckpointRefs(repoDir, thread.id).length > 0, "checkpoints must survive");

      const forced = await fetch(`${baseUrl}/threads/${thread.id}/worktree/cleanup`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ force: true }),
      });
      assert.equal(forced.status, 200);
      assert.ok(!existsSync(thread.worktree_path), "forced cleanup removes the worktree");
      assert.equal(listCheckpointRefs(repoDir, thread.id).length, 0, "forced cleanup prunes checkpoints");
    });

    await t.test("cleanup of a clean worktree succeeds without force", async () => {
      const thread = await createWorktreeThread(project.id, "clean-agent");
      const res = await fetch(`${baseUrl}/threads/${thread.id}/worktree/cleanup`, {
        method: "POST",
      });
      assert.equal(res.status, 200);
      assert.ok(!existsSync(thread.worktree_path));
    });

    await t.test("cleanup fails closed when dirtiness cannot be verified", async () => {
      const thread = await createWorktreeThread(project.id, "broken-git-agent");
      // Simulate a crashed git op: a corrupted index in the worktree's
      // metadata makes `git status` fail while the files stay untouched.
      const indexPath = join(
        repoDir,
        ".git",
        "worktrees",
        basename(thread.worktree_path),
        "index",
      );
      writeFileSync(indexPath, "not-a-git-index", "utf8");
      writeFileSync(join(thread.worktree_path, "unverifiable.txt"), "precious\n", "utf8");

      const res = await fetch(`${baseUrl}/threads/${thread.id}/worktree/cleanup`, {
        method: "POST",
      });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { code: string; message: string; dirty_count?: number };
      assert.equal(body.code, "WORKTREE_DIRTY");
      assert.equal(body.dirty_count, undefined);
      assert.match(body.message, /无法确认/);
      assert.ok(existsSync(thread.worktree_path), "unverifiable worktree must be preserved");
      assert.equal(
        readFileSync(join(thread.worktree_path, "unverifiable.txt"), "utf8"),
        "precious\n",
      );

      // force remains the explicit escape hatch when verification is impossible.
      const forced = await fetch(`${baseUrl}/threads/${thread.id}/worktree/cleanup`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ force: true }),
      });
      assert.equal(forced.status, 200);
      assert.ok(!existsSync(thread.worktree_path));
    });

    await t.test("PR merge with cleanup_worktree blocks before merging when dirty", async () => {
      const thread = await createWorktreeThread(project.id, "merge-agent");
      writeFileSync(
        join(thread.worktree_path, "hello.ts"),
        "export const greeting = 'merge-dirty';\n",
        "utf8",
      );

      const blocked = await fetch(`${baseUrl}/threads/${thread.id}/git/pr/merge`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ method: "squash", cleanup_worktree: true }),
      });
      assert.equal(blocked.status, 409);
      const body = (await blocked.json()) as { code: string; dirty_count: number };
      assert.equal(body.code, "WORKTREE_DIRTY");
      assert.equal(body.dirty_count, 1);
      assert.ok(existsSync(thread.worktree_path), "refused merge keeps the worktree");

      // With force the merge itself runs but fails (gh pinned to a missing
      // binary), and a failed merge must NOT clean the worktree either.
      const forced = await fetch(`${baseUrl}/threads/${thread.id}/git/pr/merge`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ method: "squash", cleanup_worktree: true, force: true }),
      });
      assert.equal(forced.status, 200);
      const merged = (await forced.json()) as { ok: boolean; message: string };
      assert.equal(merged.ok, false);
      assert.match(merged.message, /GitHub CLI|合并 PR 失败/);
      assert.ok(existsSync(thread.worktree_path), "failed merge never cleans the worktree");

      // A dirty worktree must never block merging when no cleanup is requested.
      const mergeOnly = await fetch(`${baseUrl}/threads/${thread.id}/git/pr/merge`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ method: "squash" }),
      });
      assert.equal(mergeOnly.status, 200);
      const mergeOnlyBody = (await mergeOnly.json()) as { ok: boolean };
      assert.equal(mergeOnlyBody.ok, false);
      assert.ok(existsSync(thread.worktree_path));

      const forcedCleanup = await fetch(`${baseUrl}/threads/${thread.id}/worktree/cleanup`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ force: true }),
      });
      assert.equal(forcedCleanup.status, 200);
    });
  } finally {
    if (prevGhPath === undefined) delete process.env.GH_PATH;
    else process.env.GH_PATH = prevGhPath;
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
