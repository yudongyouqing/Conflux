import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LiveEventEnvelope, ThreadLiveFrame, ThreadRun } from "@conflux/shared";
import { makeDb } from "./helpers.js";
import { ThreadManager, setThreadManager } from "../core/threads/executor.js";
import { listThreadEvents, listThreadRuns } from "../core/threads/store.js";
import { resetLiveEventBusForTest, replayLiveEventsAfter, subscribeLiveEvents } from "../core/event-bus.js";
import { AcpStreamConnection } from "../core/managed-acp/connection.js";
import { antigravityAdapter } from "../core/managed-acp/adapter.js";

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

// ---------------------------------------------------------------------------
// Unit level: AcpStreamConnection segment synthesis + tail caps
// ---------------------------------------------------------------------------

interface SentFrame {
  jsonrpc: string;
  id?: number;
  method?: string;
  params?: unknown;
}

interface InboundNote {
  method: string;
  params: Record<string, unknown>;
}

const MAX_TURN_TEXT_BYTES = 256 * 1024;

const updateKindOf = (n: InboundNote): string =>
  (n.params.update as { sessionUpdate?: string } | undefined)?.sessionUpdate ?? "";

function makeFakeAcp(runtime: "acp" | "antigravity" = "acp") {
  const sent: SentFrame[] = [];
  const inbound: InboundNote[] = [];
  const conn = new AcpStreamConnection(
    {
      write: (frame: string) => {
        sent.push(JSON.parse(frame) as SentFrame);
      },
      close: () => {},
    },
    {
      onNotification: (method, params) => inbound.push({ method, params: (params ?? {}) as Record<string, unknown> }),
    },
    { requestTimeoutMs: 2_000 },
    runtime,
  );
  const reply = (id: number, result: unknown) =>
    conn.handleChunk(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
  const sessionUpdate = (update: Record<string, unknown>) =>
    conn.handleChunk(`${JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update } })}\n`);
  const replyToPrompt = (index: number, result: unknown) => {
    const prompts = sent.filter((f) => f.method === "session/prompt");
    const req = prompts[index];
    assert.ok(req?.id !== undefined, `session/prompt #${index} must have been sent`);
    reply(req.id as number, result);
  };
  const settlePrompt = (result: unknown) => {
    replyToPrompt(sent.filter((f) => f.method === "session/prompt").length - 1, result);
  };
  /** Forwarded or synthesized session updates of the given kinds, in arrival order. */
  const updatesIn = (...kinds: string[]) =>
    inbound.filter((n) => n.method === "acp/session_update" && kinds.includes(updateKindOf(n)));
  /** Same, but only frames carrying extractable `content.text` (synthesized segments). */
  const textUpdatesOf = (...kinds: string[]) =>
    updatesIn(...kinds).filter((n) =>
      typeof (n.params.update as { content?: { text?: unknown } } | undefined)?.content?.text === "string",
    );
  const completedParams = (): Record<string, unknown> => {
    const completed = inbound.find((n) => n.method === "acp/turn_completed");
    assert.ok(completed, "turn_completed emitted");
    return completed.params;
  };
  return { conn, sent, inbound, sessionUpdate, settlePrompt, replyToPrompt, reply, updatesIn, textUpdatesOf, completedParams };
}

async function startTurn(fake: ReturnType<typeof makeFakeAcp>): Promise<string> {
  const started = (await fake.conn.request("acp/turn_start", {
    sessionId: "s1",
    text: "go",
  })) as { turnId: string };
  return started.turnId;
}

const settleTick = () => new Promise((r) => setImmediate(r));

function segmentTextOf(params: Record<string, unknown>): string {
  const update = (params.update ?? {}) as { content?: { text?: unknown } };
  assert.equal(typeof update.content?.text, "string", "synthesized segment carries content.text");
  return update.content?.text as string;
}

test("ACP unit: chunks stream through, and each boundary synthesizes exactly one complete segment", async () => {
  const fake = makeFakeAcp();
  await startTurn(fake);

  for (let i = 0; i < 20; i++) {
    fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `s1.${i} ` } });
  }
  fake.sessionUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "List", kind: "execute" });
  for (let i = 0; i < 15; i++) {
    fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `s2.${i} ` } });
  }

  // The tool_call boundary must already have flushed the first segment — as a
  // synthetic full agent_message emitted BEFORE the forwarded tool_call.
  const boundary = fake.textUpdatesOf("agent_message")[0];
  assert.ok(boundary, "pre-tool segment synthesized");
  assert.equal(segmentTextOf(boundary.params), Array.from({ length: 20 }, (_, i) => `s1.${i} `).join(""));
  const boundaryIdx = fake.inbound.indexOf(boundary);
  const toolIdx = fake.updatesIn("tool_call").map((n) => fake.inbound.indexOf(n))[0];
  assert.ok(toolIdx > boundaryIdx, "synthesized segment precedes the forwarded tool_call");

  fake.settlePrompt({ stopReason: "end_turn" });
  await settleTick();

  const messages = fake.textUpdatesOf("agent_message");
  assert.equal(messages.length, 2, "exactly one complete block per segment");
  assert.equal(segmentTextOf(messages[1].params), Array.from({ length: 15 }, (_, i) => `s2.${i} `).join(""));

  assert.equal(fake.updatesIn("agent_message_chunk").length, 35, "every chunk is still forwarded for live streaming");

  const completed = fake.completedParams();
  assert.equal(completed.status, "completed");
  assert.equal(completed.finalText, Array.from({ length: 15 }, (_, i) => `s2.${i} `).join("").trim());
  fake.conn.close();
});

