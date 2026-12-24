import {
  WEB_CONSOLE_ID,
  type ManagedDeliveryMode,
  type Room,
  type RoomTask,
  type RoomTaskStatus,
} from "@conflux/shared";
import { nowIso, type DB } from "./db.js";
import { logger } from "../log.js";
import { askThread, hangupCall } from "./messages.js";
import { getThread } from "./threads/store.js";
import { onThreadTurnFinalized } from "./threads/executor.js";
import { publishLiveEvent } from "./event-bus.js";

interface RoomRow {
  id: number;
  project_id: number | null;
  name: string;
  description: string | null;
  created_at: string;
  updated_at: string;
}

interface RoomTaskRow {
  id: number;
  room_id: number;
  initiator_thread_id: string;
  executor_thread_id: string;
  prompt: string;
  status: string;
  summary: string | null;
  message_id: number | null;
  created_at: string;
  updated_at: string;
}

function loadMembers(db: DB, roomId: number): string[] {
  return (
    db
      .prepare(`SELECT thread_id FROM room_members WHERE room_id = ? ORDER BY joined_at ASC`)
      .all(roomId) as Array<{ thread_id: string }>
  ).map((r) => r.thread_id);
}

function toRoom(db: DB, row: RoomRow): Room {
  return {
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    description: row.description,
    members: loadMembers(db, row.id),
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toRoomTask(row: RoomTaskRow): RoomTask {
  return {
    id: row.id,
    room_id: row.room_id,
    initiator_thread_id: row.initiator_thread_id,
    executor_thread_id: row.executor_thread_id,
    prompt: row.prompt,
    status: row.status as RoomTaskStatus,
    summary: row.summary,
    message_id: row.message_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listRooms(db: DB, projectId?: number | null): Room[] {
  let rows: RoomRow[];
  if (projectId === undefined) {
    rows = db.prepare(`SELECT * FROM rooms ORDER BY updated_at DESC, id DESC`).all() as RoomRow[];
  } else if (projectId === null) {
    rows = db
      .prepare(`SELECT * FROM rooms WHERE project_id IS NULL ORDER BY updated_at DESC, id DESC`)
      .all() as RoomRow[];
  } else {
    rows = db
      .prepare(`SELECT * FROM rooms WHERE project_id = ? ORDER BY updated_at DESC, id DESC`)
      .all(projectId) as RoomRow[];
  }
  if (rows.length === 0) return [];
  const membersByRoom = new Map<number, string[]>();
  for (const m of db
    .prepare(`SELECT room_id, thread_id FROM room_members ORDER BY joined_at ASC`)
    .all() as Array<{ room_id: number; thread_id: string }>) {
    const list = membersByRoom.get(m.room_id);
    if (list) list.push(m.thread_id);
    else membersByRoom.set(m.room_id, [m.thread_id]);
  }
  return rows.map((row) => ({
    id: row.id,
    project_id: row.project_id,
    name: row.name,
    description: row.description,
    members: membersByRoom.get(row.id) ?? [],
    created_at: row.created_at,
    updated_at: row.updated_at,
  }));
}

export function getRoom(db: DB, id: number): Room | null {
  const row = db.prepare(`SELECT * FROM rooms WHERE id = ?`).get(id) as RoomRow | undefined;
  return row ? toRoom(db, row) : null;
}

export function createRoom(
  db: DB,
  input: { name: string; description?: string | null; project_id?: number | null; members?: string[] },
): Room {
  const name = input.name?.trim();
  if (!name) throw Object.assign(new Error("room name is required"), { statusCode: 400 });
  const now = nowIso();
  const room = db
    .transaction(() => {
      const res = db
        .prepare(
          `INSERT INTO rooms (project_id, name, description, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(input.project_id ?? null, name, input.description?.trim() || null, now, now);
      const roomId = Number(res.lastInsertRowid);
      for (const tid of input.members ?? []) {
        if (!getThread(db, tid)) continue;
        db.prepare(
          `INSERT OR IGNORE INTO room_members (room_id, thread_id, joined_at) VALUES (?, ?, ?)`,
        ).run(roomId, tid, now);
      }
      return getRoom(db, roomId)!;
    })
    .immediate();

  publishLiveEvent({
    type: "room.task",
    project_id: room.project_id,
    room_id: room.id,
    payload: { action: "room_created", room },
  });
  return room;
}

export function joinRoom(db: DB, roomId: number, threadId: string): Room {
  const room = getRoom(db, roomId);
  if (!room) throw Object.assign(new Error("room not found"), { statusCode: 404 });
  if (!getThread(db, threadId)) throw Object.assign(new Error("thread not found"), { statusCode: 404 });
  db.prepare(
    `INSERT OR IGNORE INTO room_members (room_id, thread_id, joined_at) VALUES (?, ?, ?)`,
  ).run(roomId, threadId, nowIso());
  db.prepare(`UPDATE rooms SET updated_at = ? WHERE id = ?`).run(nowIso(), roomId);
  return getRoom(db, roomId)!;
}

export function leaveRoom(db: DB, roomId: number, threadId: string): Room | null {
  db.prepare(`DELETE FROM room_members WHERE room_id = ? AND thread_id = ?`).run(roomId, threadId);
  return getRoom(db, roomId);
}

export function deleteRoom(db: DB, id: number): boolean {
  return db.prepare(`DELETE FROM rooms WHERE id = ?`).run(id).changes > 0;
}

export function listRoomTasks(db: DB, roomId: number, limit = 50): RoomTask[] {
  const rows = db
    .prepare(`SELECT * FROM room_tasks WHERE room_id = ? ORDER BY id DESC LIMIT ?`)
    .all(roomId, Math.max(1, Math.min(limit, 200))) as RoomTaskRow[];
  return rows.map(toRoomTask);
}

export function getRoomTask(db: DB, id: number): RoomTask | null {
  const row = db.prepare(`SELECT * FROM room_tasks WHERE id = ?`).get(id) as RoomTaskRow | undefined;
  return row ? toRoomTask(row) : null;
}

/**
 * Two-way Room <-> Workbench summon:
 * Dispatches directly into the executor's full native Agent Thread (preserving all
 * project context & KV prompt cache prefix), creates a linked `room_tasks` row for
 * live status tracking in the room, and posts the final summary back on completion.
 */
export async function summonRoomAgent(
  db: DB,
  input: {
    room_id: number;
    executor_thread_id: string;
    prompt: string;
    initiator_thread_id?: string;
    delivery_mode?: ManagedDeliveryMode;
  },
): Promise<{ task: RoomTask; message_id: number; delivered: boolean; delivery_method: string }> {
  const room = getRoom(db, input.room_id);
  if (!room) throw Object.assign(new Error("room not found"), { statusCode: 404 });
  const executor = getThread(db, input.executor_thread_id);
  if (!executor) throw Object.assign(new Error("executor thread not found"), { statusCode: 404 });
  const initiator = input.initiator_thread_id || WEB_CONSOLE_ID;
  const prompt = input.prompt?.trim();
  if (!prompt) throw Object.assign(new Error("prompt is required"), { statusCode: 400 });

  // Ensure executor is a member of this room.
  if (!room.members.includes(executor.id)) {
    joinRoom(db, room.id, executor.id);
  }

  const now = nowIso();
  const taskId = Number(
    db
      .prepare(
        `INSERT INTO room_tasks
         (room_id, initiator_thread_id, executor_thread_id, prompt, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(room.id, initiator, executor.id, prompt, now, now).lastInsertRowid,
  );

  const framedPrompt = `[房间「${room.name}」任务 #${taskId}]\n${prompt}`;
  // Watermark so a dispatch that fails after inserting the message can find
  // exactly its own orphaned row (never an older pending sibling).
  const messageWatermark = (
    db.prepare(`SELECT COALESCE(MAX(id), 0) AS max_id FROM messages`).get() as {
      max_id: number;
    }
  ).max_id;
  let asked: Awaited<ReturnType<typeof askThread>>;
  try {
    asked = await askThread(db, {
      from_thread: initiator,
      to_thread: executor.id,
      question: framedPrompt,
      room_id: room.id,
      delivery_mode: input.delivery_mode,
    });
  } catch (err) {
    // The dispatch was refused (DND / cooldown / hop guardrail) or failed
    // after the message row existed: the task must not linger as pending
    // forever — fail it with the reason, cancel the orphaned message, rethrow.
    const reason = `任务派发失败：${err instanceof Error ? err.message : String(err)}`;
    reportRoomTaskDone(db, taskId, reason.slice(0, 500), "failed");
    const orphan = db
      .prepare(
        `SELECT id FROM messages
         WHERE id > ? AND room_id = ? AND from_thread = ? AND to_thread = ? AND question = ?
         ORDER BY id ASC LIMIT 1`,
      )
      .get(messageWatermark, room.id, initiator, executor.id, framedPrompt) as
      | { id: number }
      | undefined;
    if (orphan) hangupCall(db, orphan.id, reason);
    throw err;
  }

  const nextStatus: RoomTaskStatus = asked.delivered ? "running" : "pending";
  db.prepare(`UPDATE room_tasks SET message_id = ?, status = ?, updated_at = ? WHERE id = ?`).run(
    asked.message.id,
    nextStatus,
    nowIso(),
    taskId,
  );
  // A turn that already terminated inside the dispatch await (e.g. an instant
  // submit failure) finalized before this row was linked to its message, so
  // the turn-finalized listener missed it: mirror the terminal run state now.
  const finishedRun = db
    .prepare(
      `SELECT state, final_text, error_code FROM thread_runs
       WHERE message_id = ? AND state IN ('completed', 'failed', 'interrupted', 'unknown')
       ORDER BY id DESC LIMIT 1`,
    )
    .get(asked.message.id) as
    | { state: string; final_text: string | null; error_code: string | null }
    | undefined;
  if (finishedRun) {
    const { summary, status } = summarizeRunOutcome(
      finishedRun.state,
      finishedRun.final_text,
      finishedRun.error_code,
    );
    reportRoomTaskDone(db, taskId, summary, status);
  }

  const task = getRoomTask(db, taskId)!;
  publishLiveEvent({
    type: "room.task",
    project_id: room.project_id,
    thread_id: executor.id,
    room_id: room.id,
    payload: { action: "summoned", task },
  });

  return {
    task,
    message_id: asked.message.id,
    delivered: asked.delivered,
    delivery_method: asked.delivery_method,
  };
}

export async function broadcastRoom(
  db: DB,
  input: { room_id: number; prompt: string; sender_thread_id?: string },
): Promise<{
  room_id: number;
  dispatched: Array<{ thread_id: string; task_id: number; delivered: boolean }>;
  failed: Array<{ thread_id: string; error: string }>;
}> {
  const room = getRoom(db, input.room_id);
  if (!room) throw Object.assign(new Error("room not found"), { statusCode: 404 });
  const prompt = input.prompt?.trim();
  if (!prompt) throw Object.assign(new Error("prompt is required"), { statusCode: 400 });
  const sender = input.sender_thread_id || WEB_CONSOLE_ID;
  const targets = room.members.filter((id) => id !== sender);
  const dispatched: Array<{ thread_id: string; task_id: number; delivered: boolean }> = [];
  const failed: Array<{ thread_id: string; error: string }> = [];
  for (const tid of targets) {
    // One DND/offline/cooldown member must not abort the whole broadcast:
    // its room task already carries the failure — keep dispatching to the rest.
    try {
      const res = await summonRoomAgent(db, {
        room_id: room.id,
        executor_thread_id: tid,
        prompt,
        initiator_thread_id: sender,
      });
      dispatched.push({ thread_id: tid, task_id: res.task.id, delivered: res.delivered });
    } catch (err) {
      // Guardrail refusals (DND/cooldown/hop) are expected outcomes; anything
      // without a statusCode is a real defect and must leave a server log.
      if (typeof (err as { statusCode?: unknown })?.statusCode !== "number") {
        logger.warn({ err, roomId: room.id, threadId: tid }, "broadcast dispatch failed unexpectedly");
      }
      failed.push({ thread_id: tid, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return { room_id: room.id, dispatched, failed };
}

export function reportRoomTaskDone(
  db: DB,
  taskId: number,
  summary: string,
  status: "done" | "failed" = "done",
): RoomTask | null {
  const existing = getRoomTask(db, taskId);
  if (!existing) return null;
  // Terminal tasks are immutable: a late duplicate completion (or one racing
  // a manual hangup) must never flip a failed task back to done.
  const res = db
    .prepare(
      `UPDATE room_tasks SET status = ?, summary = ?, updated_at = ?
       WHERE id = ? AND status IN ('pending', 'running')`,
    )
    .run(status, summary, nowIso(), taskId);
  if (res.changes === 0) return existing;
  const updated = getRoomTask(db, taskId)!;
  if (updated.message_id) {
    db.prepare(
      `UPDATE messages SET reply = COALESCE(reply, ?), status = 'replied', replied_at = COALESCE(replied_at, ?)
       WHERE id = ? AND status IN ('pending', 'seen')`,
    ).run(summary, nowIso(), updated.message_id);
  }
  const room = getRoom(db, updated.room_id);
  publishLiveEvent({
    type: "room.task",
    project_id: room?.project_id ?? null,
    thread_id: updated.executor_thread_id,
    room_id: updated.room_id,
    payload: { action: "completed", task: updated },
  });
  return updated;
}

/**
 * A hung-up call can never complete: fail every non-terminal room task linked
 * to the message so rooms stop showing it as pending/running (audit F7-06).
 */
export function failRoomTasksForMessage(db: DB, messageId: number, summary: string): void {
  const rows = db
    .prepare(`SELECT id FROM room_tasks WHERE message_id = ? AND status IN ('pending', 'running')`)
    .all(messageId) as Array<{ id: number }>;
  for (const row of rows) {
    reportRoomTaskDone(db, row.id, summary, "failed");
  }
}

let roomHookInstalled = false;

/** Map a finalized managed run's outcome onto the room task summary & status. */
function summarizeRunOutcome(
  state: string,
  finalText: string | null,
  errorCode: string | null,
): { summary: string; status: "done" | "failed" } {
  if (state === "completed") {
    return { summary: finalText?.trim() || "（任务完成）", status: "done" };
  }
  if (state === "interrupted") {
    return { summary: "任务被中断", status: "failed" };
  }
  return { summary: `任务失败：${errorCode ?? "unknown"}`, status: "failed" };
}

/**
 * Connect ThreadManager turn completion back to Room tasks & Room chat stream
 * (two-way Room <-> Workbench synchronization).
 */
export function installRoomOrchestrationHooks(): void {
  if (roomHookInstalled) return;
  roomHookInstalled = true;
  onThreadTurnFinalized(({ db, messageId, roomId, state, finalText, errorCode, threadId }) => {
    if (!db.open || !messageId) return;
    const taskRow = db
      .prepare(
        `SELECT * FROM room_tasks WHERE message_id = ? AND status IN ('pending', 'running')`,
      )
      .get(messageId) as RoomTaskRow | undefined;
    if (taskRow) {
      const { summary, status } = summarizeRunOutcome(state, finalText, errorCode);
      reportRoomTaskDone(db, taskRow.id, summary, status);
    }
    if (roomId) {
      publishLiveEvent({
        type: "room.message",
        thread_id: threadId,
        room_id: roomId,
        payload: { phase: "replied", message_id: messageId, state, summary: finalText },
      });
    }
  });
}
