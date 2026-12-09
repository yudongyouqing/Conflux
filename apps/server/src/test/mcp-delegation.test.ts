import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { makeDb } from "./helpers.js";
import { openDb, SCHEMA_VERSION, stopWalCheckpoint } from "../core/db.js";
import { resolveGitBinary } from "../core/git-worktree.js";
import { ThreadManager, setThreadManager } from "../core/threads/executor.js";
import { getThread, heartbeatThread, insertThread, insertDelegation } from "../core/threads/store.js";
import { buildGraph } from "../core/graph.js";
import {
  cancelDelegation,
  delegateTask,
  getDelegationResult,
  type DelegateTaskImmediateResult,
  type DelegateTaskWaitResult,
} from "../core/delegation.js";
import { createMcpServer } from "../mcp/server.js";
import { startHttpServer } from "../http/server.js";

const CLAUDE_SHIM = fileURLToPath(new URL("./managed-claude-shim.cjs", import.meta.url));

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function makeTempGitRepo(): { repoDir: string; cleanup: () => void } {
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-delegation-git-"));
  const gitBin = resolveGitBinary();
  const git = (args: string[]) =>
    execFileSync(gitBin, args, {
      cwd: repoDir,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Conflux Test"]);
  git(["config", "user.email", "test@conflux.local"]);
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "auth.ts"), "export const leeway = 0;\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-m", "initial commit"]);
  return {
    repoDir,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }),
  };
}

function makeTestManager(db: ReturnType<typeof makeDb>["db"]) {
  const manager = new ThreadManager(db, {
    resolveLaunch: (_runtime, spec, opts) => ({
      executable: CLAUDE_SHIM,
      args: opts?.resumeThreadId ? ["--resume", opts.resumeThreadId] : [],
      cwd: spec.workdir,
      env: { ...process.env },
    }),
    rpcOptions: { requestTimeoutMs: 8000 },
  });
  setThreadManager(manager);
  return manager;
}

function insertCaller(db: ReturnType<typeof makeDb>["db"], id: string, workdir: string) {
  const caller = insertThread(db, {
    id,
    project_id: null,
    name: `编排器-${id}`,
    kind: "external",
    runtime: "claude",
    host: "orchestrator-host",
    workdir,
  });
  heartbeatThread(db, caller.id);
  return caller;
}

function runStateOf(db: ReturnType<typeof makeDb>["db"], runId: number | null): string | undefined {
  if (runId === null) return undefined;
  const run = db.prepare(`SELECT state FROM thread_runs WHERE id = ?`).get(runId) as
    | { state: string }
    | undefined;
  return run?.state;
}

