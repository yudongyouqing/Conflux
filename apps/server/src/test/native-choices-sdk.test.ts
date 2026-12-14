import { test } from "node:test";
import assert from "node:assert/strict";
import type { PermissionResult, Query as ClaudeSdkQuery, SDKMessage, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import { codexAdapter } from "../core/managed-codex/adapter.js";
import { claudeAdapter } from "../core/managed-claude/adapter.js";
import { normalizeNotification as normalizeCodexNotification } from "../core/managed-codex/events.js";
import { ClaudeSdkConnection, type ClaudeSdkQueryFn } from "../core/managed-claude/sdk-connection.js";
import { ThreadManager } from "../core/threads/executor.js";
import { listPendingThreadApprovals, listThreadEvents } from "../core/threads/store.js";
import { makeDb } from "./helpers.js";

test("codexAdapter aligns with live codex app-server item/tool/requestUserInput & nested answers response", () => {
  const classified = codexAdapter.classifyServerRequest(
    "item/tool/requestUserInput",
    {
      threadId: "thr-cx-1",
      turnId: "turn-1",
      itemId: "item-9",
      isBlocking: true,
      questions: [
        {
          id: "q_mode",
          header: "部署模式",
          question: "选择发布方式",
          isOther: true,
          isSecret: false,
          options: [
            { label: "灰度发布", description: "先切 10% 流量" },
            { label: "全量发布", description: "立即切 100%" },
          ],
        },
        {
          id: "q_token",
          header: "凭据",
          question: "输入部署口令",
          isOther: false,
          isSecret: true,
          options: null,
        },
      ],
    },
    { threadId: "thr-cx-1", activeTurnId: "turn-1" },
  );

  assert.equal(classified.kind, "approval");
  if (classified.kind !== "approval") return;
  assert.equal(classified.approvalKind, "userInput");
  assert.equal(Array.isArray(classified.sanitized.questions), true);

  const wireAccept = codexAdapter.formatApprovalResponse!(
    "accept",
    { answers: { q_mode: ["灰度发布", "只发华东"], q_token: "s3cr3t" } },
    "userInput",
  );
  assert.deepEqual(wireAccept, {
    answers: {
      q_mode: { answers: ["灰度发布", "只发华东"] },
      q_token: { answers: ["s3cr3t"] },
    },
  });

  const wireCancel = codexAdapter.formatApprovalResponse!("cancel", undefined, "userInput");
  assert.deepEqual(wireCancel, { answers: {} });

  const wireCmd = codexAdapter.formatApprovalResponse!("accept", undefined, "commandExecution");
  assert.deepEqual(wireCmd, { decision: "accept" });
});

test("ClaudeSdkConnection bridges @anthropic-ai/claude-agent-sdk canUseTool, AskUserQuestion, commands, setModel, and interrupt", async () => {
  const notifications: Array<{ method: string; params: unknown }> = [];
  const serverRequests: Array<{ id: number | string; method: string; params: unknown }> = [];
  let canUseToolResult: PermissionResult | null = null;
  let capturedModel: string | undefined;
  let interrupted = false;
  let closed = false;

  const mockQueryFn: ClaudeSdkQueryFn = ({ prompt, options }) => {
    const iterable = prompt as AsyncIterable<SDKUserMessage>;
    async function* stream(): AsyncGenerator<SDKMessage, void> {
      yield {
        type: "system",
        subtype: "init",
        session_id: "claude-sdk-sess-42",
        slash_commands: ["compact", "review"],
      } as unknown as SDKMessage;

      for await (const userMsg of iterable) {
        if (closed) break;
        const text =
          typeof userMsg.message.content === "string" ? userMsg.message.content : "";
        if (text.includes("ask")) {
          canUseToolResult = await options!.canUseTool!(
            "AskUserQuestion",
            {
              questions: [
                {
                  id: "q0",
                  question: "Pick targets",
                  multiSelect: true,
                  options: [
                    { label: "Web", description: "React frontend" },
                    { label: "Server", description: "Fastify API" },
                  ],
                },
              ],
            },
            { signal: new AbortController().signal } as never,
          );
        }
        yield {
          type: "assistant",
          session_id: "claude-sdk-sess-42",
          message: { content: [{ type: "text", text: "SDK 完成回答" }] },
        } as unknown as SDKMessage;
        yield {
          type: "result",
          session_id: "claude-sdk-sess-42",
          subtype: "success",
          is_error: false,
          result: "SDK 完成回答",
        } as unknown as SDKMessage;
      }
    }

    const gen = stream();
    const fakeQuery = Object.assign(gen, {
      supportedCommands: async () => [
        { name: "compact", description: "Compact conversation", argumentHint: "" },
        { name: "review", description: "Review diff", argumentHint: "[branch]" },
      ],
      setModel: async (m?: string) => {
        capturedModel = m;
      },
      interrupt: async () => {
        interrupted = true;
      },
      close: () => {
        closed = true;
      },
    });
    return fakeQuery as unknown as ClaudeSdkQuery;
  };

  const conn = new ClaudeSdkConnection(
    {
      executable: "claude",
      args: [],
      env: {},
      cwd: process.cwd(),
      sdkOptions: { model: "claude-sonnet-4-5" },
    },
    {
      onNotification: (method, params) => notifications.push({ method, params }),
      onServerRequest: (id, method, params) => {
        serverRequests.push({ id, method, params });
        // Immediately answer the multi-select AskUserQuestion
        conn.respond(id, {
          decision: "accept",
          answers: { q0: ["Web", "Server"] },
        });
      },
    },
    async () => mockQueryFn,
  );

  const init = (await conn.request("initialize")) as { commands: Array<{ name: string }> };
  assert.equal(init.commands.length, 2);
  assert.equal(init.commands[0].name, "compact");

  const started = (await conn.request("session/start")) as { session_id: string };
  assert.ok(started.session_id);

  await conn.request("turn/start", { text: "please ask me" });

  // Wait briefly for async generator to flush AskUserQuestion + result
  for (let i = 0; i < 40 && !notifications.some((n) => n.method === "claude/result"); i++) {
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.equal(serverRequests.length, 1);
  assert.equal(serverRequests[0].method, "claude/can_use_tool");
  assert.ok(canUseToolResult);
  assert.equal((canUseToolResult as { behavior: string }).behavior, "allow");
  assert.deepEqual(
    (canUseToolResult as { updatedInput: { answers: Record<string, string> } }).updatedInput.answers,
    { q0: "Web, Server" },
  );

  await conn.request("session/setModel", { model: "claude-opus-4-6" });
  assert.equal(capturedModel, "claude-opus-4-6");

  await conn.request("turn/interrupt");
  assert.equal(interrupted, true);

  conn.close();
  await conn.exited;
});

test("ThreadManager redacts isSecret userInput answers in persisted events while sending raw value on wire", async () => {
  const { db, cleanup } = makeDb();
  const wireSent: Array<{ id: number | string; result: unknown }> = [];

  try {
    const fakeConn = {
      generation: 1,
      request: async (method: string) => {
        if (method === "initialize") return {};
        if (method === "thread/start") return { thread: { id: "cx-secret-1" } };
        if (method === "turn/start") return { turn: { id: "turn-sec-1" } };
        return {};
      },
      respond: (id: number | string, result: unknown) => {
        wireSent.push({ id, result });
      },
      handleChunk: () => {},
      handleEnd: () => {},
      close: () => {},
    };

    let capturedHandlers: { onServerRequest?: (id: number | string, m: string, p: unknown) => void } = {};
    let resolveExited!: (v: { code: number | null; signal: NodeJS.Signals | null }) => void;
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => {
      resolveExited = r;
    });
    const origSpawn = codexAdapter.spawnProcess;
    codexAdapter.spawnProcess = (_launch, handlers) => {
      capturedHandlers = handlers;
      return {
        child: { pid: 99999 },
        conn: fakeConn,
        exited,
        stderrTail: () => "",
        kill: () => resolveExited({ code: 0, signal: "SIGTERM" }),
      };
    };

    const manager = new ThreadManager(db);
    try {
      const thread = await manager.createAndStartThread({
        runtime: "codex",
        name: "Codex Secret Test",
        workdir: process.cwd(),
      });

      await manager.enqueuePrompt(thread.id, { prompt: "deploy with token" });
      await new Promise((r) => setTimeout(r, 40));

      capturedHandlers.onServerRequest?.("rpc-sec-1", "item/tool/requestUserInput", {
        threadId: "cx-secret-1",
        turnId: "turn-sec-1",
        itemId: "item-sec-1",
        isBlocking: true,
        questions: [
          { id: "env", header: "Env", question: "Target?", isOther: false, isSecret: false, options: [{ label: "prod", description: "" }] },
          { id: "api_secret", header: "Secret", question: "Token?", isOther: false, isSecret: true, options: null },
        ],
      });

      const pending = listPendingThreadApprovals(db, { threadId: thread.id });
      assert.equal(pending.length, 1);
      const approvalId = pending[0].id;

      const res = await manager.resolveApproval(thread.id, approvalId, "accept", {
        answers: { env: "prod", api_secret: "TOP_SECRET_VALUE_999" },
      });
      assert.equal(res.ok, true);

      // Wire received the real raw secret in exact Codex format
      assert.equal(wireSent.length, 1);
      assert.deepEqual(wireSent[0].result, {
        answers: {
          env: { answers: ["prod"] },
          api_secret: { answers: ["TOP_SECRET_VALUE_999"] },
        },
      });

      // SQLite events MUST have redacted the secret answer
      const events = listThreadEvents(db, thread.id, 0, 50);
      const serialized = JSON.stringify(events);
      assert.equal(serialized.includes("TOP_SECRET_VALUE_999"), false, "plaintext secret must never persist in events");
      assert.equal(serialized.includes("[REDACTED]"), true, "secret answer must be recorded as [REDACTED]");
    } finally {
      codexAdapter.spawnProcess = origSpawn;
      await manager.shutdown();
    }
  } finally {
    cleanup();
  }
});

test("Codex turn/plan/updated and Claude TodoWrite/tool_result normalize into unified live plan and tool events", () => {
  const codexPlan = normalizeCodexNotification("turn/plan/updated", {
    explanation: "Migrating composer",
    plan: [
      { step: "Add PillSelect", status: "completed" },
      { step: "Wire inline rename", status: "inProgress" },
      { step: "Run tests", status: "pending" },
    ],
  });
  assert.deepEqual(codexPlan, {
    type: "status",
    payload: {
      phase: "plan",
      explanation: "Migrating composer",
      entries: [
        { content: "Add PillSelect", status: "completed" },
        { content: "Wire inline rename", status: "in_progress" },
        { content: "Run tests", status: "pending" },
      ],
    },
  });

  const claudeTodoOnly = claudeAdapter.normalizeNotification("claude/assistant", {
    turnId: "t1",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tu-todo",
          name: "TodoWrite",
          input: {
            todos: [
              { content: "Inspect SDK", status: "completed" },
              { content: "Implement dock", activeForm: "Implementing dock", status: "in_progress" },
            ],
          },
        },
      ],
    },
  });
  assert.equal(claudeTodoOnly?.type, "status");
  assert.deepEqual(claudeTodoOnly?.payload, {
    phase: "plan",
    entries: [
      { content: "Inspect SDK", status: "completed" },
      { content: "Implementing dock", status: "in_progress" },
    ],
  });

  const claudeResult = claudeAdapter.normalizeNotification("claude/user", {
    turnId: "t1",
    message: {
      content: [{ type: "tool_result", tool_use_id: "tu-bash-1", content: "ok" }],
    },
  });
  assert.equal(claudeResult?.type, "tool");
  assert.deepEqual(claudeResult?.payload, {
    phase: "result",
    count: 1,
    toolUseIds: ["tu-bash-1"],
  });
});
