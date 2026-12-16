import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Options as ClaudeSdkOptions,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import { WEB_CONSOLE_ID, type LiveEventEnvelope } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { claudeAdapter } from "../core/managed-claude/adapter.js";
import { spawnClaudeSdkProcess, type ClaudeSdkQueryFn } from "../core/managed-claude/sdk-connection.js";
import type { RuntimeAdapter } from "../core/managed/adapter.js";

async function waitFor<T>(
  fn: () => T | Promise<T> | undefined | null | false,
  label: string,
  timeoutMs = 8000,
): Promise<T> {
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

/** Lean Claude Agent SDK mock with the Pass 2 control surface. */
function createMockSdk() {
  let capturedOptions: ClaudeSdkOptions | undefined;
  let elicitationCb: ((
    request: Record<string, unknown>,
    opts: { signal: AbortSignal },
  ) => Promise<{ action: string; content?: Record<string, unknown> } | null>) | null = null;
  const calls: Record<string, unknown[][]> = {};
  const frames: Array<Record<string, unknown>> = [];
  const answers = new Map<string, unknown>();
  let wake: (() => void) | null = null;
  let ended = false;
  const record = (name: string, args: unknown[]) => {
    (calls[name] ??= []).push(args);
  };
  const queryFn: ClaudeSdkQueryFn = ({ prompt, options }) => {
    capturedOptions = options;
    elicitationCb = (options as ClaudeSdkOptions & { onElicitation?: typeof elicitationCb }).onElicitation ?? null;
    void (async () => {
      for await (const _msg of prompt as AsyncIterable<SDKUserMessage>) {
        // drain
      }
    })().catch(() => {});
    const notify = () => {
      const w = wake;
      wake = null;
      w?.();
    };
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
      accountInfo: async () => {
        record("accountInfo", []);
        return (
          answers.get("accountInfo") ?? {
            email: "http@example.com",
            subscriptionType: "max20",
            tokenSource: "oauth",
          }
        );
      },
      setMaxThinkingTokens: async (tokens: unknown, display: unknown) => {
        record("setMaxThinkingTokens", [tokens, display]);
      },
      applyFlagSettings: async (settings: unknown) => {
        record("applyFlagSettings", [settings]);
      },
      initializationResult: async () => {
        record("initializationResult", []);
        return {
          output_style: "concise",
          available_output_styles: ["default", "concise", "explanatory"],
        };
      },
      reloadOutputStyles: async () => {
        record("reloadOutputStyles", []);
      },
      updateSettings: async (source: unknown, settings: unknown) => {
        record("updateSettings", [source, settings]);
      },
    });
    return query as never;
  };
  return {
    queryFn,
    options: () => capturedOptions,
    calls: (method: string) => calls[method] ?? [],
    push: (msg: Record<string, unknown>) => {
      frames.push(msg);
      wake?.();
    },
    elicit: (request: Record<string, unknown>) => {
      if (!elicitationCb) throw new Error("onElicitation not wired");
      return elicitationCb(request, { signal: new AbortController().signal });
    },
  };
}

function sdkAdapter(mock: ReturnType<typeof createMockSdk>): RuntimeAdapter {
  return {
    ...claudeAdapter,
    defaultLaunch: (_db, spec) => ({
      executable: "claude",
      args: [],
      env: {},
      cwd: spec.workdir,
      sdkOptions: {
        model: spec.model,
        effort: null,
        appendSystemPrompt: spec.instructions,
        resumeSessionId: null,
        agent: spec.agent ?? null,
        agents: spec.agents ?? null,
        maxBudgetUsd: spec.max_budget_usd ?? null,
        maxTurns: spec.max_turns ?? null,
        fallbackModel: spec.fallback_model ?? null,
        thinkingDisplay:
          spec.thinking_display && spec.thinking_display !== "omitted" ? "summarized" : spec.thinking_display ?? null,
        additionalDirectories: spec.additional_directories ?? null,
        sandboxEnabled: spec.sandbox_enabled === true,
        outputSchema: spec.output_schema ?? null,
      },
    }),
    spawnProcess: (launch, handlers) =>
      spawnClaudeSdkProcess(launch, handlers, async () => mock.queryFn),
  };
}