test("ACP unit: agent_thought_chunk runs close as one synthesized agent_thought at boundaries, in stream-start order", async () => {
  const fake = makeFakeAcp();
  await startTurn(fake);

  // Thoughts stream first, then answer text; the shared boundary must close
  // them in the order they began so reasoning stays above the answer.
  for (let i = 0; i < 6; i++) {
    fake.sessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `th.${i} ` } });
  }
  for (let i = 0; i < 2; i++) {
    fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `an.${i} ` } });
  }
  fake.sessionUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Grep", kind: "execute" });
  for (let i = 0; i < 3; i++) {
    fake.sessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: `post.${i} ` } });
  }
  fake.settlePrompt({ stopReason: "end_turn" });
  await settleTick();

  assert.deepEqual(
    fake.updatesIn("agent_thought", "agent_message", "tool_call").map(updateKindOf),
    ["agent_thought", "agent_message", "tool_call", "agent_thought"],
    "the thought run that started first closes first at each boundary",
  );

  assert.deepEqual(
    fake.textUpdatesOf("agent_thought").map((n) => segmentTextOf(n.params)),
    [
      Array.from({ length: 6 }, (_, i) => `th.${i} `).join(""),
      Array.from({ length: 3 }, (_, i) => `post.${i} `).join(""),
    ],
    "one complete thought block per boundary, in order",
  );
  assert.equal(
    segmentTextOf(fake.textUpdatesOf("agent_message")[0].params),
    Array.from({ length: 2 }, (_, i) => `an.${i} `).join(""),
  );

  // The answer segment is the turn's final text; thoughts never feed it.
  assert.equal(fake.completedParams().finalText, Array.from({ length: 2 }, (_, i) => `an.${i} `).join("").trim());
  fake.conn.close();
});

test("ACP unit: a full agent_message after chunks supersedes the streamed prefix with zero duplication", async () => {
  const fake = makeFakeAcp();
  await startTurn(fake);

  fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial prefix " } });
  fake.sessionUpdate({ sessionUpdate: "agent_message", content: { type: "text", text: "final complete answer" } });
  fake.settlePrompt({ stopReason: "end_turn" });
  await settleTick();

  const forwarded = fake.updatesIn("agent_message");
  assert.equal(forwarded.length, 1, "the real full frame passes through once, nothing synthesized beside it");
  assert.equal(segmentTextOf(forwarded[0].params), "final complete answer");

  assert.equal(
    fake.completedParams().finalText,
    "final complete answer",
    "final text follows the full frame, not the stale prefix",
  );
  fake.conn.close();
});

