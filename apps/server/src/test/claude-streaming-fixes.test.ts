import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDb } from "../core/db.js";
import { insertThread } from "../core/threads/store.js";
import { claudeAdapter, defaultClaudeLaunch } from "../core/managed-claude/adapter.js";
import { splitAssistantNotificationFrames } from "../core/managed-claude/sdk-connection.js";
import { DiscoveryCoordinator } from "../core/discovery/coordinator.js";
import { readTranscript } from "../core/discovery/transcript-reader.js";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";

test("defaultClaudeLaunch enables --include-partial-messages for CLI stream-json fallback", () => {
  const db = openDb(":memory:");
  try {
    const launch = defaultClaudeLaunch(db, {
      id: "thr-claude-cli",
      name: "Claude CLI",
      runtime: "claude",
      workdir: process.cwd(),
    });
    assert.ok(launch.args.includes("--include-partial-messages"));
  } finally {
    db.close();
  }
});

test("splitAssistantNotificationFrames preserves thinking, text, and tool_use in mixed Claude assistant messages", () => {
  const mixed = {
    type: "assistant",
    message: {
      content: [
        { type: "thinking", thinking: "Check the file first." },
        { type: "text", text: "Let me inspect App.tsx." },
        { type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "apps/web/src/App.tsx" } },
      ],
    },
  };
  const frames = splitAssistantNotificationFrames(mixed, "turn-1");
  assert.equal(frames.length, 3);
  const normalized = frames.map((f) => claudeAdapter.normalizeNotification("claude/assistant", f));
  assert.equal(normalized[0]?.type, "thinking");
  assert.equal(normalized[0]?.payload.text, "Check the file first.");
  assert.equal(normalized[1]?.type, "text");
  assert.equal(normalized[1]?.payload.text, "Let me inspect App.tsx.");
  assert.equal(normalized[2]?.type, "tool");
  assert.equal(normalized[2]?.payload.phase, "start");
  assert.equal((normalized[2]?.payload.tools as Array<{ name: string }>)[0]?.name, "Read");

  // Single-category and subagent messages stay untouched as 1 frame.
  const textOnly = splitAssistantNotificationFrames(
    { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } },
    "turn-1",
  );
  assert.equal(textOnly.length, 1);

  const subagent = splitAssistantNotificationFrames(
    { ...mixed, parent_tool_use_id: "toolu_parent" },
    "turn-1",
  );
  assert.equal(subagent.length, 1);
});

test("DiscoveryCoordinator.markThreadActive seeds cursor so writes after HTTP transcript read are streamed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cfx-claude-stream-"));
  const transcriptPath = join(dir, "session.jsonl");
  const db = openDb(":memory:");
  resetLiveEventBusForTest();
  const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const unsub = subscribeLiveEvents((ev) => {
    events.push({ type: ev.type, payload: ev.payload });
  });
  const coordinator = new DiscoveryCoordinator(db, {
    scanIntervalMs: 60_000,
    enableLiveScanner: false,
  });
  try {
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: "user",
        uuid: "u-1",
        timestamp: "2026-12-17T03:00:00.000Z",
        message: { role: "user", content: "initial prompt" },
      }) + "\n",
      "utf8",
    );

    const thread = insertThread(db, {
      id: "ext-claude-1",
      runtime: "claude",
      kind: "external",
      origin: "observed",
      name: "Claude CLI",
      workdir: dir,
      transcript_path: transcriptPath,
    });

    const initial = readTranscript(
      { thread_id: thread.id, runtime: "claude", transcript_path: transcriptPath },
      { cursor: 0, limit: 100 },
    );
    coordinator.markThreadActive(thread.id, initial.next_cursor);

    // Claude CLI appends a reply right after the initial HTTP read, BEFORE the first tail tick.
    appendFileSync(
      transcriptPath,
      JSON.stringify({
        type: "assistant",
        uuid: "a-1",
        timestamp: "2026-12-17T03:00:01.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "streamed reply" }] },
      }) + "\n",
      "utf8",
    );

    await coordinator.scanOnce();
    const deltas = events.filter((e) => e.type === "transcript.delta");
    assert.equal(deltas.length, 1);
    const items = deltas[0].payload.items as Array<{ text?: string }>;
    assert.ok(items.some((item) => item.text?.includes("streamed reply")));
  } finally {
    unsub();
    coordinator.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
