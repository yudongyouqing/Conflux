import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WEB_CONSOLE_ID } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { resolveGitBinary } from "../core/git-worktree.js";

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

function makeGitRepo(prefix: string): { repoDir: string; cleanup: () => void } {
  const repoDir = mkdtempSync(join(tmpdir(), prefix));
  const gitBin = resolveGitBinary();
  const git = (args: string[]) =>
    execFileSync(gitBin, args, { cwd: repoDir, encoding: "utf8", windowsHide: true });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@local"]);
  git(["config", "core.autocrlf", "false"]);
  writeFileSync(join(repoDir, "README.md"), "# Demo\ninitial line\n", "utf8");
  writeFileSync(join(repoDir, "src-app.ts"), "export const answer = 42;\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-m", "init"]);
  return {
    repoDir,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }),
  };
}

interface HttpThread {
  id: string;
  runtime: string;
  state: string;
  workdir: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  base_branch: string | null;
  model: string | null;
  provider_thread_id: string | null;
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    assert.ok(Date.now() < deadline, "condition never became true before timeout");
    await new Promise((r) => setTimeout(r, 100));
  }
}

test("pre-first-turn setup & local-to-worktree promotion over HTTP", async (t) => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-pre-turn-data-"));
  const { repoDir, cleanup: cleanupRepo } = makeGitRepo("conflux-pre-turn-repo-");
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
  const git = (args: string[], cwd = repoDir) =>
    execFileSync(resolveGitBinary(), args, { cwd, encoding: "utf8", windowsHide: true });

  const createThread = async (body: Record<string, unknown>): Promise<HttpThread> => {
    const res = await fetch(`${baseUrl}/threads`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ runtime: "antigravity", ...body }),
    });
    assert.equal(res.status, 201);
    const { thread } = (await res.json()) as { thread: HttpThread };
    return thread;
  };
  const patchSetup = (id: string, body: Record<string, unknown>) =>
    fetch(`${baseUrl}/threads/${id}/setup`, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify(body),
    });
  const promote = (id: string, body: Record<string, unknown>) =>
    fetch(`${baseUrl}/threads/${id}/promote-worktree`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify(body),
    });
  const getThread = async (id: string): Promise<HttpThread> => {
    const res = await fetch(`${baseUrl}/threads/${id}`);
    assert.equal(res.status, 200);
    const detail = (await res.json()) as { thread: HttpThread };
    return detail.thread;
  };
  const stopThread = async (id: string) => {
    const res = await fetch(`${baseUrl}/threads/${id}/stop`, { method: "POST" });
    assert.equal(res.status, 200);
  };
  const sendPromptAndSettle = async (id: string, prompt: string) => {
    const res = await fetch(`${baseUrl}/threads/${id}/prompt`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({ prompt }),
    });
    assert.equal(res.status, 200);
    await waitUntil(async () => {
      const detailRes = await fetch(`${baseUrl}/threads/${id}`);
      const detail = (await detailRes.json()) as {
        thread: { state: string };
        runs: Array<{ state: string }>;
      };
      return (
        detail.thread.state !== "running" &&
        detail.thread.state !== "waiting_approval" &&
        detail.runs.length > 0 &&
        ["completed", "failed", "interrupted"].includes(detail.runs[0].state)
      );
    });
  };

  try {
    await t.test("runtime switch resets model and provider session, then workspace mode round-trips", async () => {
      const thread = await createThread({ workdir: repoDir });
      assert.equal(thread.worktree_path, null);
      assert.ok(thread.provider_thread_id, "spawned thread holds a provider session id");

      const modeled = await patchSetup(thread.id, { model: "gemini-2.5-pro" });
      assert.equal(modeled.status, 200);
      assert.equal(((await modeled.json()) as { thread: HttpThread }).thread.model, "gemini-2.5-pro");

      const switched = await patchSetup(thread.id, { runtime: "claude" });
      assert.equal(switched.status, 200);
      const switchedBody = (await switched.json()) as { thread: HttpThread };
      assert.equal(switchedBody.thread.runtime, "claude");
      assert.equal(switchedBody.thread.model, null, "runtime switch resets the stale model");
      assert.equal(switchedBody.thread.provider_thread_id, null, "empty provider session is dropped");
      assert.equal(switchedBody.thread.state, "stopped", "idle live process stopped for respawn");

      const worktreeRes = await patchSetup(thread.id, {
        workspace_mode: "worktree",
        branch_name: "feat/pre-turn",
      });
      assert.equal(worktreeRes.status, 200);
      const worktreeBody = (await worktreeRes.json()) as { thread: HttpThread };
      const wtPath = worktreeBody.thread.worktree_path!;
      assert.ok(existsSync(wtPath), "worktree directory exists on disk");
      assert.equal(worktreeBody.thread.worktree_branch, "feat/pre-turn");
      assert.equal(worktreeBody.thread.base_branch, "main");
      assert.equal(worktreeBody.thread.workdir, wtPath, "workdir moves into the worktree");
      const norm = (p: string) =>
        p.replace(/^\\\\\?\\/, "").replace(/\\/g, "/").toLowerCase();
      assert.ok(
        git(["worktree", "list"])
          .split(/\r?\n/)
          .some((line) => norm(line).includes(norm(realpathSync.native(wtPath)))),
        "worktree registered in git worktree list",
      );

      const back = await patchSetup(thread.id, { workspace_mode: "direct" });
      assert.equal(back.status, 200);
      const backBody = (await back.json()) as { thread: HttpThread };
      assert.equal(backBody.thread.worktree_path, null);
      assert.equal(backBody.thread.worktree_branch, null);
      assert.equal(backBody.thread.workdir, repoDir);
      assert.ok(!existsSync(wtPath), "empty worktree is removed when switching back to direct");
    });

    await t.test("empty or invalid setup payloads are rejected with 400", async () => {
      const thread = await createThread({ workdir: repoDir });
      const empty = await patchSetup(thread.id, {});
      assert.equal(empty.status, 400);
      const badMode = await patchSetup(thread.id, { workspace_mode: "pr" });
      assert.equal(badMode.status, 400);
      const badRuntime = await patchSetup(thread.id, { runtime: "gemini" });
      assert.equal(badRuntime.status, 400);
      const badBranch = await patchSetup(thread.id, {
        workspace_mode: "worktree",
        branch_name: "-x",
      });
      assert.equal(badBranch.status, 400);
      assert.match(((await badBranch.json()) as { message: string }).message, /分支名/);
      await stopThread(thread.id);
    });

    await t.test("non-git directories cannot switch into worktree mode", async () => {
      const nonGitDir = mkdtempSync(join(tmpdir(), "conflux-pre-turn-nogit-"));
      try {
        const thread = await createThread({ workdir: nonGitDir });
        const res = await patchSetup(thread.id, { workspace_mode: "worktree" });
        assert.equal(res.status, 400);
        assert.match(((await res.json()) as { message: string }).message, /不是 Git 仓库/);
        await stopThread(thread.id);
      } finally {
        rmSync(nonGitDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
      }
    });

    await t.test("setup refuses after the first prompt with 409", async () => {
      const thread = await createThread({ workdir: repoDir });
      await sendPromptAndSettle(thread.id, "hello");
      const res = await patchSetup(thread.id, { runtime: "codex" });
      assert.equal(res.status, 409);
      assert.match(((await res.json()) as { message: string }).message, /已发送过消息/);
      await stopThread(thread.id);
    });

    await t.test("worktree -> direct refuses a dirty worktree with structured 409", async () => {
      const thread = await createThread({ workdir: repoDir, use_worktree: true });
      const dirtyPath = join(thread.worktree_path!, "README.md");
      writeFileSync(dirtyPath, "# Demo\ndirty line\n", "utf8");
      const res = await patchSetup(thread.id, { workspace_mode: "direct" });
      assert.equal(res.status, 409);
      const body = (await res.json()) as { code: string; dirty_count: number };
      assert.equal(body.code, "WORKTREE_DIRTY");
      assert.equal(body.dirty_count, 1);
      assert.ok(existsSync(thread.worktree_path!), "dirty worktree survives the refusal");
      assert.equal(readFileSync(dirtyPath, "utf8"), "# Demo\ndirty line\n");

      writeFileSync(dirtyPath, "# Demo\ninitial line\n", "utf8");
      const retry = await patchSetup(thread.id, { workspace_mode: "direct" });
      assert.equal(retry.status, 200);
      assert.ok(!existsSync(thread.worktree_path!));
    });

    await t.test("promote moves a started direct session into an isolated worktree", async () => {
      const thread = await createThread({ workdir: repoDir });
      await sendPromptAndSettle(thread.id, "do some work");
      const before = await getThread(thread.id);
      assert.ok(before.provider_thread_id, "session holds a provider id before promotion");

      const res = await promote(thread.id, { branch_name: "promote/my-branch" });
      assert.equal(res.status, 200);
      const body = (await res.json()) as { thread: HttpThread };
      assert.equal(body.thread.worktree_branch, "promote/my-branch");
      assert.equal(body.thread.worktree_path, body.thread.workdir);
      assert.ok(body.thread.workdir.startsWith(join(repoDir, ".conflux-worktrees")));
      assert.equal(body.thread.provider_thread_id, before.provider_thread_id, "conversation continuity is preserved");
      assert.ok(existsSync(body.thread.worktree_path!));

      const again = await promote(thread.id, {});
      assert.equal(again.status, 409);
      assert.match(((await again.json()) as { message: string }).message, /已在独立 Worktree/);
    });

    await t.test("promote refuses dirty sources without carry_changes and carries them when asked", async () => {
      const thread = await createThread({ workdir: repoDir });
      await sendPromptAndSettle(thread.id, "prepare dirty state");
      writeFileSync(join(repoDir, "README.md"), "# Demo\ncarried edit\n", "utf8");
      writeFileSync(join(repoDir, "notes.txt"), "carried note\n", "utf8");

      const refused = await promote(thread.id, {});
      assert.equal(refused.status, 409);
      assert.match(((await refused.json()) as { message: string }).message, /未提交/);

      const carried = await promote(thread.id, { carry_changes: true });
      assert.equal(carried.status, 200);
      const body = (await carried.json()) as { thread: HttpThread };
      assert.equal(
        readFileSync(join(body.thread.worktree_path!, "README.md"), "utf8"),
        "# Demo\ncarried edit\n",
        "tracked modification lands in the worktree",
      );
      assert.equal(
        readFileSync(join(body.thread.worktree_path!, "notes.txt"), "utf8"),
        "carried note\n",
        "untracked file lands in the worktree",
      );
      assert.equal(
        readFileSync(join(repoDir, "README.md"), "utf8"),
        "# Demo\ncarried edit\n",
        "source tree is never modified",
      );
      assert.match(body.thread.worktree_branch!, /^conflux\//, "branch auto-generated without branch_name");
    });

    await t.test("promote on a non-git directory returns 400", async () => {
      const nonGitDir = mkdtempSync(join(tmpdir(), "conflux-pre-turn-nogit2-"));
      try {
        const thread = await createThread({ workdir: nonGitDir });
        const res = await promote(thread.id, {});
        assert.equal(res.status, 400);
        assert.match(((await res.json()) as { message: string }).message, /不是 Git 仓库/);
        await stopThread(thread.id);
      } finally {
        rmSync(nonGitDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
      }
    });
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    cleanupRepo();
  }
});