test("ACP unit: a full frame with unextractable text supersedes nothing — streamed runs survive", async () => {
  const fake = makeFakeAcp();
  await startTurn(fake);

  fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "streamed answer " } });
  fake.sessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "streamed reasoning " } });
  // Array-shaped or non-text content is a legal frame the text extractor
  // cannot read: it must not wipe the pending streamed runs.
  fake.sessionUpdate({ sessionUpdate: "agent_message", content: [{ type: "text", text: "ignored" }] });
  fake.sessionUpdate({ sessionUpdate: "agent_thought", content: { type: "image", data: "…" } });
  fake.settlePrompt({ stopReason: "end_turn" });
  await settleTick();

  assert.deepEqual(
    fake.textUpdatesOf("agent_message").map((n) => segmentTextOf(n.params)),
    ["streamed answer "],
    "the streamed text is still closed as one complete block at settlement",
  );
  assert.deepEqual(fake.textUpdatesOf("agent_thought").map((n) => segmentTextOf(n.params)), ["streamed reasoning "]);

  assert.equal(fake.completedParams().finalText, "streamed answer");
  fake.conn.close();
});

test("ACP unit: a full agent_thought with readable text supersedes the streamed thought run", async () => {
  const fake = makeFakeAcp();
  await startTurn(fake);

  fake.sessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "partial reasoning " } });
  fake.sessionUpdate({ sessionUpdate: "agent_thought", content: { type: "text", text: "complete reasoning" } });
  fake.settlePrompt({ stopReason: "end_turn" });
  await settleTick();

  assert.deepEqual(
    fake.textUpdatesOf("agent_thought").map((n) => segmentTextOf(n.params)),
    ["complete reasoning"],
    "exactly the full frame survives; the streamed prefix is never duplicated",
  );
  fake.conn.close();
});

test("ACP unit: whitespace-only runs close silently — no rows, no final text", async () => {
  const fake = makeFakeAcp();
  await startTurn(fake);

  fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "  \n\t " } });
  fake.sessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: " " } });
  fake.sessionUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Noop", kind: "execute" });
  fake.settlePrompt({ stopReason: "end_turn" });
  await settleTick();

  assert.equal(fake.textUpdatesOf("agent_message", "agent_thought").length, 0, "whitespace-only streams never synthesize a block");
  assert.equal(fake.completedParams().finalText, undefined);
  fake.conn.close();
});

test("ACP unit: after a boundary, a run that restarts first closes first (text before thought)", async () => {
  const fake = makeFakeAcp();
  await startTurn(fake);

  // Boundary 1: thought started first → thought closes first.
  fake.sessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "first reasoning " } });
  fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "first answer " } });
  fake.sessionUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Run", kind: "execute" });
  // Boundary 2 (settlement): the text run restarts BEFORE the thought run.
  fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "second answer " } });
  fake.sessionUpdate({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "second reasoning " } });
  fake.settlePrompt({ stopReason: "end_turn" });
  await settleTick();

  assert.deepEqual(
    fake.textUpdatesOf("agent_thought", "agent_message").map(updateKindOf),
    ["agent_thought", "agent_message", "agent_message", "agent_thought"],
    "each boundary closes the runs in the order they restarted",
  );
  fake.conn.close();
});

test("ACP adapter: a capped segment's truncated flag survives normalization", () => {
  const truncated = antigravityAdapter.normalizeNotification("acp/session_update", {
    turnId: "turn-1",
    update: {
      sessionUpdate: "agent_message",
      content: { type: "text", text: "tail…" },
      truncated: true,
    },
  })!;
  assert.deepEqual(truncated.payload, { text: "tail…", truncated: true });
  const plain = antigravityAdapter.normalizeNotification("acp/session_update", {
    turnId: "turn-1",
    update: { sessionUpdate: "agent_thought", content: { type: "text", text: "ok" } },
  })!;
  assert.deepEqual(plain.payload, { text: "ok" });
});