const JSON_HEADERS = { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID };
const post = async (url: string, body?: unknown) =>
  fetch(url, {
    method: "POST",
    headers: body === undefined ? { "X-Session-Id": WEB_CONSOLE_ID } : JSON_HEADERS,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

/** Subscribe to one SSE stream for elicitation events. */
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

test("HTTP: guardrails on POST /threads validate, persist and reach the SDK", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-http-"));
  const mock = createMockSdk();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { claude: sdkAdapter(mock) }, liveFrameIntervalMs: 0 },
  });
  const sseAbort = new AbortController();
  const sse = openSse(`${baseUrl}/live/events`, sseAbort);
  try {
    const bad = await post(`${baseUrl}/threads`, {
      runtime: "claude",
      workdir: dataDir,
      max_budget_usd: 0,
    });
    assert.equal(bad.status, 400);
    assert.match(String(((await bad.json()) as { message: string }).message), /max_budget_usd/);

    const badDirs = await post(`${baseUrl}/threads`, {
      runtime: "claude",
      workdir: dataDir,
      additional_dirs: ["/definitely/missing/dir"],
    });
    assert.equal(badDirs.status, 400);
    assert.match(String(((await badDirs.json()) as { message: string }).message), /additional_dirs/);

    const created = await post(`${baseUrl}/threads`, {
      runtime: "claude",
      workdir: dataDir,
      max_budget_usd: 3,
      max_turns: 12,
      fallback_model: "claude-haiku-5-5",
      thinking_display: "summarized",
      sandbox_enabled: true,
    });
    assert.equal(created.status, 201);
    const thread = ((await created.json()) as { thread: { id: string; sandbox_enabled?: boolean } }).thread;
    assert.equal(thread.sandbox_enabled, true);
    const options = await waitFor(() => mock.options(), "sdk options");
    assert.equal(options.maxBudgetUsd, 3);
    assert.equal(options.maxTurns, 12);
    assert.equal(options.fallbackModel, "claude-haiku-5-5");
    assert.deepEqual(options.sandbox, { enabled: true });
    assert.deepEqual(options.thinking, { type: "adaptive", display: "summarized" });
    void sse;
  } finally {
    sseAbort.abort();
    await app.close();
  }
});

test("HTTP: elicitation respond route answers the SDK and 404s unknown requests", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-http-"));
  const mock = createMockSdk();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: { adapters: { claude: sdkAdapter(mock) }, liveFrameIntervalMs: 0 },
  });
  const sseAbort = new AbortController();
  const sse = openSse(`${baseUrl}/live/events`, sseAbort);
  try {
    const created = await post(`${baseUrl}/threads`, { runtime: "claude", workdir: dataDir });
    const thread = ((await created.json()) as { thread: { id: string } }).thread;

    const elicitPromise = mock.elicit({
      serverName: "github",
      message: "哪个仓库？",
      mode: "form",
      requestedSchema: {
        type: "object",
        properties: { repo: { type: "string", title: "仓库" } },
        required: ["repo"],
      },
    });
    const requested = await waitFor(
      () => sse.events.find((e) => e.type === "thread.elicitation.requested"),
      "requested over SSE",
    );
    const requestId = (requested.payload.elicitation as { request_id: string }).request_id;

    const detail = (await (
      await fetch(`${baseUrl}/threads/${thread.id}`, { headers: JSON_HEADERS })
    ).json()) as { pending_elicitations?: Array<{ request_id: string; server_name: string }> };
    assert.equal(detail.pending_elicitations?.length, 1);
    assert.equal(detail.pending_elicitations![0].server_name, "github");

    const badAction = await post(`${baseUrl}/threads/${thread.id}/elicitations/${requestId}/respond`, {
      action: "maybe",
    });
    assert.equal(badAction.status, 400);

    const missing = await post(`${baseUrl}/threads/${thread.id}/elicitations/nope/respond`, {
      action: "cancel",
    });
    assert.equal(missing.status, 404);

    const res = await post(`${baseUrl}/threads/${thread.id}/elicitations/${encodeURIComponent(requestId)}/respond`, {
      action: "accept",
      content: { repo: "conflux" },
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await elicitPromise, { action: "accept", content: { repo: "conflux" } });
    const resolved = await waitFor(
      () => sse.events.find((e) => e.type === "thread.elicitation.resolved"),
      "resolved over SSE",
    );
    assert.equal((resolved.payload as { action: string }).action, "accept");

    // URL-mode elicitation must accept without a form content body.
    const urlElicitPromise = mock.elicit({
      serverName: "oauth-server",
      message: "Authorize in browser",
      mode: "url",
      url: "https://example.com/oauth",
    });
    const urlReqEvent = await waitFor(
      () =>
        sse.events.find(
          (e) =>
            e.type === "thread.elicitation.requested" &&
            (e.payload.elicitation as { server_name?: string } | undefined)?.server_name === "oauth-server",
        ),
      "url elicitation requested over SSE",
    );
    const urlReqId = (urlReqEvent.payload.elicitation as { request_id: string }).request_id;
    const urlRes = await post(
      `${baseUrl}/threads/${thread.id}/elicitations/${encodeURIComponent(urlReqId)}/respond`,
      { action: "accept" },
    );
    assert.equal(urlRes.status, 200);
    assert.deepEqual(await urlElicitPromise, { action: "accept" });
  } finally {
    sseAbort.abort();
    await app.close();
  }
});

