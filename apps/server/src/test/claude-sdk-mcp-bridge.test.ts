import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type {
  McpSdkServerConfigWithInstance,
  Options as ClaudeSdkOptions,
  Query as ClaudeSdkQuery,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import {
  ClaudeSdkConnection,
  type ClaudeSdkQueryFn,
} from "../core/managed-claude/sdk-connection.js";
import {
  CONFLUX_SDK_MCP_SERVER_NAME,
  createConfluxSdkMcpServer,
} from "../core/managed-claude/sdk-mcp-bridge.js";
import type { ManagedLaunchConfig } from "../core/managed/adapter.js";
import { insertThread } from "../core/threads/store.js";
import {
  createToolRegistry,
  getToolRegistry,
  setToolRegistry,
  toMcpToolName,
} from "../core/tools.js";
import { makeDb } from "./helpers.js";

const TID = "thr-sdk-bridge-1";

/** Mock SDK query: captures the options object and parks its stream forever. */
function createMockQuery(): {
  queryFn: ClaudeSdkQueryFn;
  options: () => ClaudeSdkOptions | undefined;
} {
  let captured: ClaudeSdkOptions | undefined;
  const queryFn: ClaudeSdkQueryFn = ({ prompt: _prompt, options }) => {
    captured = options;
    void (async () => {
      for await (const _msg of _prompt as AsyncIterable<SDKUserMessage>) {
        // drain user messages
      }
    })().catch(() => {});
    // A message stream that never yields: the connection under test
    // terminates through close(), never through the stream itself.
    const stream = {
      [Symbol.asyncIterator]: () => ({
        next: (): Promise<IteratorResult<SDKMessage>> =>
          new Promise<IteratorResult<SDKMessage>>(() => {}),
      }),
    };
    const q = stream as unknown as Record<string, unknown>;
    q.close = () => {};
    q.supportedCommands = async () => [];
    return q as unknown as ClaudeSdkQuery;
  };
  return { queryFn, options: () => captured };
}

function makeLaunch(overrides: Partial<NonNullable<ManagedLaunchConfig["sdkOptions"]>> = {}): ManagedLaunchConfig {
  return {
    executable: "claude",
    args: [],
    env: {},
    cwd: process.cwd(),
    sdkOptions: {
      confluxThreadId: TID,
      mcpConfigPath: null,
      ...overrides,
    },
  };
}

test("ClaudeSdkConnection attaches conflux_sdk_tools and mirrors the ToolRegistry in-process", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const previousRegistry = getToolRegistry();
  insertThread(db, {
    id: TID,
    project_id: null,
    name: "SDK 桥接会话",
    kind: "managed",
    runtime: "claude",
    host: "bridge-test",
    workdir: dataDir,
  });

  const registry = createToolRegistry(db);
  const invocations: Array<{ callerKind: string; threadId: string | null; echo: string }> = [];
  registry.register({
    name: "demo.bridge_echo",
    title: "桥接回显",
    description: "in-process bridge fixture",
    source: "builtin",
    risk_level: "read",
    input_schema: {
      type: "object",
      properties: { echo: { type: "string", maxLength: 128 } },
      additionalProperties: false,
    },
    defaults: { enabled: true, expose_to_mcp: true },
    handler: (input, ctx) => {
      invocations.push({
        callerKind: ctx.callerKind,
        threadId: ctx.threadId,
        echo: String(input.echo ?? ""),
      });
      return { ok: true, echoed: String(input.echo ?? "") };
    },
  });
  registry.register({
    name: "demo.bridge_hidden",
    title: "未暴露工具",
    description: "never mirrored",
    source: "builtin",
    risk_level: "read",
    input_schema: { type: "object", additionalProperties: false },
    defaults: { enabled: true, expose_to_mcp: false },
    handler: () => ({}),
  });
  registry.register({
    name: "demo.bridge_off",
    title: "已禁用工具",
    description: "disabled by policy",
    source: "builtin",
    risk_level: "read",
    input_schema: { type: "object", additionalProperties: false },
    defaults: { enabled: false, expose_to_mcp: true },
    handler: () => ({}),
  });

  // Instrument the listener set so the close-leak assertion is exact.
  const originalOnToolsChanged = registry.onToolsChanged.bind(registry);
  let liveListeners = 0;
  registry.onToolsChanged = (fn: () => void) => {
    liveListeners += 1;
    const unsubscribe = originalOnToolsChanged(fn);
    return () => {
      liveListeners -= 1;
      unsubscribe();
    };
  };

  setToolRegistry(registry);
  const mock = createMockQuery();
  const conn = new ClaudeSdkConnection(makeLaunch(), {}, async () => mock.queryFn);

  try {
    await conn.request("initialize");
    const options = mock.options();
    assert.ok(options, "sdk options captured");
    const bridge = options?.mcpServers?.[
      CONFLUX_SDK_MCP_SERVER_NAME
    ] as McpSdkServerConfigWithInstance | undefined;
    assert.ok(bridge, "conflux_sdk_tools is merged into mcpServers");
    assert.equal(bridge.type, "sdk");
    assert.equal(bridge.name, CONFLUX_SDK_MCP_SERVER_NAME);
    assert.ok(bridge.instance, "bridge carries a live McpServer instance");
    assert.equal(liveListeners, 1, "exactly one registry listener while the session lives");

    // Drive the mirrored server over a real MCP client pair.
    const client = new Client({ name: "bridge-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([bridge.instance.connect(serverTransport), client.connect(clientTransport)]);

    const listed = await client.listTools();
    const names = listed.tools.map((t) => t.name);
    assert.ok(names.includes(toMcpToolName("demo.bridge_echo")), "exposed tool is mirrored");
    assert.ok(!names.includes(toMcpToolName("demo.bridge_hidden")), "non-exposed tool is omitted");
    assert.ok(!names.includes(toMcpToolName("demo.bridge_off")), "disabled tool is omitted");

    // Invocations run through ToolRegistry with the owning thread's id.
    const call = await client.callTool({
      name: toMcpToolName("demo.bridge_echo"),
      arguments: { echo: "in-process" },
    });
    assert.equal(call.isError, undefined);
    const payload = JSON.parse((call.content as Array<{ text: string }>)[0].text) as {
      status: string;
      caller_kind: string;
      thread_id: string | null;
      output: { echoed: string };
    };
    assert.equal(payload.status, "succeeded");
    assert.equal(payload.caller_kind, "mcp");
    assert.equal(payload.thread_id, TID, "invocations anchor to confluxThreadId");
    assert.equal(invocations[0]?.callerKind, "mcp");
    assert.equal(invocations[0]?.threadId, TID);
    assert.equal(invocations[0]?.echo, "in-process");

    // Live-sync: a tool registered after startup appears; hiding one removes it.
    registry.register({
      name: "demo.bridge_late",
      title: "后注册工具",
      description: "live-synced after session start",
      source: "builtin",
      risk_level: "read",
      input_schema: { type: "object", additionalProperties: false },
      defaults: { enabled: true, expose_to_mcp: true },
      handler: () => ({ late: true }),
    });
    let afterLate = await client.listTools();
    assert.ok(
      afterLate.tools.map((t) => t.name).includes(toMcpToolName("demo.bridge_late")),
      "newly registered tool appears without a session restart",
    );

    registry.updateToolPolicy("demo.bridge_echo", { expose_to_mcp: false });
    afterLate = await client.listTools();
    assert.ok(
      !afterLate.tools.map((t) => t.name).includes(toMcpToolName("demo.bridge_echo")),
      "toggling expose_to_mcp removes the mirrored tool",
    );

    // Close unsubscribes: no ToolRegistry.onToolsChanged listener leaks.
    conn.close();
    assert.equal(liveListeners, 0, "close() detaches the registry listener");
    // Late mutations after close never reach a disposed bridge.
    registry.register({
      name: "demo.bridge_postclose",
      title: "关闭后工具",
      description: "registered after close",
      source: "builtin",
      risk_level: "read",
      input_schema: { type: "object", additionalProperties: false },
      defaults: { enabled: true, expose_to_mcp: true },
      handler: () => ({}),
    });
    assert.equal(liveListeners, 0, "no listener resurrects after close");
  } finally {
    setToolRegistry(previousRegistry);
    cleanup();
  }
});

test("ClaudeSdkConnection: user-defined conflux_sdk_tools wins; disableInProcessTools opts out", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const previousRegistry = getToolRegistry();
  const configPath = join(dataDir, "mcp-config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      mcpServers: {
        [CONFLUX_SDK_MCP_SERVER_NAME]: { type: "stdio", command: "custom-bridge", args: [] },
      },
    }),
    "utf8",
  );
  const registry = createToolRegistry(db);
  setToolRegistry(registry);
  const mock = createMockQuery();
  const conn = new ClaudeSdkConnection(
    makeLaunch({ mcpConfigPath: configPath }),
    {},
    async () => mock.queryFn,
  );

  try {
    await conn.request("initialize");
    const servers = mock.options()?.mcpServers;
    assert.ok(servers);
    const userEntry = servers?.[CONFLUX_SDK_MCP_SERVER_NAME] as Record<string, unknown>;
    assert.equal(userEntry?.type, "stdio", "the user's own server config is kept as-is");
    assert.equal(userEntry?.command, "custom-bridge");
    assert.equal("instance" in userEntry, false, "no SDK instance overrides a user-defined server");

    conn.close();

    // Explicit opt-out: no bridge entry at all, mcpServers stays untouched.
    const mock2 = createMockQuery();
    const conn2 = new ClaudeSdkConnection(
      makeLaunch({ disableInProcessTools: true }),
      {},
      async () => mock2.queryFn,
    );
    await conn2.request("initialize");
    assert.equal(
      mock2.options()?.mcpServers,
      undefined,
      "opting out keeps mcpServers absent (nothing configured)",
    );
    conn2.close();
  } finally {
    setToolRegistry(previousRegistry);
    cleanup();
  }
});

test("createConfluxSdkMcpServer: injected createServer is used and dispose is idempotent", async () => {
  const { db, cleanup } = makeDb();
  const previousRegistry = getToolRegistry();
  const registry = createToolRegistry(db);
  setToolRegistry(registry);

  try {
    const instances: Array<{ name?: string; version?: string; tools?: unknown[] }> = [];
    const fakeInstance = { registerTool: () => ({ remove: () => {} }) };
    const created = await createConfluxSdkMcpServer(registry, () => "thr-x", {
      createServer: (options) => {
        instances.push(options);
        return {
          type: "sdk",
          name: options.name,
          instance: fakeInstance as unknown as McpSdkServerConfigWithInstance["instance"],
        };
      },
    });
    assert.equal(instances.length, 1);
    assert.equal(instances[0].name, CONFLUX_SDK_MCP_SERVER_NAME);
    assert.ok(instances[0].version, "version is stamped");
    assert.deepEqual(instances[0].tools, []);
    assert.equal(created.config.name, CONFLUX_SDK_MCP_SERVER_NAME);
    // dispose() must be safe to call twice (close + finishExit both fire it).
    created.dispose();
    created.dispose();
  } finally {
    setToolRegistry(previousRegistry);
    cleanup();
  }
});