test("ACP unit: a steer's own prompt resolution emits no turn_completed and leaves the buffers intact", async () => {
  const fake = makeFakeAcp("antigravity");
  const initialized = fake.conn.request("acp/initialize");
  const initReq = fake.sent.find((f) => f.method === "initialize");
  assert.ok(initReq?.id !== undefined);
  fake.reply(initReq.id as number, {
    protocolVersion: 1,
    agentInfo: { name: "agy-shim", version: "1.5.14" },
    agentCapabilities: {},
  });
  await initialized;

  await startTurn(fake);
  fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "main work " } });

  const steer = (await fake.conn.request("acp/turn_steer", {
    sessionId: "s1",
    text: "pivot",
  })) as { accepted: boolean };
  assert.equal(steer.accepted, true, "agy >= 1.5.0 advertises prompt steering");

  // The steered text streams into the SAME turn buffer...
  fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "steered:pivot " } });
  // ...and the steer's own session/prompt settlement must stay silent.
  fake.replyToPrompt(1, { stopReason: "end_turn" });
  await settleTick();
  assert.equal(
    fake.inbound.filter((n) => n.method === "acp/turn_completed").length,
    0,
    "a steer resolution never terminates the active turn",
  );

  // The MAIN prompt's settlement closes the turn with the whole streamed text.
  fake.replyToPrompt(0, { stopReason: "end_turn" });
  await settleTick();
  assert.equal(fake.completedParams().finalText, "main work steered:pivot", "the whole streamed turn is one segment");
  fake.conn.close();
});

test("ACP unit: turn buffers are tail-capped at 256KB with multi-byte-safe cuts", async () => {
  const fake = makeFakeAcp();
  await startTurn(fake);

  const asciiBlock = "x".repeat(64 * 1024);
  for (let i = 0; i < 5; i++) {
    fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: asciiBlock } });
  }
  fake.sessionUpdate({ sessionUpdate: "tool_call", toolCallId: "tc-1", title: "Big", kind: "execute" });
  const firstSegment = fake.textUpdatesOf("agent_message")[0];
  assert.ok(firstSegment, "oversized segment still closes at the boundary");
  const firstText = segmentTextOf(firstSegment.params);
  assert.ok(Buffer.byteLength(firstText, "utf8") <= MAX_TURN_TEXT_BYTES, "capped segment stays within the byte budget");
  assert.equal((firstSegment.params.update as { truncated?: boolean }).truncated, true, "capping is flagged");
  assert.ok(firstText.endsWith("x".repeat(100)), "the tail is what survives");

  // Multi-byte safety: a stream of 4-byte emojis must never decode into
  // replacement characters at the cut.
  fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "🌍".repeat(70_000) } });
  fake.settlePrompt({ stopReason: "end_turn" });
  await settleTick();

  const messages = fake.textUpdatesOf("agent_message");
  const emojiSegment = segmentTextOf(messages[messages.length - 1].params);
  assert.ok(Buffer.byteLength(emojiSegment, "utf8") <= MAX_TURN_TEXT_BYTES);
  assert.ok(!emojiSegment.includes("�"), "no broken character at the seam");
  assert.equal(emojiSegment.includes("🌍"), true);
  fake.conn.close();
});

test("ACP unit: the segment list stays byte-capped and always keeps the newest segment for final text", async () => {
  const fake = makeFakeAcp();
  await startTurn(fake);

  // Three ~100KB segments exceed the 256KB total: the oldest must be dropped,
  // the newest must survive as the turn's final text.
  const seg = (tag: string) => `${tag} `.padEnd(100 * 1024, "x");
  for (const tag of ["seg-a", "seg-b", "seg-c"]) {
    fake.sessionUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: seg(tag) } });
    fake.sessionUpdate({ sessionUpdate: "tool_call", toolCallId: `tc-${tag}`, title: "Cut", kind: "execute" });
  }
  fake.settlePrompt({ stopReason: "end_turn" });
  await settleTick();

  const finalText = fake.completedParams().finalText as string;
  assert.ok(finalText.startsWith("seg-c "), "the newest segment is the final text");
  assert.ok(!finalText.includes("seg-a"), "dropped old segments never leak into final text");
  assert.ok(Buffer.byteLength(finalText, "utf8") <= MAX_TURN_TEXT_BYTES);
  fake.conn.close();
});

