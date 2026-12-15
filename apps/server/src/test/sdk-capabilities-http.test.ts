import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import { WEB_CONSOLE_ID, type LiveEventEnvelope, type ThreadEvent } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { claudeAdapter } from "../core/managed-claude/adapter.js";
import { ClaudeStreamConnection } from "../core/managed-claude/stream-connection.js";
import { spawnClaudeSdkProcess, type ClaudeSdkQueryFn } from "../core/managed-claude/sdk-connection.js";
import { codexAdapter } from "../core/managed-codex/adapter.js";
import { antigravityAdapter } from "../core/managed-acp/adapter.js";
import { AcpStreamConnection } from "../core/managed-acp/connection.js";
import type { RuntimeAdapter } from "../core/managed/adapter.js";
import { persistAttachment } from "../core/threads/attachments.js";

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const PNG_BYTES = Buffer.from(PNG_B64, "base64");
const GIF_B64 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

async function waitFor<T>(fn: () => T | Promise<T> | undefined | null | false, label: string, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (val) return val;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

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

/** Minimal in-memory Claude Agent SDK backing one server's Claude sessions. */
function createMockSdk() {
  const userMessages: SDKUserMessage[] = [];
  const calls: Record<string, unknown[][]> = {};
  const frames: Array<Record<string, unknown>> = [];
  const answers = new Map<string, unknown>();
  let latestNotify: (() => void) | null = null;
  const record = (name: string, args: unknown[]) => {
    (calls[name] ??= []).push(args);
  };
  const queryFn: ClaudeSdkQueryFn = ({ prompt }) => {
    let ended = false;
    let wake: (() => void) | null = null;
    const notify = () => {
      const w = wake;
      wake = null;
      w?.();
    };
    latestNotify = notify;
    void (async () => {
      for await (const msg of prompt as AsyncIterable<SDKUserMessage>) userMessages.push(msg);
    })().catch(() => {});
    async function* stream() {
      while (!ended) {
        const next = frames.shift();
        if (next) {
          yield next as never;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
    const query = stream() as unknown as Record<string, unknown>;
    Object.assign(query, {
      supportedCommands: async () => [],
      close: () => {
        ended = true;
        notify();
      },
      interrupt: async () => undefined,
      getContextUsage: async (opts: unknown) => {
        record("getContextUsage", [opts]);
        return answers.get("getContextUsage");
      },
      mcpServerStatus: async () => answers.get("mcpServerStatus") ?? [],
      reconnectMcpServer: async (name: unknown) => record("reconnectMcpServer", [name]),
      toggleMcpServer: async (name: unknown, enabled: unknown) =>
        record("toggleMcpServer", [name, enabled]),
      reloadSkills: async () => {
        record("reloadSkills", []);
        return { skills: [{ name: "deploy", description: "Deploy" }] };
      },
      rewindFiles: async (id: unknown, opts: unknown) => {
        record("rewindFiles", [id, opts]);
        return answers.get("rewindFiles") ?? { canRewind: false };
      },
      stopTask: async (id: unknown) => record("stopTask", [id]),
      backgroundTasks: async (toolUseId: unknown) => {
        record("backgroundTasks", [toolUseId]);
        return answers.get("backgroundTasks") ?? true;
      },
      supportedAgents: async () => [
        { name: "code-reviewer", description: "Reviews code", model: "inherit" },
      ],
      setMcpServers: async (servers: unknown) => {
        record("setMcpServers", [servers]);
        const res = answers.get("setMcpServers");
        return res ?? { added: Object.keys(servers as Record<string, unknown>), removed: [], errors: {} };
      },
      setMcpPermissionModeOverride: async (name: unknown, mode: unknown) => {
        record("setMcpPermissionModeOverride", [name, mode]);
        return answers.get("setMcpPermissionModeOverride") ?? {};
      },
      readMcpResource: async (server: unknown, uri: unknown) => {
        record("readMcpResource", [server, uri]);
        return answers.get("readMcpResource") ?? {
          contents: [{ uri: String(uri), mimeType: "text/plain", text: "resource body" }],
        };
      },
    });
    return query as never;
  };
  return {
    queryFn,
    userMessages,
    calls,
    push: (msg: Record<string, unknown>) => {
      frames.push(msg);
      latestNotify?.();
    },
    answer: (method: string, value: unknown) => answers.set(method, value),
  };
}

function sdkAdapter(mock: ReturnType<typeof createMockSdk>): RuntimeAdapter {
  return {
    ...claudeAdapter,
    defaultLaunch: (_db, spec) => ({ executable: "claude", args: [], env: {}, cwd: spec.workdir }),
    spawnProcess: (launch, handlers) =>
      spawnClaudeSdkProcess(launch, handlers, async () => mock.queryFn),
  };
}

/** Subscribe to one SSE stream; `events` fills in as frames arrive and `done` settles when it closes. */
function openSse(url: string, abort: AbortController): { events: LiveEventEnvelope[]; done: Promise<void> } {
  const events: LiveEventEnvelope[] = [];
  const done = (async () => {
    const res = await fetch(url, { signal: abort.signal });
    const reader = res.body!.getReader();
    abort.signal.addEventListener("abort", () => void reader.cancel().catch(() => {}), { once: true });
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done: ended, value } = await reader.read();
        if (ended) break;
        buffer += decoder.decode(value, { stream: true });
        // A TCP read can end mid-frame, so only whole lines are parsed.
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).replace(/\r$/, "");
          buffer = buffer.slice(newline + 1);
          if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)) as LiveEventEnvelope);
          newline = buffer.indexOf("\n");
        }
      }
    } catch {
      // aborted on teardown
    }
  })();
  return { events, done };
}