test("HTTP: account, thinking, flag-settings and review routes", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "parity2-http-"));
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
    const created = await post(`${baseUrl}/threads`, { runtime: "claude", workdir: dataDir });
    const thread = ((await created.json()) as { thread: { id: string } }).thread;

    // ---- account ----
    const account = await (
      await fetch(`${baseUrl}/threads/${thread.id}/account`, { headers: JSON_HEADERS })
    ).json();
    assert.equal(account.supported, true);
    assert.equal(account.account.email, "http@example.com");
    assert.equal(account.account.plan, "max20");
    assert.equal(account.account.auth_mode, "oauth");

    // ---- thinking ----
    const badThinking = await post(`${baseUrl}/threads/${thread.id}/thinking`, {
      max_thinking_tokens: 1.5,
    });
    assert.equal(badThinking.status, 400);
    const noFields = await post(`${baseUrl}/threads/${thread.id}/thinking`, {});
    assert.equal(noFields.status, 400);
    const thinking = await post(`${baseUrl}/threads/${thread.id}/thinking`, {
      max_thinking_tokens: 4096,
      thinking_display: "highlights",
    });
    assert.equal(thinking.status, 200);
    const thinkingBody = (await thinking.json()) as { ok: boolean; supported: boolean };
    assert.equal(thinkingBody.supported, true);
    assert.equal(thinkingBody.ok, true);
    await waitFor(() => mock.calls("setMaxThinkingTokens").length > 0, "setMaxThinkingTokens");
    assert.deepEqual(mock.calls("setMaxThinkingTokens")[0], [4096, "highlights"]);

    // ---- flag settings (allowlisted keys only + console-only guard) ----
    const badSettings = await post(`${baseUrl}/threads/${thread.id}/flag-settings`, {});
    assert.equal(badSettings.status, 400);
    const blockedEnv = await post(`${baseUrl}/threads/${thread.id}/flag-settings`, {
      settings: { env: { FEATURE_X: "1" } },
    });
    assert.equal(blockedEnv.status, 400);
    const nonConsole = await fetch(`${baseUrl}/threads/${thread.id}/flag-settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Session-Id": "agent-other" },
      body: JSON.stringify({ settings: { effortLevel: "high" } }),
    });
    assert.equal(nonConsole.status, 403);
    const flags = await post(`${baseUrl}/threads/${thread.id}/flag-settings`, {
      settings: { effortLevel: "high", fastMode: true },
    });
    assert.equal(flags.status, 200);
    await waitFor(() => mock.calls("applyFlagSettings").length > 0, "applyFlagSettings");
    assert.deepEqual(mock.calls("applyFlagSettings")[0], [{ effortLevel: "high", fastMode: true }]);

    // ---- output-styles (A1) ----
    const styles = (await (
      await fetch(`${baseUrl}/threads/${thread.id}/output-styles`, { headers: JSON_HEADERS })
    ).json()) as { supported: boolean; current_style: string | null; available_styles: string[] };
    assert.equal(styles.supported, true);
    assert.equal(styles.current_style, "concise");
    assert.deepEqual(styles.available_styles, ["default", "concise", "explanatory"]);

    const nonConsoleReload = await fetch(`${baseUrl}/threads/${thread.id}/output-styles/reload`, {
      method: "POST",
      headers: { "X-Session-Id": "agent-other" },
    });
    assert.equal(nonConsoleReload.status, 403);
    const reloaded = await post(`${baseUrl}/threads/${thread.id}/output-styles/reload`, {});
    assert.equal(reloaded.status, 200);
    assert.equal(((await reloaded.json()) as { ok: boolean }).ok, true);
    assert.equal(mock.calls("reloadOutputStyles").length, 1);

    // ---- persistent updateSettings (B5) ----
    const nonConsoleSettings = await fetch(`${baseUrl}/threads/${thread.id}/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Session-Id": "agent-other" },
      body: JSON.stringify({ source: "localSettings", settings: { fastMode: true } }),
    });
    assert.equal(nonConsoleSettings.status, 403);
    const badSource = await post(`${baseUrl}/threads/${thread.id}/settings`, {
      source: "managedSettings",
      settings: { fastMode: true },
    });
    assert.equal(badSource.status, 400);
    const persisted = await post(`${baseUrl}/threads/${thread.id}/settings`, {
      source: "localSettings",
      settings: { fastMode: true, outputStyle: "concise" },
    });
    assert.equal(persisted.status, 200);
    assert.equal(((await persisted.json()) as { ok: boolean }).ok, true);
    assert.deepEqual(mock.calls("updateSettings")[0], [
      "localSettings",
      { fastMode: true, outputStyle: "concise" },
    ]);

    // ---- review: Claude threads answer 409 (Codex-only surface) ----
    const review = await post(`${baseUrl}/threads/${thread.id}/review`, {
      target: { type: "uncommitted" },
    });
    assert.equal(review.status, 409);
    assert.match(String(((await review.json()) as { message: string }).message), /Codex/);
    const badTarget = await post(`${baseUrl}/threads/${thread.id}/review`, { target: { type: "nope" } });
    assert.equal(badTarget.status, 400);
    const unknownThread = await post(`${baseUrl}/threads/does-not-exist/review`, {
      target: { type: "uncommitted" },
    });
    assert.equal(unknownThread.status, 404);

    // ---- PUT /threads/:id/sdk-config (1M context beta toggle) ----
    const nonConsoleSdk = await fetch(`${baseUrl}/threads/${thread.id}/sdk-config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Session-Id": "agent-other" },
      body: JSON.stringify({ sdk_config: { betas: ["context-1m-2025-08-07"] } }),
    });
    assert.equal(nonConsoleSdk.status, 403);
    const badBeta = await fetch(`${baseUrl}/threads/${thread.id}/sdk-config`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({ sdk_config: { betas: ["unknown-beta"] } }),
    });
    assert.equal(badBeta.status, 400);
    const ok1m = await fetch(`${baseUrl}/threads/${thread.id}/sdk-config`, {
      method: "PUT",
      headers: JSON_HEADERS,
      body: JSON.stringify({ sdk_config: { betas: ["context-1m-2025-08-07"] } }),
    });
    assert.equal(ok1m.status, 200);
    const ok1mBody = (await ok1m.json()) as { ok: boolean; thread: { sdk_config?: { betas?: string[] } } };
    assert.equal(ok1mBody.ok, true);
    assert.deepEqual(ok1mBody.thread.sdk_config?.betas, ["context-1m-2025-08-07"]);
  } finally {
    await app.close();
  }
});
