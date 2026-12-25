import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";
import { makeDb } from "./helpers.js";
import { createProject } from "../core/projects.js";
import { resolveGitBinary } from "../core/git-worktree.js";
import { antigravityAdapter } from "../core/managed-acp/adapter.js";
import { ThreadManager, setThreadManager } from "../core/threads/executor.js";
import { getThread, insertThread, listThreadRuns, updateThread } from "../core/threads/store.js";
import { hangupCall, getMessage } from "../core/messages.js";
import {
  broadcastRoom,
  createRoom,
  getRoomTask,
  installRoomOrchestrationHooks,
  listRoomTasks,
  summonRoomAgent,
} from "../core/rooms.js";
import { saveRuntimeSettings } from "../core/runtime-env.js";

const ACP_SHIM = fileURLToPath(new URL("./managed-acp-shim.cjs", import.meta.url));

async function waitFor<T>(fn: () => T | undefined, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function makeGitProject(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "conflux-room-life-git-"));
  const gitBin = resolveGitBinary();
  const run = (args: string[]) =>
    execFileSync(gitBin, args, { cwd: dir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  run(["init", "-b", "main"]);
  run(["config", "user.name", "Test"]);
  run(["config", "user.email", "test@local"]);
  writeFileSync(join(dir, "index.ts"), "export const v = 1;\n", "utf8");
  run(["add", "-A"]);
  run(["commit", "-m", "init"]);
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }),
  };
}

function makeTestManager(
  db: ReturnType<typeof makeDb>["db"],
  opts: { startTurnImpl?: () => Promise<string>; failResumeSpawn?: boolean } = {},
) {
  const manager = new ThreadManager(db, {
    adapters: opts.startTurnImpl
      ? {
          antigravity: {
            ...antigravityAdapter,
            startTurn: opts.startTurnImpl,
          },
        }
      : undefined,
    resolveLaunch: (_runtime, spec, launchOpts) => ({
      // Resume-after-stop is pointed at a nonexistent executable so the
      // auto-resume inside enqueuePrompt fails AFTER askThread already
      // inserted the message row (the orphan-message path, F7-06).
      executable:
        opts.failResumeSpawn === true && launchOpts?.resumeThreadId
          ? join(tmpdir(), "conflux-nonexistent-executable")
          : ACP_SHIM,
      args: [],
      cwd: spec.workdir,
      env: { ...process.env },
    }),
    rpcOptions: { requestTimeoutMs: 5000 },
  });
  setThreadManager(manager);
  installRoomOrchestrationHooks();
  return manager;
}

function runByMessage(db: ReturnType<typeof makeDb>["db"], threadId: string, messageId: number) {
  return listThreadRuns(db, threadId, 30).find((r) => r.message_id === messageId);
}