test("ACP adapter: message and thought chunks normalize as ephemeral deltas, full frames as complete blocks", () => {
  const chunk = antigravityAdapter.normalizeNotification("acp/session_update", {
    turnId: "turn-1",
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "He" } },
  })!;
  assert.equal(chunk.type, "text");
  assert.equal(chunk.ephemeral, true);
  assert.deepEqual(chunk.payload, { phase: "delta", delta: "He" });
  assert.equal(chunk.agentText, null);

  const thoughtChunk = antigravityAdapter.normalizeNotification("acp/session_update", {
    turnId: "turn-1",
    update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Hmm" } },
  })!;
  assert.equal(thoughtChunk.type, "thinking");
  assert.equal(thoughtChunk.ephemeral, true);
  assert.deepEqual(thoughtChunk.payload, { text: "Hmm", delta: true });

  const full = antigravityAdapter.normalizeNotification("acp/session_update", {
    turnId: "turn-1",
    update: { sessionUpdate: "agent_message", content: { type: "text", text: "complete" } },
  })!;
  assert.equal(full.ephemeral, undefined, "complete blocks are the durable record");
  assert.deepEqual(full.payload, { text: "complete" });
  assert.equal(full.agentText, "complete");

  const fullThought = antigravityAdapter.normalizeNotification("acp/session_update", {
    turnId: "turn-1",
    update: { sessionUpdate: "agent_thought", content: { type: "text", text: "done thinking" } },
  })!;
  assert.equal(fullThought.ephemeral, undefined);
  assert.deepEqual(fullThought.payload, { text: "done thinking" });
  assert.equal(fullThought.agentText, null);
});

// ---------------------------------------------------------------------------
// Integration level: ThreadManager + shim → durable timeline & live SSE
// ---------------------------------------------------------------------------

/** Fresh DB + shim-backed manager + temp workdir; `teardown` always shuts the
 *  manager down and removes every resource, even when an assertion throws. */