test("delegate_task implement (direct) returns diff + guardrails, records graph dataflow, keeps tree uncommitted", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  try {
    const caller = insertCaller(db, "orch-impl", repoDir);

    const res = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      brief: "[WRITE_FILE]src/leeway.ts::export const leeway = 30;\n",
      wait_seconds: 15,
    })) as DelegateTaskWaitResult;
    assert.equal(res.timed_out, false);
    assert.equal(res.status, "completed");
    assert.equal(res.mode, "implement");
    assert.equal(res.use_worktree, false);
    assert.equal(res.parent_thread_id, caller.id);
    assert.equal(res.final_message, "wrote:src/leeway.ts");
    assert.deepEqual(res.touched_files, ["src/leeway.ts"]);
    assert.ok(res.diff_stat?.includes("1 files changed"));
    assert.match(res.diff ?? "", /diff --git/);
    assert.match(res.diff ?? "", /leeway = 30/);
    assert.equal(res.read_only_violation, false);

    // Worker provenance: delegated origin + parent link on the thread row.
    const worker = getThread(db, res.thread_id)!;
    assert.equal(worker.origin, "delegated");
    assert.equal(worker.parent_thread_id, caller.id);
    assert.equal(worker.kind, "managed");

    // Guardrail injection: the enqueued prompt forbids commit/push/reset and
    // asks the worker to leave edits uncommitted for orchestrator review.
    const promptRow = db
      .prepare(`SELECT payload_json FROM thread_events WHERE run_id = ? AND type = 'user'`)
      .get(res.run_id) as { payload_json: string };
    const prompt = String(JSON.parse(promptRow.payload_json).text);
    assert.match(prompt, /<delegation_guardrails>/);
    assert.match(prompt, /git commit/);
    assert.match(prompt, /git push/);
    assert.match(prompt, /git reset --hard/);
    assert.match(prompt, /未提交/);

    // Nothing landed: HEAD stays at the single initial commit (no worker commit).
    const logCount = execFileSync(resolveGitBinary(), ["rev-list", "--count", "HEAD"], {
      cwd: repoDir,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    assert.equal(logCount, "1");

    // Graph immediately visualizes orchestrator -> worker dataflow.
    const graph = buildGraph(db);
    assert.ok(graph.nodes.some((n) => n.id === caller.id), "parent node present");
    const childNode = graph.nodes.find((n) => n.id === res.thread_id);
    assert.ok(childNode, "delegated child node present");
    assert.equal(childNode?.origin, "delegated");
    assert.equal(childNode?.parent_thread_id, caller.id);
    assert.ok(
      graph.edges.some((e) => e.from === caller.id && e.to === res.thread_id),
      "parent -> worker edge present",
    );

    // Linked graph message flipped to replied on completion.
    const msg = db
      .prepare(`SELECT status, reply FROM messages WHERE id = ?`)
      .get(res.message_id) as { status: string; reply: string | null };
    assert.equal(msg.status, "replied");
    assert.match(msg.reply ?? "", /wrote:src\/leeway\.ts/);
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("delegate_task implement with use_worktree isolates into .conflux-worktrees and reports the branch", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  try {
    const caller = insertCaller(db, "orch-wt", repoDir);
    const res = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      brief: "[WRITE_FILE]src/isolated.ts::isolated-change\n",
      use_worktree: true,
      wait_seconds: 15,
    })) as DelegateTaskWaitResult;
    assert.equal(res.status, "completed");
    assert.ok(res.worktree_path?.includes(".conflux-worktrees"), "worker lives in a worktree");
    assert.ok(res.worktree_branch?.startsWith("conflux/"));
    // The diff is computed inside the isolated worktree, not the main checkout.
    assert.match(res.diff ?? "", /isolated-change/);
    assert.equal(
      readFileSync(join(repoDir, "src", "auth.ts"), "utf8"),
      "export const leeway = 0;\n",
      "main checkout untouched",
    );
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("approval_mode inherits the caller thread and an explicit ask/auto override wins", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  try {
    const caller = insertCaller(db, "orch-approval", repoDir);
    // Caller in auto -> fresh workers inherit auto.
    db.prepare(`UPDATE agent_threads SET approval_mode = 'auto' WHERE id = ?`).run(caller.id);
    const inherited = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      mode: "read_only",
      brief: "audit: nothing to change",
      wait_seconds: 15,
    })) as DelegateTaskWaitResult;
    assert.equal(getThread(db, inherited.thread_id)!.approval_mode, "auto");
    assert.equal(inherited.approval_mode, "auto");

    // Explicit ask overrides even though the caller is auto.
    const overridden = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      mode: "read_only",
      approval_mode: "ask",
      brief: "audit: also nothing to change",
      wait_seconds: 15,
    })) as DelegateTaskWaitResult;
    assert.equal(getThread(db, overridden.thread_id)!.approval_mode, "ask");
    assert.equal(overridden.approval_mode, "ask");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("delta rework via thread_id reuses the worker thread and mints a new run_id", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  try {
    const caller = insertCaller(db, "orch-rework", repoDir);
    const first = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      brief: "[WRITE_FILE]src/one.ts::one\n",
      wait_seconds: 15,
    })) as DelegateTaskWaitResult;
    const second = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      thread_id: first.thread_id,
      brief: "[WRITE_FILE]src/two.ts::two\n",
      wait_seconds: 15,
    })) as DelegateTaskWaitResult;
    assert.equal(second.thread_id, first.thread_id, "same worker thread reused");
    assert.notEqual(second.run_id, first.run_id, "delta rework mints a new run");
    assert.equal(second.status, "completed");
    const detail = getDelegationResult(db, manager, {
      thread_id: second.thread_id,
      run_id: second.run_id!,
    });
    assert.equal(detail.status, "completed");
    assert.deepEqual(detail.touched_files.slice().sort(), ["src/one.ts", "src/two.ts"]);
    // include_diff: false keeps the payload light while files still list.
    const noDiff = getDelegationResult(db, manager, {
      thread_id: second.thread_id,
      run_id: second.run_id!,
      include_diff: false,
    });
    assert.equal(noDiff.diff, null);
    assert.equal(noDiff.diff_truncated, false);
    assert.deepEqual(noDiff.touched_files.slice().sort(), ["src/one.ts", "src/two.ts"]);
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("wait_seconds expiry returns timed_out with a live running status instead of blocking", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  try {
    const caller = insertCaller(db, "orch-timeout", repoDir);
    const res = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      brief: "[WAIT_MS]4000",
      mode: "read_only",
      wait_seconds: 1,
    })) as DelegateTaskWaitResult;
    assert.equal(res.timed_out, true);
    assert.equal(res.status, "running");

    // The worker keeps running in the background; a later poll sees completion.
    await waitFor(
      () => (runStateOf(db, res.run_id) === "completed" ? true : undefined),
      "background delegation finishes after wait expiry",
      15_000,
    );
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("non-git cwd works gracefully for implement (no diff) and read_only (fs-manifest violations)", async () => {
  const { db, cleanup } = makeDb();
  const plainDir = mkdtempSync(join(tmpdir(), "conflux-delegation-plain-"));
  const manager = makeTestManager(db);
  try {
    const caller = insertCaller(db, "orch-plain", plainDir);
    mkdirSync(join(plainDir, "notes"), { recursive: true });
    writeFileSync(join(plainDir, "notes", "a.md"), "notes\n", "utf8");

    // Implement mode on a plain directory: completes, empty git-shaped fields.
    const impl = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: plainDir,
      brief: "look around, no markers",
      wait_seconds: 15,
    })) as DelegateTaskWaitResult;
    assert.equal(impl.status, "completed");
    assert.deepEqual(impl.touched_files, []);
    assert.equal(impl.diff, null);
    assert.equal(impl.diff_stat, null);

    // Read-only audit on the plain directory stays clean when nothing moves.
    const clean = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: plainDir,
      mode: "read_only",
      brief: "audit plain dir",
      wait_seconds: 15,
    })) as DelegateTaskWaitResult;
    assert.equal(clean.status, "completed");
    assert.equal(clean.read_only_violation, false);
    assert.deepEqual(clean.unexpected_files, []);

    // Mutating during the run is caught by the mtime+size manifest.
    const dirty = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: plainDir,
      mode: "read_only",
      brief: "[WAIT_MS]1200",
    })) as DelegateTaskImmediateResult;
    await waitFor(
      () => (runStateOf(db, dirty.run_id) === "running" ? true : undefined),
      "plain-dir worker running",
    );
    writeFileSync(join(plainDir, "notes", "a.md"), "tampered\n", "utf8");
    writeFileSync(join(plainDir, "rogue.txt"), "rogue\n", "utf8");
    await waitFor(
      () => (runStateOf(db, dirty.run_id) === "completed" ? true : undefined),
      "plain-dir worker finished",
    );
    const verdict = getDelegationResult(db, manager, {
      thread_id: dirty.thread_id,
      run_id: dirty.run_id!,
    });
    assert.equal(verdict.read_only_violation, true);
    assert.ok(verdict.unexpected_files.includes("notes/a.md"), "edited file flagged (posix rel path)");
    assert.ok(verdict.unexpected_files.includes("rogue.txt"), "new file flagged");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    rmSync(plainDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("cancelling a queued run only aborts that run and lets the active sibling finish", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  try {
    const caller = insertCaller(db, "orch-queued", repoDir);
    const active = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      brief: "[WAIT_MS]4000",
      mode: "read_only",
    })) as DelegateTaskImmediateResult;
    await waitFor(
      () => (runStateOf(db, active.run_id) === "running" ? true : undefined),
      "first run active",
    );

    // Second delegation to the same worker queues behind the active turn.
    const queued = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      thread_id: active.thread_id,
      mode: "read_only",
      brief: "queued audit",
    })) as DelegateTaskImmediateResult;
    assert.equal(runStateOf(db, queued.run_id), "queued");
    assert.equal(queued.thread_id, active.thread_id);

    const cancelled = await cancelDelegation(db, manager, {
      thread_id: queued.thread_id,
      run_id: queued.run_id!,
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.status, "cancelled");

    // The queued run is interrupted...
    await waitFor(
      () => (runStateOf(db, queued.run_id) === "interrupted" ? true : undefined),
      "queued run marked interrupted",
    );
    // ...while the ACTIVE sibling was never killed and completes on its own.
    await waitFor(
      () => (runStateOf(db, active.run_id) === "completed" ? true : undefined),
      "active sibling run still completes",
      15_000,
    );
    assert.equal(manager.isLive(active.thread_id), true, "worker stays alive for its active turn");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("read_only delegation shares cwd with a live orchestrator, stays clean, and flags real mutations", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  try {
    // A live orchestrator holds the single-writer lock on repoDir.
    const orchestrator = await manager.createAndStartThread({
      runtime: "claude",
      workdir: repoDir,
      name: "orchestrator-live",
    });

    // Implement delegation (no worktree) is still refused: single-writer holds.
    const caller = insertCaller(db, "orch-ro", repoDir);
    await assert.rejects(
      () =>
        delegateTask(db, manager, caller.id, {
          runtime: "claude",
          cwd: repoDir,
          brief: "should be refused",
        }),
      /目录写锁冲突/,
    );

    // Pre-dirty a tracked file so the baseline must tolerate existing dirt.
    writeFileSync(join(repoDir, "src", "auth.ts"), "export const leeway = 10;\n", "utf8");

    // Read-only audit worker shares the SAME cwd without touching the lock.
    const clean = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      mode: "read_only",
      brief: "audit only, no markers",
      wait_seconds: 15,
    })) as DelegateTaskWaitResult;
    assert.equal(clean.status, "completed");
    assert.equal(clean.read_only_violation, false);
    assert.deepEqual(clean.unexpected_files, []);
    assert.deepEqual(clean.touched_files, ["src/auth.ts"], "pre-existing dirt is still reported");

    // A worker that mutates during the run is caught: edited + brand new file.
    const dirty = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      mode: "read_only",
      brief: "[WAIT_MS]1200",
    })) as DelegateTaskImmediateResult;
    await waitFor(
      () => (runStateOf(db, dirty.run_id) === "running" ? true : undefined),
      "read-only worker running",
    );
    writeFileSync(join(repoDir, "src", "auth.ts"), "export const leeway = 99;\n", "utf8");
    writeFileSync(join(repoDir, "rogue.txt"), "worker wrote me\n", "utf8");
    await waitFor(
      () => (runStateOf(db, dirty.run_id) === "completed" ? true : undefined),
      "read-only worker finished",
    );

    const verdict = getDelegationResult(db, manager, {
      thread_id: dirty.thread_id,
      run_id: dirty.run_id!,
    });
    assert.equal(verdict.status, "completed");
    assert.equal(verdict.read_only_violation, true);
    assert.ok(verdict.unexpected_files.includes("src/auth.ts"), "edited file flagged");
    assert.ok(verdict.unexpected_files.includes("rogue.txt"), "new file flagged");

    // The orchestrator kept its lock the whole time (still live in repoDir).
    assert.equal(manager.isLive(orchestrator.id), true);
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("cancel_delegation aborts an active run, reports cancelled, preserves the working tree", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  try {
    const caller = insertCaller(db, "orch-cancel", repoDir);
    writeFileSync(join(repoDir, "keep.txt"), "pre-existing\n", "utf8");

    const started = (await delegateTask(db, manager, caller.id, {
      runtime: "claude",
      cwd: repoDir,
      brief: "[WAIT_MS]20000",
    })) as DelegateTaskImmediateResult;
    await waitFor(
      () => (runStateOf(db, started.run_id) === "running" ? true : undefined),
      "cancel target running",
    );

    const cancelled = await cancelDelegation(db, manager, {
      thread_id: started.thread_id,
      run_id: started.run_id!,
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.status, "cancelled");
    assert.equal(cancelled.worktree_preserved, true);

    await waitFor(
      () => (runStateOf(db, started.run_id) === "interrupted" ? true : undefined),
      "run marked interrupted",
    );

    const after = getDelegationResult(db, manager, {
      thread_id: started.thread_id,
      run_id: started.run_id!,
    });
    assert.equal(after.status, "cancelled");

    // Nothing is reverted or deleted by cancellation.
    assert.equal(readFileSync(join(repoDir, "keep.txt"), "utf8"), "pre-existing\n");
    const row = db
      .prepare(`SELECT status FROM delegations WHERE thread_id = ? ORDER BY id DESC LIMIT 1`)
      .get(started.thread_id) as { status: string };
    assert.equal(row.status, "cancelled");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("direct createMcpServer (in-memory transport) registers and executes all 3 delegation tools", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  try {
    const caller = insertCaller(db, "orch-direct-mcp", repoDir);
    const server = createMcpServer(db, caller.id, {}, { threadManager: manager });
    const client = new Client({ name: "delegation-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    const tools = await client.listTools();
    const names = tools.tools.map((t) => t.name);
    for (const expected of ["delegate_task", "get_delegation_result", "cancel_delegation"]) {
      assert.ok(names.includes(expected), `missing delegation tool ${expected}`);
    }
    // Golden mesh tools stay registered alongside.
    for (const expected of [
      "list_peers",
      "ask_peer",
      "check_inbox",
      "reply_peer",
      "register_peer",
      "read_mica_snapshot",
    ]) {
      assert.ok(names.includes(expected), `missing golden tool ${expected}`);
    }

    const delegated = await client.callTool({
      name: "delegate_task",
      arguments: {
        runtime: "claude",
        cwd: repoDir,
        brief: "[WRITE_FILE]via-mcp.ts::from-direct-mcp\n",
        wait_seconds: 20,
      },
    });
    assert.equal(delegated.isError, undefined);
    const delegatedPayload = JSON.parse((delegated.content as Array<{ text: string }>)[0].text) as {
      thread_id: string;
      run_id: number;
      status: string;
      timed_out: boolean;
    };
    assert.equal(delegatedPayload.status, "completed");
    assert.equal(delegatedPayload.timed_out, false);

    const inspected = await client.callTool({
      name: "get_delegation_result",
      arguments: { thread_id: delegatedPayload.thread_id, run_id: delegatedPayload.run_id },
    });
    const inspectedPayload = JSON.parse((inspected.content as Array<{ text: string }>)[0].text) as {
      status: string;
      touched_files: string[];
      diff: string | null;
    };
    assert.equal(inspectedPayload.status, "completed");
    assert.deepEqual(inspectedPayload.touched_files, ["via-mcp.ts"]);

    const slow = await client.callTool({
      name: "delegate_task",
      arguments: {
        runtime: "claude",
        cwd: repoDir,
        brief: "[WAIT_MS]20000",
        mode: "read_only",
      },
    });
    const slowPayload = JSON.parse((slow.content as Array<{ text: string }>)[0].text) as {
      thread_id: string;
      run_id: number;
    };
    await waitFor(
      () => (runStateOf(db, slowPayload.run_id) === "running" ? true : undefined),
      "mcp slow worker running",
    );
    const cancelled = await client.callTool({
      name: "cancel_delegation",
      arguments: { thread_id: slowPayload.thread_id, run_id: slowPayload.run_id },
    });
    const cancelledPayload = JSON.parse((cancelled.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      status: string;
      worktree_preserved: boolean;
    };
    assert.equal(cancelledPayload.ok, true);
    assert.equal(cancelledPayload.status, "cancelled");
    assert.equal(cancelledPayload.worktree_preserved, true);

    await client.close();
    await server.close();
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("Streamable HTTP /mcp exposes and executes the delegation tools on the owning ThreadManager", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-delegation-http-"));
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const srv = createServer();
  const port = await new Promise<number>((resolvePort, reject) => {
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const p = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(p)));
    });
    srv.on("error", reject);
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: {
      resolveLaunch: (_runtime, spec, opts) => ({
        executable: CLAUDE_SHIM,
        args: opts?.resumeThreadId ? ["--resume", opts.resumeThreadId] : [],
        cwd: spec.workdir,
        env: { ...process.env },
      }),
      rpcOptions: { requestTimeoutMs: 8000 },
    },
  });
  try {
    const initRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Conflux-Session-Id": "orch-http",
        "X-Conflux-Host": "orchestrator-host",
        "X-Conflux-Cwd": repoDir,
        "X-Conflux-Name": encodeURIComponent("HTTP 编排器"),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "delegation-http-test", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const mcpSessionId = initRes.headers.get("mcp-session-id");
    assert.ok(mcpSessionId, "streamable http mcp must return a session id");

    // The streamable transport may answer with plain JSON or an SSE stream
    // (event: message + data: <json> lines); accept both shapes.
    const parseMcpHttpBody = (text: string): { result?: unknown; error?: unknown } => {
      if (text.trim().startsWith("{")) return JSON.parse(text) as { result?: unknown; error?: unknown };
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("data:")) continue;
        const payload = JSON.parse(line.slice(5).trim()) as { result?: unknown; error?: unknown };
        if (payload && (payload.result !== undefined || payload.error !== undefined)) return payload;
      }
      throw new Error(`no json-rpc payload in response: ${text.slice(0, 200)}`);
    };

    const post = async (id: number, method: string, params: unknown) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "mcp-session-id": mcpSessionId!,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
      assert.equal(res.status, 200);
      return parseMcpHttpBody(await res.text()) as {
        result?: { content?: Array<{ text: string }>; isError?: boolean };
      };
    };

    const listed = (await post(2, "tools/list", {})) as {
      result?: { tools?: Array<{ name?: string }> };
    };
    const toolNames = (listed.result?.tools ?? []).map((t) => t.name ?? "").join("\n");
    for (const expected of ["delegate_task", "get_delegation_result", "cancel_delegation"]) {
      assert.ok(toolNames.includes(expected), `http mcp missing tool ${expected}`);
    }

    const delegated = await post(3, "tools/call", {
      name: "delegate_task",
      arguments: {
        runtime: "claude",
        cwd: repoDir,
        brief: "[WRITE_FILE]via-http.ts::from-http-mcp\n",
        wait_seconds: 20,
      },
    });
    assert.equal(delegated.result?.isError, undefined);
    const delegatedPayload = JSON.parse(delegated.result!.content![0].text) as {
      thread_id: string;
      run_id: number;
      status: string;
      timed_out: boolean;
    };
    assert.equal(delegatedPayload.status, "completed");
    assert.equal(delegatedPayload.timed_out, false);

    const inspected = await post(4, "tools/call", {
      name: "get_delegation_result",
      arguments: { thread_id: delegatedPayload.thread_id, run_id: delegatedPayload.run_id },
    });
    const inspectedPayload = JSON.parse(inspected.result!.content![0].text) as {
      status: string;
      touched_files: string[];
      parent_thread_id: string;
    };
    assert.equal(inspectedPayload.status, "completed");
    assert.deepEqual(inspectedPayload.touched_files, ["via-http.ts"]);
    assert.equal(inspectedPayload.parent_thread_id, "orch-http");
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    cleanupGit();
  }
});

