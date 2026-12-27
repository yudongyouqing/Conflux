import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeDb } from "./helpers.js";
import {
  clearIsGitRepoCache,
  createInvisibleCheckpoint,
  deleteThreadCheckpoints,
  getGitDiff,
  getGitStatus,
  isGitRepo,
  resolveGitBinary,
  stageGitHunk,
} from "../core/git-worktree.js";
import { antigravityAdapter } from "../core/managed-acp/adapter.js";
import { ThreadManager, setThreadManager } from "../core/threads/executor.js";
import { getThread, listThreadRuns } from "../core/threads/store.js";

const ACP_SHIM = fileURLToPath(new URL("./managed-acp-shim.cjs", import.meta.url));

function makeTempGitRepo(prefix: string): { repoDir: string; cleanup: () => void } {
  const repoDir = mkdtempSync(join(tmpdir(), prefix));
  const gitBin = resolveGitBinary();
  const run = (args: string[]) =>
    execFileSync(gitBin, args, {
      cwd: repoDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  run(["init", "-b", "main"]);
  run(["config", "user.name", "Conflux Test"]);
  run(["config", "user.email", "test@conflux.local"]);
  run(["config", "core.autocrlf", "false"]);
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "app.ts"), "export const answer = 42;\n", "utf8");
  run(["add", "-A"]);
  run(["commit", "-m", "initial commit"]);
  return {
    repoDir,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }),
  };
}

test("git status & invisible checkpoints await subprocesses without blocking the event loop (#621 F2-03/F6-03)", async () => {
  const { repoDir, cleanup } = makeTempGitRepo("conflux-git-async-");
  try {
    // A 10ms timer must fire while getGitStatus is still awaiting its real
    // subprocesses. The old execFileSync implementation froze the whole event
    // loop, so the operation would have completed before the timer ran.
    let statusDone = false;
    const statusOp = getGitStatus(repoDir).then((status) => {
      statusDone = true;
      return status;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(statusDone, false, "getGitStatus must not finish (or block) before the 10ms timer fires");
    const status = await statusOp;
    assert.equal(status.is_git_repo, true);
    assert.equal(status.branch, "main");

    writeFileSync(join(repoDir, "dirty.ts"), "export const x = 1;\n", "utf8");
    let checkpointDone = false;
    const checkpointOp = createInvisibleCheckpoint(repoDir, "thr-async-noblock", 1).then((snap) => {
      checkpointDone = true;
      return snap;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(checkpointDone, false, "createInvisibleCheckpoint must not block the event loop");
    const snap = await checkpointOp;
    assert.ok(snap, "async checkpoint still produces a snapshot");
    assert.match(snap.refName, /^refs\/conflux\/checkpoints\/thr-async-noblock\/1$/);
    // The user-visible git state stays untouched by the snapshot.
    assert.equal((await getGitStatus(repoDir)).dirty, true);
    assert.equal(await deleteThreadCheckpoints(repoDir, "thr-async-noblock"), 1);
  } finally {
    cleanup();
  }
});

test("stageGitHunk pipes stdin patches end-to-end and survives fast-exit apply failures", async () => {
  const { repoDir, cleanup } = makeTempGitRepo("conflux-git-stdin-");
  try {
    writeFileSync(join(repoDir, "src", "app.ts"), "export const answer = 43;\n", "utf8");
    const diff = (await getGitDiff(repoDir, "src/app.ts")).diff;
    assert.match(diff, /@@/, "fixture must produce a real hunk");

    const staged = await stageGitHunk(repoDir, diff, false);
    assert.equal(staged.ok, true, staged.message ?? "stdin-piped hunk must apply");
    assert.equal(staged.status?.files.find((f) => f.path === "src/app.ts")?.staged, true);

    // Applying the very same patch again makes `git apply --cached` exit
    // nonzero before consuming the remaining stdin bytes — the pipe's EPIPE
    // must be swallowed and surface as a clean ok:false result.
    const duplicate = await stageGitHunk(repoDir, diff, false);
    assert.equal(duplicate.ok, false, "already-applied patch must fail cleanly, not crash");

    const unstaged = await stageGitHunk(repoDir, diff, true);
    assert.equal(unstaged.ok, true, unstaged.message ?? "unstage must apply the reverse patch");
    assert.equal(unstaged.status?.files.find((f) => f.path === "src/app.ts")?.staged, false);
  } finally {
    cleanup();
  }
});

test("isGitRepo TTL cache reflects git init and .git deletion without stale answers (#621 F6-03)", async () => {
  clearIsGitRepoCache();
  const dir = mkdtempSync(join(tmpdir(), "conflux-git-cache-"));
  const gitBin = resolveGitBinary();
  try {
    assert.equal(await isGitRepo(dir), false, "plain directory is not a repo");

    // `git init` right after the negative check must be observed immediately.
    execFileSync(gitBin, ["init", "-b", "main"], {
      cwd: dir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(await isGitRepo(dir), true, "no stale false after git init");

    // Deleting .git right after the positive check must be observed immediately.
    rmSync(join(dir, ".git"), { recursive: true, force: true });
    assert.equal(await isGitRepo(dir), false, "no stale true after .git deletion");
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("stopThread during the in-flight pre-turn checkpoint settles the run and never starts the turn (#621 F2-03)", async () => {
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeTempGitRepo("conflux-pump-race-");
  // startTurn must never be reached: it parks forever and records the call.
  let startTurnCalls = 0;
  const manager = new ThreadManager(db, {
    adapters: {
      antigravity: {
        ...antigravityAdapter,
        startTurn: async () => {
          startTurnCalls++;
          await new Promise<string>(() => {});
          return "turn-never";
        },
      },
    },
    resolveLaunch: (_runtime, spec) => ({
      executable: ACP_SHIM,
      args: [],
      cwd: spec.workdir,
      env: { ...process.env },
    }),
    rpcOptions: { requestTimeoutMs: 5000 },
  });
  setThreadManager(manager);
  try {
    const thread = await manager.createAndStartThread({
      runtime: "antigravity",
      name: "checkpoint-race",
      workdir: dir,
    });

    // The enqueue reaches pump synchronously: the run is claimed and the
    // checkpoint subprocess is in flight before this expression yields, so
    // stopThread below deterministically lands mid-checkpoint.
    const enqueueDone = manager.enqueuePrompt(thread.id, { prompt: "race the checkpoint" });
    await manager.stopThread(thread.id);

    // Awaiting the enqueue waits for pump to run its post-checkpoint detach
    // handling to completion (it resolves exactly when pump returns), so the
    // assertions below inspect the guard's finished work — no timing sleep.
    await enqueueDone;

    const run = listThreadRuns(db, thread.id, 5)[0];
    assert.ok(run, "claimed run row exists");
    assert.equal(run.state, "interrupted", "claimed run settles as interrupted");
    assert.equal(run.error_code, "stopped by user");
    assert.equal(run.checkpoint_id, null, "no checkpoint row is recorded for the abandoned turn");
    assert.equal(getThread(db, thread.id)!.state, "stopped");
    assert.equal(startTurnCalls, 0, "the turn must never be submitted on the dead connection");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});