function setupShimTest(): {
  db: ReturnType<typeof makeDb>["db"];
  manager: ThreadManager;
  dataDir: string;
  teardown: () => Promise<void>;
} {
  const { db, cleanup } = makeDb();
  resetLiveEventBusForTest();
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-acp-stream-"));
  const manager = new ThreadManager(db, {
    resolveLaunch: (_runtime, spec) => ({
      executable: ACP_SHIM,
      args: [],
      cwd: spec.workdir,
      env: { ...process.env },
    }),
    rpcOptions: { requestTimeoutMs: 5000 },
    liveFrameIntervalMs: 0,
  });
  setThreadManager(manager);
  return {
    db,
    manager,
    dataDir,
    teardown: async () => {
      await manager.shutdown();
      setThreadManager(null);
      cleanup();
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
}

function ephemeralFrames(events: LiveEventEnvelope[]): ThreadLiveFrame[] {
  return events
    .filter((ev) => ev.type === "thread.event" && ev.payload.ephemeral === true)
    .map((ev) => ev.payload.event as ThreadLiveFrame)
    .filter((f) => Boolean(f));
}

function waitForRunState(
  db: ReturnType<typeof makeDb>["db"],
  threadId: string,
  runId: number | null,
  state: ThreadRun["state"],
  label: string,
): Promise<ThreadRun> {
  return waitFor(() => {
    const r = listThreadRuns(db, threadId).find((x) => x.id === runId);
    return r?.state === state ? r : undefined;
  }, label);
}

test("ACP integration: 35 chunks persist exactly 2 text segments in order; chunks stream live-only", async () => {
  const { db, manager, dataDir, teardown } = setupShimTest();
  try {
    const thread = await manager.createAndStartThread({
      runtime: "antigravity",
      name: "agy-stream",
      workdir: dataDir,
    });

    const live: LiveEventEnvelope[] = [];
    const unsubscribe = subscribeLiveEvents((ev) => {
      if (ev.thread_id === thread.id) live.push(ev);
    });

    const { run } = await manager.enqueuePrompt(thread.id, { prompt: "multi-segment" });
    const finished = await waitForRunState(db, thread.id, run!.id, "completed", "multi-segment turn completed");

    const segment1 = Array.from({ length: 20 }, (_, i) => `s1.${i} `).join("");
    const segment2 = Array.from({ length: 15 }, (_, i) => `s2.${i} `).join("");
    assert.equal(finished.final_text, segment2.trim(), "final text is the last segment");

    const events = listThreadEvents(db, thread.id, 0, 1000);
    const textEvents = events.filter((e) => e.type === "text");
    assert.equal(textEvents.length, 2, "thread_events holds exactly the completed segments, never one row per chunk");
    assert.equal(textEvents[0].payload.text, segment1);
    assert.equal(textEvents[1].payload.text, segment2);
    assert.ok(
      !textEvents.some((e) => e.payload.phase === "delta" || e.payload.delta === true),
      "persisted text rows are complete blocks",
    );
    // Segment order wraps the tool boundary.
    const toolEvent = events.find((e) => e.type === "tool");
    assert.ok(toolEvent, "tool boundary persisted");
    assert.ok(textEvents[0].seq < toolEvent.seq && toolEvent.seq < textEvents[1].seq, "segments wrap the tool call in order");

    // Every chunk streamed as an ephemeral live delta frame (interval 0 → one frame per chunk).
    const deltaFrames = ephemeralFrames(live).filter((f) => f.type === "text" && f.payload.phase === "delta");
    assert.equal(deltaFrames.length, 35, "each chunk published live exactly once");
    // Ephemeral frames never enter the replay ring buffer.
    const replayed = replayLiveEventsAfter(0, { thread_id: thread.id });
    assert.ok(
      !replayed.some((ev) => ev.payload.ephemeral === true),
      "streamed deltas are transient and never evict replayable state",
    );
    unsubscribe();
  } finally {
    await teardown();
  }
});

test("ACP integration: thought chunks persist one thinking segment; full agent_message persists once", async () => {
  const { db, manager, dataDir, teardown } = setupShimTest();
  try {
    const thread = await manager.createAndStartThread({
      runtime: "antigravity",
      name: "agy-thought",
      workdir: dataDir,
    });

    const { run: thoughtRun } = await manager.enqueuePrompt(thread.id, { prompt: "thought-stream" });
    const thoughtDone = await waitForRunState(db, thread.id, thoughtRun!.id, "completed", "thought-stream turn completed");
    assert.equal(thoughtDone.final_text, Array.from({ length: 4 }, (_, i) => `an.${i} `).join("").trim());

    const thoughtEvents = listThreadEvents(db, thread.id, 0, 1000);
    assert.equal(thoughtEvents.filter((e) => e.type === "thinking").length, 1, "one thinking segment row, not one per chunk");
    assert.equal(
      (thoughtEvents.find((e) => e.type === "thinking")?.payload.text as string).trim(),
      Array.from({ length: 6 }, (_, i) => `th.${i} `).join("").trim(),
    );
    const answerRow = thoughtEvents.find((e) => e.type === "text");
    assert.ok(answerRow, "answer segment persisted");
    assert.ok(
      (thoughtEvents.find((e) => e.type === "thinking")?.seq ?? 0) < answerRow.seq,
      "reasoning that streamed first stays above the answer in the durable timeline",
    );
    assert.equal(thoughtEvents.filter((e) => e.type === "text").length, 1);

    const { run: fullRun } = await manager.enqueuePrompt(thread.id, { prompt: "full-message" });
    const fullDone = await waitForRunState(db, thread.id, fullRun!.id, "completed", "full-message turn completed");
    assert.equal(fullDone.final_text, "the complete answer");

    const afterFull = listThreadEvents(db, thread.id, 0, 1000);
    const fullTexts = afterFull.filter((e) => e.type === "text");
    assert.equal(fullTexts.length, 2, "answer segment + the full frame's row");
    assert.equal(fullTexts[1].payload.text, "the complete answer");
    assert.equal(
      fullTexts.filter((e) => e.payload.text === "the complete answer").length,
      1,
      "zero duplication when the agent sends a full frame",
    );

    const { run: mixedRun } = await manager.enqueuePrompt(thread.id, { prompt: "chunks-then-full" });
    const mixedDone = await waitForRunState(db, thread.id, mixedRun!.id, "completed", "chunks-then-full turn completed");
    assert.equal(mixedDone.final_text, "final complete answer");
    const afterMixed = listThreadEvents(db, thread.id, 0, 1000);
    assert.ok(
      !afterMixed.some((e) => e.type === "text" && e.payload.text === "partial prefix "),
      "superseded streamed prefix never duplicates into the timeline",
    );
  } finally {
    await teardown();
  }
});

test("ACP integration: a cancelled turn keeps its streamed segments as complete blocks above the terminal row", async () => {
  const { db, manager, dataDir, teardown } = setupShimTest();
  try {
    const thread = await manager.createAndStartThread({
      runtime: "antigravity",
      name: "agy-cancel",
      workdir: dataDir,
    });

    const { run } = await manager.enqueuePrompt(thread.id, { prompt: "slow:work" });
    await waitForRunState(db, thread.id, run!.id, "running", "slow turn running");
    const interrupted = await manager.interrupt(thread.id);
    assert.equal(interrupted.accepted, true);
    const finished = await waitForRunState(db, thread.id, run!.id, "interrupted", "cancelled turn settles as interrupted");

    assert.equal(finished.final_text, null, "interrupted runs keep no final text");
    const events = listThreadEvents(db, thread.id, 0, 1000);
    const textRows = events.filter((e) => e.type === "text");
    assert.equal(textRows.length, 1, "the streamed segment persisted exactly once");
    assert.equal(textRows[0].payload.text, "working...");
    assert.equal(textRows[0].payload.phase ?? null, null, "a clean cancel keeps a complete block, not a partial");
    const statusRow = events.find((e) => e.type === "status" && e.payload.status === "interrupted");
    assert.ok(statusRow, "terminal interrupted row present");
    assert.ok(textRows[0].seq < statusRow.seq, "the reply stays above the terminal row");
  } finally {
    await teardown();
  }
});

test("ACP integration: a failed turn records the streamed text as a partial above the error row", async () => {
  const { db, manager, dataDir, teardown } = setupShimTest();
  try {
    const thread = await manager.createAndStartThread({
      runtime: "antigravity",
      name: "agy-fail",
      workdir: dataDir,
    });

    const { run } = await manager.enqueuePrompt(thread.id, { prompt: "reject:boom" });
    const failed = await waitForRunState(db, thread.id, run!.id, "failed", "rejected prompt settles as failed");

    assert.equal(failed.error_code, "boom");
    const events = listThreadEvents(db, thread.id, 0, 1000);
    const textRows = events.filter((e) => e.type === "text");
    assert.deepEqual(
      textRows.map((r) => [r.payload.text, r.payload.phase ?? null]),
      [["exploding answer part two", "partial"]],
      "the streamed reply survives as one partial block",
    );
    // Failed turns close on an `error` row (the adapter maps failed turn
    // completions to type "error"), with the partial reply recorded above it.
    const errorRow = events.find((e) => e.type === "error" && e.payload.status === "failed");
    assert.ok(errorRow, "terminal failed row present");
    assert.ok(textRows[0].seq < errorRow.seq, "the partial reply stays above the terminal row");
  } finally {
    await teardown();
  }
});