const JSON_HEADERS = { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID };
const post = async (url: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(url, {
    method: "POST",
    // A JSON content type without a body is itself rejected, so only send it with one.
    headers: body === undefined ? { "X-Session-Id": WEB_CONSOLE_ID, ...headers } : { ...JSON_HEADERS, ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res;
};

test("HTTP: image attachments upload, validate, serve with inert headers, and reach the runtime as image blocks", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-sdk-http-"));
  const mock = createMockSdk();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { claude: sdkAdapter(mock) }, liveFrameIntervalMs: 0 },
  });
  try {
    const created = await post(`${baseUrl}/threads`, {
      runtime: "claude",
      name: "attach",
      workdir: dataDir,
    });
    assert.equal(created.status, 201);
    const thread = ((await created.json()) as { thread: { id: string } }).thread;

    // ---- upload ----
    const up = await post(`${baseUrl}/threads/${thread.id}/attachments`, {
      attachment: { type: "image", mime_type: "image/png", name: "shot.png", data_base64: PNG_B64 },
    });
    assert.equal(up.status, 201);
    const stored = ((await up.json()) as { attachments: Array<Record<string, unknown>> }).attachments[0];
    assert.deepEqual(Object.keys(stored).sort(), ["id", "mime_type", "name", "size_bytes", "type", "url"]);
    assert.equal(stored.size_bytes, PNG_BYTES.length);
    const file = String(stored.url).split("/").pop();

    const batch = await post(`${baseUrl}/threads/${thread.id}/attachments`, {
      attachments: [
        { type: "image", mime_type: "image/png", data_base64: PNG_B64 },
        { type: "image", mime_type: "image/png", data_base64: PNG_B64 },
      ],
    });
    assert.equal(batch.status, 400, "the single-image upload route takes one image per request");

    const html = await post(`${baseUrl}/threads/${thread.id}/attachments`, {
      attachment: { type: "image", mime_type: "image/png", data_base64: Buffer.from("<script>alert(1)</script>").toString("base64") },
    });
    assert.equal(html.status, 400);
    assert.match(String(((await html.json()) as { message: string }).message), /类型不符/);

    const svg = await post(`${baseUrl}/threads/${thread.id}/attachments`, {
      attachment: { type: "image", mime_type: "image/svg+xml", data_base64: Buffer.from("<svg/>").toString("base64") },
    });
    assert.equal(svg.status, 400);

    const missingThread = await post(`${baseUrl}/threads/no-such-thread/attachments`, {
      attachment: { type: "image", mime_type: "image/png", data_base64: PNG_B64 },
    });
    assert.equal(missingThread.status, 404);

    // ---- serve ----
    const served = await fetch(`${baseUrl}${stored.url}`);
    assert.equal(served.status, 200);
    assert.equal(served.headers.get("content-type"), "image/png");
    assert.equal(served.headers.get("cache-control"), "private, max-age=3600");
    assert.equal(served.headers.get("x-content-type-options"), "nosniff");
    assert.match(served.headers.get("content-security-policy") ?? "", /sandbox/);
    assert.equal(served.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.equal(served.headers.get("content-disposition"), "inline");
    assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG_BYTES);

    for (const bad of ["..%2F..%2Fsecret.png", "notes.txt", `${file!.replace(".png", ".svg")}`, `${file!.slice(0, 8)}x.png`, "%00.png"]) {
      const res = await fetch(`${baseUrl}/threads/${thread.id}/attachments/${bad}`);
      assert.equal(res.status, 404, `must not serve ${bad}`);
    }
    const foreign = await fetch(`${baseUrl}/threads/other-thread/attachments/${file}`);
    assert.equal(foreign.status, 404, "images are scoped to their thread");

    // ---- prompt with a stored reference ----
    const prompt = await post(`${baseUrl}/threads/${thread.id}/prompt`, {
      prompt: "",
      attachments: [{ type: "image", id: stored.id, name: "renamed.png" }],
    });
    assert.equal(prompt.status, 200);
    const sent = await waitFor(() => mock.userMessages[0], "user message reaches the runtime");
    const content = sent.message.content as unknown as Array<Record<string, unknown>>;
    assert.equal(content.length, 2);
    assert.deepEqual(content[0], { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } });
    assert.deepEqual(content[1], { type: "text", text: "请查看这张图片。" }, "an image-only message gets a default prompt");

    const userEvent = (await waitFor(async () => {
      const res = await fetch(`${baseUrl}/threads/${thread.id}/events`, { headers: JSON_HEADERS });
      return ((await res.json()) as { events: ThreadEvent[] }).events.find((e) => e.type === "user");
    }, "user event")) as ThreadEvent;
    const serialized = JSON.stringify(userEvent.payload);
    assert.equal(serialized.includes(PNG_B64.slice(0, 24)), false, "image bytes never enter the event log");
    assert.deepEqual((userEvent.payload.attachments as unknown[]).map((a) => Object.keys(a as object).sort()), [
      ["id", "mime_type", "name", "size_bytes", "type", "url"],
    ]);

    // ---- validation on the prompt route ----
    const tooMany = await post(`${baseUrl}/threads/${thread.id}/prompt`, {
      prompt: "x",
      attachments: Array.from({ length: 5 }, () => ({ type: "image", mime_type: "image/png", data_base64: PNG_B64 })),
    });
    assert.equal(tooMany.status, 400);
    assert.match(String(((await tooMany.json()) as { message: string }).message), /最多附带 4 张/);

    const dangling = await post(`${baseUrl}/threads/${thread.id}/prompt`, {
      prompt: "x",
      attachments: [{ type: "image", id: "11111111-1111-4111-8111-111111111111" }],
    });
    assert.equal(dangling.status, 400, "a reference to an image that was never stored is refused");

    const empty = await post(`${baseUrl}/threads/${thread.id}/prompt`, { prompt: "   " });
    assert.equal(empty.status, 400);
    assert.equal((await post(`${baseUrl}/threads/nope/prompt`, { prompt: "x" })).status, 404);

    // The route keeps the global 2MB body limit: the larger allowance is scoped to
    // uploads. The server answers as soon as the limit is crossed and may close
    // the connection while the client is still sending, which surfaces as EPIPE.
    const oversizedOutcome = await post(`${baseUrl}/threads/${thread.id}/prompt`, {
      prompt: "x".repeat(2 * 1024 * 1024 + 16),
    }).then(
      async (res) => `${res.status} ${String(((await res.json()) as { message: string }).message)}`,
      (err: unknown) => `network ${(err as { cause?: { code?: string } }).cause?.code ?? ""}`,
    );
    assert.ok(
      /^400 .*请求体过大/.test(oversizedOutcome) || oversizedOutcome === "network EPIPE",
      `unexpected outcome: ${oversizedOutcome}`,
    );

    // The upload route accepts a maximum-size image but nothing far beyond it.
    const atLimit = Buffer.alloc(10 * 1024 * 1024);
    PNG_BYTES.copy(atLimit);
    const maxOk = await post(`${baseUrl}/threads/${thread.id}/attachments`, {
      attachment: { type: "image", mime_type: "image/png", data_base64: atLimit.toString("base64") },
    });
    assert.equal(maxOk.status, 201, "a 10MB image is accepted");
    const overLimit = Buffer.alloc(10 * 1024 * 1024 + 1);
    PNG_BYTES.copy(overLimit);
    const tooBig = await post(`${baseUrl}/threads/${thread.id}/attachments`, {
      attachment: { type: "image", mime_type: "image/png", data_base64: overLimit.toString("base64") },
    });
    assert.equal(tooBig.status, 400);
    assert.match(String(((await tooBig.json()) as { message: string }).message), /10MB/);

    // ---- abandoned uploads are collected; explicit release keeps history ----
    const attachDir = join(dataDir, "attachments", thread.id);
    const sentFile = String(stored.url).split("/").pop();
    // Age the image that was sent: it is history and must survive every sweep.
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    utimesSync(join(attachDir, sentFile), twoDaysAgo, twoDaysAgo);
    const orphan = (
      (await (
        await post(`${baseUrl}/threads/${thread.id}/attachments`, {
          attachment: { type: "image", mime_type: "image/gif", data_base64: GIF_B64 },
        })
      ).json() as { attachments: Array<{ url: string }> })
    ).attachments[0];
    const orphanFile = String(orphan.url).split("/").pop();
    utimesSync(join(attachDir, orphanFile), twoDaysAgo, twoDaysAgo);

    // The next upload sweeps the old unreferenced file and nothing else.
    await post(`${baseUrl}/threads/${thread.id}/attachments`, {
      attachment: { type: "image", mime_type: "image/png", data_base64: PNG_B64 },
    });
    assert.equal(existsSync(join(attachDir, orphanFile)), false, "an upload that never became part of a message is collected");
    assert.equal(existsSync(join(attachDir, sentFile)), true, "an image that is part of history is kept");

    // Explicit release is reference-checked and idempotent.
    const release = (name: string) =>
      fetch(`${baseUrl}/threads/${thread.id}/attachments/${name}`, {
        method: "DELETE",
        headers: { "X-Session-Id": WEB_CONSOLE_ID },
      });
    assert.deepEqual(await (await release(sentFile)).json(), { ok: true, removed: false });
    assert.deepEqual(await (await release("notes.txt")).json(), { ok: true, removed: false });
    assert.equal((await fetch(`${baseUrl}/threads/missing/attachments/${sentFile}`, { method: "DELETE", headers: { "X-Session-Id": WEB_CONSOLE_ID } })).status, 404);
    const fresh = readdirSync(attachDir).find((f) => f !== sentFile)!;
    assert.deepEqual(await (await release(fresh)).json(), { ok: true, removed: true });
    assert.equal(existsSync(join(attachDir, fresh)), false);

    // ---- deleting the thread removes its images ----
    assert.equal(readdirSync(join(dataDir, "attachments", thread.id)).length >= 2, true);
    mock.push({ type: "result", subtype: "success", is_error: false, result: "a picture" });
    const del = await fetch(`${baseUrl}/threads/${thread.id}`, {
      method: "DELETE",
      headers: { "X-Session-Id": WEB_CONSOLE_ID },
    });
    assert.equal(del.status, 200, `delete failed: ${await del.text()}`);
    assert.equal(existsSync(join(dataDir, "attachments", thread.id)), false);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("HTTP: context usage, compact, runtime MCP, skills reload, task stop and rewind routes validate input and map errors", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-sdk-http2-"));
  const mock = createMockSdk();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { claude: sdkAdapter(mock) }, liveFrameIntervalMs: 0 },
  });
  const readJson = async <T>(res: Response): Promise<T> => (await res.json()) as T;
  try {
    const thread = (await readJson<{ thread: { id: string } }>(
      await post(`${baseUrl}/threads`, { runtime: "claude", name: "routes", workdir: dataDir }),
    )).thread;
    const root = `${baseUrl}/threads/${thread.id}`;

    // ---- context usage ----
    assert.equal((await fetch(`${baseUrl}/threads/missing/context-usage`)).status, 404);
    assert.deepEqual(await readJson(await fetch(`${root}/context-usage`)), {
      thread_id: thread.id,
      supported: false,
      usage: null,
    });
    mock.answer("getContextUsage", {
      categories: [{ id: "system_prompt", name: "System prompt", tokens: 9000, kind: "used" }],
      totalTokens: 68_000,
      maxTokens: 200_000,
      percentage: 34,
      model: "claude-opus-4-6",
    });
    const usage = await readJson<{ supported: boolean; usage: { percent_used: number } }>(
      await fetch(`${root}/context-usage`),
    );
    assert.equal(usage.supported, true);
    assert.equal(usage.usage.percent_used, 34);
    assert.deepEqual(mock.calls.getContextUsage.at(-1), [{ detail: "summary" }]);

    // ---- compact ----
    assert.equal((await post(`${baseUrl}/threads/missing/compact`)).status, 404);
    const compact = await post(`${root}/compact`);
    assert.equal(compact.status, 200);
    assert.match((await readJson<{ message: string }>(compact)).message, /Claude 原生上下文压缩/);
    // Compaction is a real turn: a second request while it runs is a conflict.
    const overlapping = await post(`${root}/compact`);
    assert.equal(overlapping.status, 409);
    mock.push({ type: "result", subtype: "success", is_error: false, result: "compacted" });
    await waitFor(() => mock.userMessages.some((m) => m.message.content === "/compact"), "compact delivered");

    // ---- runtime MCP ----
    const unknownServer = "no-such-server";
    assert.equal((await fetch(`${baseUrl}/threads/missing/mcp-servers`)).status, 404);
    mock.answer("mcpServerStatus", [
      { name: "github", status: "connected", config: { env: { TOKEN: "ghp_secret" } } },
      { name: "plugin:Notion:notion", status: "needs-auth" },
    ]);
    const servers = await readJson<{ supported: boolean; servers: unknown[] }>(await fetch(`${root}/mcp-servers`));
    assert.equal(servers.supported, true);
    assert.equal(JSON.stringify(servers).includes("ghp_secret"), false);
    assert.equal(servers.servers.length, 2);

    const colonName = encodeURIComponent("plugin:Notion:notion");
    assert.equal((await post(`${root}/mcp-servers/${colonName}/reconnect`)).status, 200);
    assert.deepEqual(mock.calls.reconnectMcpServer, [["plugin:Notion:notion"]]);
    assert.equal((await post(`${root}/mcp-servers/${unknownServer}/reconnect`)).status, 404);
    assert.equal((await post(`${root}/mcp-servers/${encodeURIComponent("..%2Fetc")}/reconnect`)).status, 400, "a name with path or escape characters is refused before it reaches the runtime");
    assert.equal((await post(`${root}/mcp-servers/${colonName}/toggle`, { enabled: "false" })).status, 400, "enabled must be a real boolean");
    assert.equal((await post(`${root}/mcp-servers/${colonName}/toggle`)).status, 400);
    assert.equal((await post(`${root}/mcp-servers/${colonName}/toggle`, { enabled: false })).status, 200);
    assert.deepEqual(mock.calls.toggleMcpServer, [["plugin:Notion:notion", false]]);

    const skills = await readJson<{ supported: boolean; skills: string[] }>(await post(`${root}/reload-skills`));
    assert.deepEqual([skills.supported, skills.skills], [true, ["deploy"]]);

    // ---- rate-limit changes reach the usage route ----
    mock.push({
      type: "rate_limit_event",
      rate_limit_info: { status: "allowed_warning", rateLimitType: "five_hour", utilization: 86 },
    });
    const limited = await waitFor(
      async () => {
        const res = await readJson<{ supported: boolean; usage: { rate_limits: Array<{ status: string; utilization: number | null }> } | null }>(
          await fetch(`${root}/context-usage`),
        );
        return res.usage?.rate_limits.some((r) => r.status === "allowed_warning") ? res : undefined;
      },
      "rate-limit usage",
    );
    assert.equal(limited.supported, true);
    assert.equal(limited.usage?.rate_limits.at(-1)?.utilization, 86);

    // ---- background task stop ----
    mock.push({ type: "system", subtype: "task_started", task_id: "bg-1", description: "audit" });
    assert.equal((await post(`${root}/tasks/${encodeURIComponent("bad id")}/stop`)).status, 400);
    assert.equal((await post(`${root}/tasks/${encodeURIComponent("unknown")}/stop`)).status, 404);
    const stopped = await post(`${root}/tasks/bg-1/stop`);
    assert.equal(stopped.status, 200, await stopped.text());
    assert.deepEqual(mock.calls.stopTask, [["bg-1"]]);
    assert.equal((await post(`${root}/tasks/bg-1/stop`)).status, 404, "a task can only be stopped once");

    // ---- rewind ----
    const id = "3f2a9c12-7b4e-4d1a-9c66-0a5f4e3b2d10";
    assert.equal((await post(`${root}/rewind-files`, { user_message_id: "../x" })).status, 400);
    assert.equal((await post(`${root}/rewind-files`, { user_message_id: "not-a-uuid" })).status, 404, "a well-formed id that never opened a turn is simply not found");
    assert.equal((await post(`${root}/rewind-files`, { user_message_id: id, dry_run: true })).status, 404, "no checkpoint carries this id");
    assert.equal((await post(`${baseUrl}/threads/missing/rewind-files`, { user_message_id: id })).status, 404);

    // Everything above reports "not found" for an unknown thread as well.
    assert.equal((await post(`${baseUrl}/threads/missing/reload-skills`)).status, 404);
    assert.equal((await post(`${baseUrl}/threads/missing/tasks/a/stop`)).status, 404);
    assert.equal((await post(`${baseUrl}/threads/missing/mcp-servers/a/toggle`, { enabled: true })).status, 404);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("HTTP + SSE: streamed frames reach live subscribers as ephemeral thread.event payloads and never as replayable events", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-sdk-sse-"));
  const mock = createMockSdk();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { claude: sdkAdapter(mock) }, liveFrameIntervalMs: 0 },
  });
  const abort = new AbortController();
  try {
    const thread = (await (await post(`${baseUrl}/threads`, { runtime: "claude", name: "sse", workdir: dataDir })).json() as {
      thread: { id: string };
    }).thread;

    const stream = openSse(`${baseUrl}/live/events?thread_id=${thread.id}`, abort);

    await post(`${baseUrl}/threads/${thread.id}/prompt`, { prompt: "stream" });
    await waitFor(() => mock.userMessages.length === 1, "prompt delivered");
    mock.push({
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "live " } },
    });
    mock.push({ type: "tool_progress", tool_use_id: "toolu_1", tool_name: "Bash", elapsed_time_seconds: 1 });
    mock.push({ type: "assistant", message: { content: [{ type: "text", text: "live done" }] } });
    mock.push({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "live done",
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 0 },
      total_cost_usd: 0.01,
    });

    const frames = await waitFor(
      () => {
        const found = stream.events.filter((ev) => ev.payload.ephemeral === true);
        return found.length >= 3 ? found : undefined;
      },
      "ephemeral frames over SSE",
    );
    const kinds = frames.map(
      (ev) => (ev.payload.event as { type: string; payload: { phase?: string } }).payload.phase ?? "",
    );
    assert.deepEqual(kinds, ["delta", "progress", "token_usage"]);
    for (const ev of frames) {
      assert.equal(ev.thread_id, thread.id);
      assert.equal(ev.type, "thread.event");
      const frame = ev.payload.event as { seq: number; ephemeral: true; after_seq: number };
      assert.equal(frame.ephemeral, true);
      assert.ok(frame.seq < 0);
      assert.ok(frame.after_seq > 0);
    }
    await waitFor(() => stream.events.some((ev) => ev.type === "thread.updated" && ev.payload.action === "turn_finished"), "turn finished");

    // A late subscriber replaying from 0 gets the durable events only.
    abort.abort();
    await stream.done;
    const replayAbort = new AbortController();
    const replay = openSse(`${baseUrl}/live/events?thread_id=${thread.id}`, replayAbort);
    await waitFor(() => replay.events.some((ev) => ev.type === "thread.updated"), "replayed history");
    replayAbort.abort();
    await replay.done;
    assert.equal(JSON.stringify(replay.events).includes('"ephemeral":true'), false, "streamed frames are not part of the replay ring");
    assert.ok(replay.events.some((ev) => ev.type === "thread.event" && ev.payload.ephemeral !== true), "durable events are replayed");
    assert.equal(
      (await (await fetch(`${baseUrl}/threads/${thread.id}/events`, { headers: JSON_HEADERS })).json() as { events: ThreadEvent[] }).events.some(
        (e) => e.payload.phase === "delta",
      ),
      false,
    );
  } finally {
    abort.abort();
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("each runtime receives prompt images in its native shape", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-sdk-shapes-"));
  try {
    const stored = persistAttachment(dataDir, "thr-1", { type: "image", mime_type: "image/png", data_base64: PNG_B64 });
    const attachments = [{ path: join(dataDir, "attachments", "thr-1", `${stored.id}.png`), mime_type: "image/png" as const, name: "shot" }];

    // Claude (stream-json transport): Anthropic image blocks ahead of the text block.
    // The Agent SDK transport builds the same blocks and is covered end-to-end above.
    const claudeFrames: string[] = [];
    const claudeStream = new ClaudeStreamConnection({ write: (f) => claudeFrames.push(f), close: () => {} }, {}, {});
    await claudeAdapter.startTurn(claudeStream, "sess", { text: "describe", attachments });
    claudeStream.close();
    const claudeUser = claudeFrames.map((f) => JSON.parse(f) as { message?: { content?: unknown } }).find((f) => f.message);
    assert.deepEqual(claudeUser?.message?.content, [
      { type: "image", source: { type: "base64", media_type: "image/png", data: PNG_B64 } },
      { type: "text", text: "describe" },
    ]);

    // Codex app-server: a localImage item next to the text item.
    let codexParams: unknown;
    await codexAdapter.startTurn(
      { request: async (_m: string, p?: unknown) => ((codexParams = p), { turn: { id: "t" } }), respond: () => {} },
      "sess",
      { text: "describe", attachments },
    );
    assert.deepEqual((codexParams as { input: unknown[] }).input, [
      { type: "text", text: "describe", text_elements: [] },
      { type: "localImage", path: attachments[0].path },
    ]);

    // ACP: an image content block ahead of the text block in session/prompt.
    const written: string[] = [];
    const acp = new AcpStreamConnection({ write: (frame) => written.push(frame), close: () => {} }, {}, {});
    await acp.request("acp/turn_start", { sessionId: "sess", text: "describe", attachments });
    const promptFrame = written.map((w) => JSON.parse(w) as { method?: string; params?: { prompt?: unknown } }).find((f) => f.method === "session/prompt");
    assert.deepEqual(promptFrame?.params?.prompt, [
      { type: "image", mimeType: "image/png", data: PNG_B64 },
      { type: "text", text: "describe" },
    ]);
    acp.close();

    // Without attachments nothing changes for any runtime.
    let plain: unknown;
    await antigravityAdapter.startTurn(
      { request: async (_m: string, p?: unknown) => ((plain = p), { turnId: "t" }), respond: () => {} },
      "sess",
      { text: "plain" },
    );
    assert.equal("attachments" in (plain as object), false);
  } finally {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

/**
 * Minimal fake of the Claude Agent SDK's top-level session functions for the
 * pass-1 HTTP routes (subagent transcripts, native fork, metadata sync).
 */
function createHttpClaudeSessions() {
  const calls: Record<string, unknown[][]> = {};
  const record = (op: string, args: unknown[]) => {
    (calls[op] ??= []).push(args);
  };
  const forkResults = new Map<string, { sessionId: string }>();
  const subagents = new Map<string, string[]>();
  const subagentMessages = new Map<string, unknown[]>();
  return {
    calls,
    forkResults,
    subagents,
    subagentMessages,
    forkSession: async (sessionId: string, options?: unknown) => {
      record("forkSession", [sessionId, options]);
      const res = forkResults.get(sessionId);
      if (!res) throw new Error("session not found");
      return res;
    },
    renameSession: async (sessionId: string, title: string, options?: unknown) => {
      record("renameSession", [sessionId, title, options]);
    },
    tagSession: async (sessionId: string, tag: string | null, options?: unknown) => {
      record("tagSession", [sessionId, tag, options]);
    },
    archiveSession: async (sessionId: string, options?: unknown) => {
      record("archiveSession", [sessionId, options]);
    },
    unarchiveSession: async (sessionId: string, options?: unknown) => {
      record("unarchiveSession", [sessionId, options]);
    },
    deleteSession: async (sessionId: string, options?: unknown) => {
      record("deleteSession", [sessionId, options]);
    },
    listSubagents: async (sessionId: string, options?: unknown) => {
      record("listSubagents", [sessionId, options]);
      return subagents.get(sessionId) ?? [];
    },
    getSubagentMessages: async (sessionId: string, agentId: string, options?: unknown) => {
      record("getSubagentMessages", [sessionId, agentId, options]);
      return subagentMessages.get(`${sessionId}/${agentId}`) ?? [];
    },
  };
}

test("HTTP: pass-1 routes — background tasks, agents/subagents, dynamic MCP, permission mode, OAuth, resource, tag/archive, revert/shell, fork and prewarm", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-sdk-http-p1-"));
  const mock = createMockSdk();
  const sessions = createHttpClaudeSessions();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: {
      adapters: { claude: sdkAdapter(mock) },
      liveFrameIntervalMs: 0,
      claudeSessionLoader: async () => sessions,
    },
  });
  const readJson = async <T>(res: Response): Promise<T> => (await res.json()) as T;
  try {
    const thread = (
      await readJson<{ thread: { id: string; agent: string | null } }>(
        await post(`${baseUrl}/threads`, {
          runtime: "claude",
          name: "p1",
          workdir: dataDir,
          agent: "code-reviewer",
        }),
      )
    ).thread;
    assert.equal(thread.agent, "code-reviewer");
    const root = `${baseUrl}/threads/${thread.id}`;

    // ---- one-click background tasks ----
    assert.equal((await post(`${baseUrl}/threads/missing/tasks/background`)).status, 404);
    const backgrounded = await readJson<{ backgrounded: boolean; supported: boolean }>(
      await post(`${root}/tasks/background`),
    );
    assert.deepEqual([backgrounded.backgrounded, backgrounded.supported], [true, true]);
    assert.deepEqual(mock.calls.backgroundTasks, [[undefined]]);
    const targeted = await post(`${root}/tasks/background`, { tool_use_id: "toolu_2" });
    assert.equal(targeted.status, 200);
    assert.deepEqual(mock.calls.backgroundTasks.at(-1), ["toolu_2"]);

    // ---- subagent definitions ----
    const agents = await readJson<{ supported: boolean; agents: Array<{ name: string }> }>(
      await fetch(`${root}/agents`),
    );
    assert.deepEqual(
      [agents.supported, agents.agents.map((a) => a.name)],
      [true, ["code-reviewer"]],
    );

    // ---- subagent transcripts ----
    const detail = await readJson<{ thread: { provider_thread_id: string | null } }>(
      await fetch(`${root}`),
    );
    const providerId = detail.thread.provider_thread_id!;
    sessions.subagents.set(providerId, ["agent-1"]);
    sessions.subagentMessages.set(`${providerId}/agent-1`, [
      { type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "on it" }] } },
    ]);
    const subagents = await readJson<{ supported: boolean; subagents: Array<{ agent_id: string }> }>(
      await fetch(`${root}/subagents`),
    );
    assert.deepEqual([subagents.supported, subagents.subagents.map((s) => s.agent_id)], [true, ["agent-1"]]);
    const messages = await readJson<{ messages: Array<{ uuid: string; type: string }> }>(
      await fetch(`${root}/subagents/agent-1/messages`),
    );
    assert.deepEqual(messages.messages.map((m) => [m.uuid, m.type]), [["a1", "assistant"]]);
    assert.equal((await fetch(`${root}/subagents/${encodeURIComponent("../x")}/messages`)).status, 400);

    // ---- dynamic MCP servers ----
    const putMcpServers = (servers: unknown) =>
      fetch(`${root}/mcp/servers`, {
        method: "PUT",
        headers: JSON_HEADERS,
        body: JSON.stringify({ servers }),
      });
    assert.equal((await putMcpServers([])).status, 400, "servers must be an object");
    assert.equal((await putMcpServers("nope")).status, 400);
    const set = await readJson<{ ok: boolean; supported: boolean; added: string[] }>(
      await putMcpServers({ fs: { type: "stdio", command: "npx", args: ["-y", "server-fs"] } }),
    );
    assert.deepEqual([set.supported, set.ok, set.added], [true, true, ["fs"]]);

    // ---- per-server permission override ----
    mock.answer("mcpServerStatus", [{ name: "github", status: "connected" }]);
    assert.equal(
      (await post(`${root}/mcp/servers/github/permission-mode`, { mode: "auto!" })).status,
      400,
    );
    const perm = await readJson<{ ok: boolean; supported: boolean }>(
      await post(`${root}/mcp/servers/github/permission-mode`, { mode: "auto" }),
    );
    assert.deepEqual([perm.ok, perm.supported], [true, true]);
    assert.deepEqual(mock.calls.setMcpPermissionModeOverride, [["github", "auto"]]);
    assert.equal((await post(`${root}/mcp/servers/unknown/permission-mode`, { mode: "auto" })).status, 404);
    const clearedRes = await post(`${root}/mcp/servers/github/permission-mode`, { mode: null });
    assert.equal(clearedRes.status, 200);
    const cleared = await readJson<{ ok: boolean }>(clearedRes);
    assert.deepEqual([cleared.ok, mock.calls.setMcpPermissionModeOverride.at(-1)], [true, ["github", null]]);

    // ---- OAuth login (Codex-only control; Claude returns 409) ----
    const oauthRes = await post(`${root}/mcp/servers/github/oauth-login`);
    assert.equal(oauthRes.status, 409);

    // ---- resource read ----
    assert.equal((await fetch(`${root}/mcp/servers/github/resource`)).status, 400, "uri is required");
    const resource = await readJson<{ ok: boolean; contents: Array<{ uri: string; text: string }> }>(
      await fetch(`${root}/mcp/servers/github/resource?uri=${encodeURIComponent("ui://widget")}`),
    );
    assert.equal(resource.contents[0].text, "resource body");
    assert.deepEqual(mock.calls.readMcpResource.at(-1), ["github", "ui://widget"]);

    // ---- native fork while live (refused by single-writer lock) ----
    assert.equal((await post(`${root}/fork`, { native_fork: true })).status, 409);

    // ---- tag & archive ----
    const tagged = await readJson<{ thread: { tag: string | null } }>(
      await post(`${root}/tag`, { tag: "core" }),
    );
    assert.equal(tagged.thread.tag, "core");
    assert.deepEqual(sessions.calls.tagSession.at(-1)?.slice(0, 2), [providerId, "core"]);
    const untagged = await readJson<{ thread: { tag: string | null } }>(
      await post(`${root}/tag`, { tag: null }),
    );
    assert.equal(untagged.thread.tag, null);
    assert.equal((await post(`${root}/tag`, { tag: 42 })).status, 400);

    assert.equal((await post(`${root}/archive`, { archived: "yes" })).status, 400);
    const archived = await readJson<{ thread: { archived: boolean } }>(
      await post(`${root}/archive`, { archived: true }),
    );
    assert.equal(archived.thread.archived, true);
    assert.ok((sessions.calls.archiveSession ?? []).length >= 1, "archive synced to the SDK session");
    // Archived threads hide from the default list, return with the opt-in …
    const listDefault = await readJson<{ threads: Array<{ id: string }> }>(
      await fetch(`${baseUrl}/threads`, { headers: { "X-Session-Id": WEB_CONSOLE_ID } }),
    );
    assert.equal(listDefault.threads.some((t) => t.id === thread.id), false);
    const listAll = await readJson<{ threads: Array<{ id: string }> }>(
      await fetch(`${baseUrl}/threads?include_archived=1`, { headers: { "X-Session-Id": WEB_CONSOLE_ID } }),
    );
    assert.ok(listAll.threads.some((t) => t.id === thread.id));
    const unarchived = await readJson<{ thread: { archived: boolean } }>(
      await post(`${root}/archive`, { archived: false }),
    );
    assert.equal(unarchived.thread.archived, false);

    // ---- revert & shell are Codex-only surfaces ----
    assert.equal((await post(`${root}/revert`, { num_turns: 1 })).status, 409);
    assert.equal((await post(`${root}/shell`, { command: "ls" })).status, 409);
    assert.equal((await post(`${root}/shell`, { command: " " })).status, 400);

    // ---- native fork once stopped ----
    // Archiving stopped the source thread, so the directory write lock is clear.
    // The mock session store has no fork recorded for this session, so the
    // native attempt falls back cleanly to a fresh session.
    const forked = await readJson<{ thread: { id: string }; native: boolean }>(
      await post(`${root}/fork`, { native_fork: true, name: "HTTP fork", up_to_message_id: null }),
    );
    assert.equal(forked.native, false);
    assert.equal(forked.thread.id !== thread.id, true);
    assert.equal((await post(`${baseUrl}/threads/missing/fork`, {})).status, 404);

    // ---- prewarm is strictly disabled under tests ----
    const prewarm = await readJson<{ ok: boolean; prewarmed: boolean; reason?: string }>(
      await post(`${baseUrl}/runtime/prewarm`),
    );
    assert.equal(prewarm.ok, true);
    assert.equal(prewarm.prewarmed, false);
    assert.match(prewarm.reason ?? "", /disabled under tests/);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