test("legacy databases migrate cleanly to the new schema version with the delegations table", () => {
  const { db, dataDir, cleanup } = makeDb();
  const dbPath = join(dataDir, "conflux-v2.db");
  try {
    // Rewind to the previous schema version and drop the new table, emulating
    // a database written by the prior release.
    db.pragma(`user_version = ${SCHEMA_VERSION - 1}`);
    db.exec(`DROP TABLE delegations`);
    assert.equal(db.pragma("user_version", { simple: true }), SCHEMA_VERSION - 1);
    db.close();

    const reopened = openDb({ dataDir, dbPath, scope: "global" });
    try {
      assert.equal(reopened.pragma("user_version", { simple: true }), SCHEMA_VERSION);
      const table = reopened
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'delegations'`)
        .get() as { name: string } | undefined;
      assert.ok(table, "delegations table recreated on migration");
      const idx = reopened
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_delegations_thread_run'`,
        )
        .get() as { name: string } | undefined;
      assert.ok(idx, "thread/run index present");

      // The migrated table accepts real rows (FK-valid thread + delegation).
      const migThread = insertThread(reopened, {
        id: "mig-thread",
        project_id: null,
        name: "Migration worker",
        kind: "managed",
        runtime: "claude",
        workdir: dataDir,
      });
      insertDelegation(reopened, {
        thread_id: migThread.id,
        run_id: null,
        parent_thread_id: "mig-parent",
        runtime: "claude",
        cwd: dataDir,
        mode: "read_only",
        approval_mode: "ask",
        use_worktree: false,
        brief: "mig brief",
      });
      const count = reopened.prepare(`SELECT COUNT(*) AS n FROM delegations`).get() as { n: number };
      assert.equal(count.n, 1);
    } finally {
      stopWalCheckpoint(reopened);
      reopened.close();
    }
  } finally {
    cleanup();
  }
});