test("stopThread settles the linked message and room task instead of leaving them pending (#592 F2-01)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db);
  try {
    const proj = await createProject(db, { root_path: dir, name: "StopProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-stoppable",
      runtime: "antigravity",
    });
    const room = createRoom(db, { name: "Stop Room", project_id: proj.id, members: [t.id] });

    const summoned = await summonRoomAgent(db, {
      room_id: room.id,
      executor_thread_id: t.id,
      prompt: "slow:never-finishes",
    });
    await waitFor(
      () => (runByMessage(db, t.id, summoned.message_id)?.state === "running" ? true : undefined),
      "summoned run running",
    );
    const failedTaskEvents: string[] = [];
    const unsubscribe = subscribeLiveEvents((ev) => {
      if (ev.type === "room.task" && ev.room_id === room.id) {
        const task = (ev.payload as { action?: string; task?: { status?: string } }).task;
        if (task?.status === "failed") failedTaskEvents.push(task.status);
      }
    });

    const stopped = await manager.stopThread(t.id);
    assert.equal(stopped.state, "stopped");

    const run = runByMessage(db, t.id, summoned.message_id)!;
    assert.equal(run.state, "interrupted");
    assert.equal(run.error_code, "stopped by user");

    const msg = getMessage(db, summoned.message_id)!;
    assert.equal(msg.status, "replied", "linked message must not stay pending after stop");
    assert.equal(msg.reply, "任务被中断");

    const task = getRoomTask(db, summoned.task.id)!;
    assert.equal(task.status, "failed", "linked room task must not stay pending/running after stop");
    assert.equal(task.summary, "任务被中断");
    assert.ok(failedTaskEvents.length >= 1, "stop settlement emits a room.task failed event");
    unsubscribe();

    // The child's exit after the stop must not double-settle anything.
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(getMessage(db, summoned.message_id)!.reply, "任务被中断");
    assert.equal(getRoomTask(db, summoned.task.id)!.summary, "任务被中断");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("handleChildDeath settles the linked message and room task on unexpected process exit (#592 F2-01)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db);
  try {
    const proj = await createProject(db, { root_path: dir, name: "CrashProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-crashy",
      runtime: "antigravity",
    });
    const room = createRoom(db, { name: "Crash Room", project_id: proj.id, members: [t.id] });

    const summoned = await summonRoomAgent(db, {
      room_id: room.id,
      executor_thread_id: t.id,
      prompt: "slow:crash-mid-flight",
    });
    await waitFor(
      () => (runByMessage(db, t.id, summoned.message_id)?.state === "running" ? true : undefined),
      "summoned run running",
    );

    const pid = getThread(db, t.id)!.pid;
    assert.ok(typeof pid === "number" && pid > 0);
    process.kill(pid);

    await waitFor(
      () => (getThread(db, t.id)?.state === "stopped" ? true : undefined),
      "thread marked stopped after child death",
    );
    assert.equal(manager.isLive(t.id), false);

    const run = await waitFor(
      () => {
        const r = runByMessage(db, t.id, summoned.message_id);
        return r?.state === "unknown" ? r : undefined;
      },
      "run terminalized as unknown",
    );
    assert.equal(run.error_code, "provider process exited unexpectedly");

    const msg = getMessage(db, summoned.message_id)!;
    assert.equal(msg.status, "replied", "linked message must not stay pending after child death");
    assert.equal(msg.reply, "任务失败：provider process exited unexpectedly");

    const task = getRoomTask(db, summoned.task.id)!;
    assert.equal(task.status, "failed", "linked room task must not stay pending/running after child death");
    assert.equal(task.summary, "任务失败：provider process exited unexpectedly");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("pump submission failure settles the linked message and room task (#592 F2-01)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db, {
    startTurnImpl: async () => {
      throw new Error("submit exploded");
    },
  });
  try {
    const proj = await createProject(db, { root_path: dir, name: "SubmitFailProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-submit-fail",
      runtime: "antigravity",
    });
    const room = createRoom(db, { name: "Submit Fail Room", project_id: proj.id, members: [t.id] });

    const summoned = await summonRoomAgent(db, {
      room_id: room.id,
      executor_thread_id: t.id,
      prompt: "anything-at-all",
    });

    const run = await waitFor(
      () => {
        const r = runByMessage(db, t.id, summoned.message_id);
        return r?.state === "failed" ? r : undefined;
      },
      "run failed after submit error",
    );
    assert.ok(run.error_code?.includes("submit exploded"));

    const msg = getMessage(db, summoned.message_id)!;
    assert.equal(msg.status, "replied", "linked message must not stay pending after submit failure");
    assert.equal(msg.reply, "任务失败：submit exploded");

    const task = getRoomTask(db, summoned.task.id)!;
    assert.equal(task.status, "failed", "linked room task must not stay pending after submit failure");
    assert.equal(task.summary, "任务失败：submit exploded");

    // The thread itself survives and goes back to idle.
    assert.equal(getThread(db, t.id)!.state, "idle");
    assert.equal(manager.isLive(t.id), true);
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("summonRoomAgent rejects blank prompts (400) and fails the room task when dispatch is refused (#592 F7-06)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db);
  try {
    const proj = await createProject(db, { root_path: dir, name: "GuardProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-guarded",
      runtime: "antigravity",
    });
    const initiator = insertThread(db, {
      id: "room-initiator",
      project_id: null,
      name: "Initiator Agent",
      kind: "external",
      runtime: "claude",
      workdir: dir,
    });
    const room = createRoom(db, { name: "Guard Room", project_id: proj.id, members: [t.id] });

    await assert.rejects(
      () => summonRoomAgent(db, { room_id: room.id, executor_thread_id: t.id, prompt: "   " }),
      (err: Error & { statusCode?: number }) =>
        err.statusCode === 400 && /prompt is required/.test(err.message),
    );
    assert.equal(listRoomTasks(db, room.id).length, 0, "blank prompt must not create a room task row");

    updateThread(db, t.id, { incoming_call_mode: "dnd" });
    saveRuntimeSettings(db, { pair_cooldown_ms: 0 });
    const failedEvents: number[] = [];
    const unsubscribe = subscribeLiveEvents((ev) => {
      if (ev.type === "room.task" && ev.room_id === room.id) {
        const task = (ev.payload as { task?: { status?: string } }).task;
        if (task?.status === "failed") failedEvents.push(ev.room_id!);
      }
    });

    await assert.rejects(
      () =>
        summonRoomAgent(db, {
          room_id: room.id,
          executor_thread_id: t.id,
          prompt: "被 DND 拒绝的任务",
          initiator_thread_id: initiator.id,
        }),
      (err: Error & { statusCode?: number }) =>
        err.statusCode === 403 && /免打扰/.test(err.message),
    );

    const tasks = listRoomTasks(db, room.id);
    assert.equal(tasks.length, 1, "refused dispatch leaves exactly one task row, marked failed");
    assert.equal(tasks[0]!.status, "failed");
    assert.match(tasks[0]!.summary ?? "", /免打扰/);
    assert.ok(failedEvents.length >= 1, "refused dispatch emits a room.task failed event");
    unsubscribe();
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("hangupCall fails linked room tasks and a later turn completion cannot flip them back (#592 F7-06)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db);
  try {
    const proj = await createProject(db, { root_path: dir, name: "HangupProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-hangup",
      runtime: "antigravity",
    });
    const room = createRoom(db, { name: "Hangup Room", project_id: proj.id, members: [t.id] });

    const summoned = await summonRoomAgent(db, {
      room_id: room.id,
      executor_thread_id: t.id,
      prompt: "slow:finish-after-hangup",
    });
    await waitFor(
      () => (runByMessage(db, t.id, summoned.message_id)?.state === "running" ? true : undefined),
      "summoned run running",
    );

    hangupCall(db, summoned.message_id, "用户手动挂断");
    assert.equal(getMessage(db, summoned.message_id)!.status, "cancelled");

    const task = getRoomTask(db, summoned.task.id)!;
    assert.equal(task.status, "failed", "hung-up call must fail its linked room task");
    assert.match(task.summary ?? "", /呼叫已挂断/);

    // The slow turn finishes ~3s later: its completion must not resurrect the
    // cancelled message or flip the failed task back to done.
    await waitFor(
      () => (runByMessage(db, t.id, summoned.message_id)?.state === "completed" ? true : undefined),
      "late turn completion observed",
      10_000,
    );
    const msgAfter = getMessage(db, summoned.message_id)!;
    assert.equal(msgAfter.status, "cancelled", "late completion must not reply a cancelled message");
    assert.equal(msgAfter.reply, "用户手动挂断");
    const taskAfter = getRoomTask(db, summoned.task.id)!;
    assert.equal(taskAfter.status, "failed", "late completion must not flip the failed task to done");
    assert.match(taskAfter.summary ?? "", /呼叫已挂断/);
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("summonRoomAgent fails the task and cancels the orphaned message when dispatch dies after insert (#592 F7-06)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db, { failResumeSpawn: true });
  try {
    const proj = await createProject(db, { root_path: dir, name: "OrphanProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-orphan",
      runtime: "antigravity",
    });
    const room = createRoom(db, { name: "Orphan Room", project_id: proj.id, members: [t.id] });
    await manager.stopThread(t.id);

    // The message row is inserted, then the auto-resume spawn fails: without
    // the catch-path cleanup both the task and the message would hang forever.
    await assert.rejects(
      () => summonRoomAgent(db, { room_id: room.id, executor_thread_id: t.id, prompt: "注定派发失败" }),
      (err: Error) => /nonexistent-executable|ENOENT|timed out|failed|exited/i.test(err.message),
    );

    const tasks = listRoomTasks(db, room.id);
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0]!.status, "failed");
    assert.match(tasks[0]!.summary ?? "", /任务派发失败/);

    const orphan = db
      .prepare(`SELECT id FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 1`)
      .get(room.id) as { id: number };
    const msg = getMessage(db, orphan.id)!;
    assert.equal(msg.status, "cancelled", "orphaned dispatch message must be cancelled, not pending");
    assert.match(msg.reply ?? "", /任务派发失败/);
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("broadcastRoom isolates failing members and reports dispatched + failed (#592 F7-07)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db);
  try {
    const proj = await createProject(db, { root_path: dir, name: "BroadcastProj" });
    const healthy = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-healthy",
      runtime: "antigravity",
    });
    const dndMember = insertThread(db, {
      id: "broadcast-dnd",
      project_id: null,
      name: "DND Member",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      incoming_call_mode: "dnd",
    });
    const sender = insertThread(db, {
      id: "broadcast-sender",
      project_id: null,
      name: "Broadcast Sender",
      kind: "external",
      runtime: "claude",
      workdir: dir,
    });
    const room = createRoom(db, {
      name: "Broadcast Room",
      project_id: proj.id,
      members: [healthy.id, dndMember.id],
    });
    saveRuntimeSettings(db, { pair_cooldown_ms: 0 });

    await assert.rejects(
      () => broadcastRoom(db, { room_id: room.id, prompt: "  ", sender_thread_id: sender.id }),
      (err: Error & { statusCode?: number }) => err.statusCode === 400,
    );

    const res = await broadcastRoom(db, {
      room_id: room.id,
      prompt: "全员检查依赖",
      sender_thread_id: sender.id,
    });
    assert.equal(res.dispatched.length, 1, "healthy member still receives the broadcast");
    assert.equal(res.dispatched[0]!.thread_id, healthy.id);
    assert.equal(res.failed.length, 1, "DND member is reported, not thrown");
    assert.equal(res.failed[0]!.thread_id, dndMember.id);
    assert.match(res.failed[0]!.error, /免打扰/);

    const tasks = listRoomTasks(db, room.id);
    const dndTask = tasks.find((task) => task.executor_thread_id === dndMember.id)!;
    assert.equal(dndTask.status, "failed", "DND member's task row is marked failed");
    assert.match(dndTask.summary ?? "", /免打扰/);

    const doneTask = await waitFor(
      () => {
        const task = getRoomTask(db, res.dispatched[0]!.task_id);
        return task?.status === "done" ? task : undefined;
      },
      "healthy member's task completes",
    );
    assert.match(doneTask.summary ?? "", /全员检查依赖/);
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("shutdown settles in-flight linked messages and room tasks (#592 F2-01)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db);
  try {
    const proj = await createProject(db, { root_path: dir, name: "ShutdownProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-shutdown",
      runtime: "antigravity",
    });
    const room = createRoom(db, { name: "Shutdown Room", project_id: proj.id, members: [t.id] });
    const summoned = await summonRoomAgent(db, {
      room_id: room.id,
      executor_thread_id: t.id,
      prompt: "slow:shutdown-mid-flight",
    });
    await waitFor(
      () => (runByMessage(db, t.id, summoned.message_id)?.state === "running" ? true : undefined),
      "summoned run running",
    );

    await manager.shutdown();

    const run = runByMessage(db, t.id, summoned.message_id)!;
    assert.equal(run.state, "interrupted", "shutdown must terminalize the in-flight run");
    assert.equal(run.error_code, "server shutdown");
    const msg = getMessage(db, summoned.message_id)!;
    assert.equal(msg.status, "replied", "linked message must not stay pending after shutdown");
    assert.equal(msg.reply, "任务被中断");
    const task = getRoomTask(db, summoned.task.id)!;
    assert.equal(task.status, "failed", "linked room task must not stay running after shutdown");
    assert.equal(task.summary, "任务被中断");
  } finally {
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("a late submit failure cannot double-settle a run already interrupted by stopThread (#592 F2-01)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  let rejectStartTurn: ((err: Error) => void) | null = null;
  const manager = makeTestManager(db, {
    startTurnImpl: () =>
      new Promise<string>((_resolve, reject) => {
        rejectStartTurn = reject;
      }),
  });
  try {
    const proj = await createProject(db, { root_path: dir, name: "RaceSettleProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-race-settle",
      runtime: "antigravity",
    });
    const room = createRoom(db, { name: "Race Settle Room", project_id: proj.id, members: [t.id] });

    // The dispatch hangs inside startTurn (run parked in 'submitting'); the
    // message row already exists and is linked to the run.
    const summonPromise = summonRoomAgent(db, {
      room_id: room.id,
      executor_thread_id: t.id,
      prompt: "gated-submit",
    });
    const gatedRun = await waitFor(
      () => listThreadRuns(db, t.id, 5).find((r) => r.state === "submitting"),
      "run parked in submitting",
    );
    assert.ok(gatedRun.message_id !== null, "dispatch links the message before submission");
    // The pre-turn Git checkpoint now awaits real subprocesses while the run
    // already shows as 'submitting': wait until the gated startTurn is armed
    // so the stop below races the parked submission, not the checkpoint (the
    // mid-checkpoint stop path has its own dedicated regression test).
    await waitFor(() => (rejectStartTurn ? true : undefined), "startTurn gate armed");

    // The stop settles the run as interrupted; the still-pending startTurn
    // then rejects and its pump-catch settlement must be a guarded no-op
    // (submit failures are contained: the dispatch itself resolves normally).
    await manager.stopThread(t.id);
    rejectStartTurn!(new Error("late submit failure"));
    const summoned = await summonPromise;

    const run = runByMessage(db, t.id, gatedRun.message_id!)!;
    assert.equal(run.state, "interrupted", "stop settlement must win over the late submit failure");
    assert.equal(run.error_code, "stopped by user");
    const msg = getMessage(db, gatedRun.message_id!)!;
    assert.equal(msg.status, "replied");
    assert.equal(msg.reply, "任务被中断", "no second settlement may overwrite the reply");
    const task = getRoomTask(db, summoned.task.id)!;
    assert.equal(task.status, "failed");
    assert.equal(task.summary, "任务被中断", "post-link reconciliation mirrors the terminal run");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("stopThread settles a run parked in waiting_approval (#592 F2-01)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db);
  try {
    const proj = await createProject(db, { root_path: dir, name: "ApprovalProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-approval",
      runtime: "antigravity",
      approval_mode: "ask",
    });
    const room = createRoom(db, { name: "Approval Room", project_id: proj.id, members: [t.id] });
    const summoned = await summonRoomAgent(db, {
      room_id: room.id,
      executor_thread_id: t.id,
      prompt: "approve:stop-me",
    });
    await waitFor(
      () =>
        runByMessage(db, t.id, summoned.message_id)?.state === "waiting_approval"
          ? true
          : undefined,
      "run parked in waiting_approval",
    );

    await manager.stopThread(t.id);

    const run = runByMessage(db, t.id, summoned.message_id)!;
    assert.equal(run.state, "interrupted", "approval-parked run settles on stop, not forever");
    const msg = getMessage(db, summoned.message_id)!;
    assert.equal(msg.status, "replied");
    assert.equal(msg.reply, "任务被中断");
    const task = getRoomTask(db, summoned.task.id)!;
    assert.equal(task.status, "failed");
    assert.equal(task.summary, "任务被中断");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});

test("stopThread does not clobber a thread auto-resumed by enqueuePrompt during the stop (#592 F2-C1)", async () => {
  resetLiveEventBusForTest();
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupGit } = makeGitProject();
  const manager = makeTestManager(db);
  try {
    const proj = await createProject(db, { root_path: dir, name: "RaceProj" });
    const t = await manager.createAndStartThread({
      project_id: proj.id,
      name: "agy-racey",
      runtime: "antigravity",
    });
    const { run: slowRun } = await manager.enqueuePrompt(t.id, { prompt: "slow:race-window" });
    await waitFor(
      () => (listThreadRuns(db, t.id, 5).find((r) => r.id === slowRun!.id)?.state === "running" ? true : undefined),
      "slow run active",
    );

    const stopPromise = manager.stopThread(t.id);
    const { run: resumedRun } = await manager.enqueuePrompt(t.id, { prompt: "resumed-after-stop" });
    await stopPromise;

    assert.notEqual(
      getThread(db, t.id)!.state,
      "stopped",
      "auto-resumed live thread must not be forced to stopped",
    );
    assert.equal(manager.isLive(t.id), true, "the fresh child process stays live");
    const completed = await waitFor(
      () => {
        const r = listThreadRuns(db, t.id, 5).find((x) => x.id === resumedRun!.id);
        return r?.state === "completed" ? r : undefined;
      },
      "resumed run completes on the fresh process",
    );
    assert.ok(completed.final_text?.includes("resumed-after-stop"));
    assert.equal(
      listThreadRuns(db, t.id, 5).find((r) => r.id === slowRun!.id)?.state,
      "interrupted",
      "the original slow run stays settled as interrupted",
    );
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupGit();
  }
});