test("reusing a direct-mode read_only worker as implement enforces single-writer lock and preserves per-run approval_mode", async () => {
  const { db, cleanup } = makeDb();
  const { repoDir, cleanup: cleanupGit } = makeTempGitRepo();
  const manager = makeTestManager(db);
  setThreadManager(manager);
  try {
    const parent = await manager.createAndStartThread({
      runtime: "claude",
      workdir: repoDir,
      name: "Live Orchestrator",
      approval_mode: "ask",
    });
    // 1. read_only worker shares cwd cleanly with live orchestrator (inherits approval_mode=ask).
    const ro = (await delegateTask(db, manager, parent.id, {
      runtime: "claude",
      cwd: repoDir,
      brief: "只读检查接口",
      mode: "read_only",
      wait_seconds: 15,
    })) as { thread_id: string; run_id: number; approval_mode: string };
    assert.equal(ro.approval_mode, "ask");

    // 2. Trying to flip the same direct-mode worker to implement while parent is live MUST fail single-writer lock.
    await assert.rejects(
      () =>
        delegateTask(db, manager, parent.id, {
          runtime: "claude",
          cwd: repoDir,
          thread_id: ro.thread_id,
          brief: "切到写模式改文件",
          mode: "implement",
        }),
      /目录写锁冲突|already|lock|占用/i,
    );

    // 3. Reusing the worker with approval_mode=auto in read_only succeeds, while old run still reports approval_mode=ask.
    const ro2 = (await delegateTask(db, manager, parent.id, {
      runtime: "claude",
      cwd: repoDir,
      thread_id: ro.thread_id,
      brief: "继续只读检查",
      mode: "read_only",
      approval_mode: "auto",
      wait_seconds: 15,
    })) as { run_id: number; approval_mode: string };
    assert.equal(ro2.approval_mode, "auto");

    const oldRunResult = getDelegationResult(db, manager, {
      thread_id: ro.thread_id,
      run_id: ro.run_id,
      include_diff: false,
    });
    assert.equal(oldRunResult.approval_mode, "ask");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});
