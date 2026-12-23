import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, SlashCommandItem } from "@conflux/shared";

const dom = new JSDOM("<!doctype html><html><body><div id=\"root\"></div></body></html>", {
  url: "http://localhost:3120/",
});
const g = globalThis as Record<string, unknown>;
g.window = dom.window;
g.document = dom.window.document;
Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
g.HTMLElement = dom.window.HTMLElement;
g.Element = dom.window.Element;
g.Node = dom.window.Node;
g.Event = dom.window.Event;
g.CustomEvent = dom.window.CustomEvent;
g.MouseEvent = dom.window.MouseEvent;
g.KeyboardEvent = dom.window.KeyboardEvent;
g.localStorage = dom.window.localStorage;
g.sessionStorage = dom.window.sessionStorage;
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");
const { clearThreadEphemeralState } = await import("../src/thread-ephemeral-store.ts");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

const TID = "t-steer";

interface RecordedCall {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeThread(overrides: Partial<AgentThread>): AgentThread {
  return {
    id: TID,
    project_id: 1,
    name: "Busy-Worker",
    runtime: "claude",
    kind: "managed",
    origin: "managed",
    workdir: "/repo/app",
    worktree_path: null,
    worktree_branch: "main",
    base_branch: "main",
    model: null,
    instructions: null,
    extra_env: null,
    approval_mode: "ask",
    incoming_call_mode: "auto",
    state: "running",
    live: true,
    host: "win-dev",
    provider_thread_id: "prov-1",
    active_turn_id: "turn-1",
    pid: 4321,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-23T02:00:00Z",
    created_at: "2026-12-23T01:00:00Z",
    updated_at: "2026-12-23T02:00:00Z",
    supports_steer: true,
    ...overrides,
  };
}

const SAMPLE_COMMANDS: SlashCommandItem[] = [
  {
    name: "code-review",
    description: "多维度代码审查",
    argument_hint: "[参数或说明]",
    source: "skill",
    scope: "project",
    skill_path: "/repo/app/.codex/skills/code-review/SKILL.md",
  },
];

/**
 * Mounts a busy (`state: "running"`) managed thread whose composer routes
 * Enter / the send button through `handleSend("steer")`, then records every
 * `/steer` and `/prompt` POST for assertions.
 */
function mountBusyComposer(opts: {
  thread?: AgentThread;
  steerResponse?: () => Response;
  promptResponse?: () => Response;
}) {
  const thread = opts.thread ?? makeThread({});
  const calls: RecordedCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ url, method, body });
    if (url.includes(`/threads/${thread.id}/events`)) return jsonRes({ events: [], next_seq: 0 });
    if (url.includes(`/threads/${thread.id}/commands`)) {
      return jsonRes({ thread_id: thread.id, runtime: thread.runtime, commands: SAMPLE_COMMANDS });
    }
    if (url.includes(`/threads/${thread.id}/steer`) && method === "POST") {
      return opts.steerResponse?.() ?? jsonRes({ accepted: true });
    }
    if (url.includes(`/threads/${thread.id}/prompt`) && method === "POST") {
      return opts.promptResponse?.() ?? jsonRes({ run: null });
    }
    if (url.includes(`/threads/${thread.id}/attachments`) && method === "POST") {
      return jsonRes(
        {
          attachments: [
            {
              type: "image",
              id: "11111111-2222-4333-8444-555555555555",
              name: "shot",
              mime_type: "image/png",
              url: `/threads/${thread.id}/attachments/11111111-2222-4333-8444-555555555555.png`,
              size_bytes: 68,
            },
          ],
        },
        201,
      );
    }
    if (url.includes(`/threads/${thread.id}`) && method === "GET") {
      return jsonRes({ thread, runs: [], checkpoints: [], pending_approvals: [] });
    }
    if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
    return jsonRes({});
  }) as typeof fetch;
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0, refetchInterval: false } },
  });
  activeClients.push(qc);
  const view = render(
    React.createElement(
      QueryClientProvider,
      { client: qc },
      React.createElement(AgentWorkbench, {
        threadId: thread.id,
        cliProbes: [],
        allThreads: [thread],
        peerCalls: [],
        onResolveApproval: () => {},
        onSelectThread: () => {},
        forkModalOpen: false,
        onSetForkModalOpen: () => {},
      }),
    ),
  );
  return { view, calls, thread };
}

const steerPosts = (calls: RecordedCall[]) =>
  calls.filter((c) => c.url.includes(`/steer`) && c.method === "POST");
const promptPosts = (calls: RecordedCall[]) =>
  calls.filter((c) => c.url.includes(`/prompt`) && c.method === "POST");

describe("steer fallback to queue when accepted:false (#586)", () => {
  beforeEach(() => {
    dom.window.sessionStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    while (activeClients.length > 0) {
      const qc = activeClients.pop();
      if (qc) {
        await qc.cancelQueries();
        qc.clear();
      }
    }
    globalThis.fetch = originalFetch;
    clearThreadEphemeralState(TID);
  });

  it("accepted:true steers without queueing and clears the draft", async () => {
    const { view, calls } = mountBusyComposer({});
    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "改用 pnpm 吧" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => assert.equal(steerPosts(calls).length, 1, "steer POST sent once"));
    await waitFor(() => assert.equal(input.value, "", "draft cleared"));
    assert.deepEqual(steerPosts(calls)[0].body, { text: "改用 pnpm 吧" });
    assert.equal(promptPosts(calls).length, 0, "no queue fallback for an accepted steer");
  });

  it("accepted:false falls back to the exact queued submission, then clears the draft", async () => {
    const { view, calls } = mountBusyComposer({
      steerResponse: () => jsonRes({ accepted: false, reason: "no active turn" }),
    });
    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "改用 pnpm 吧" } });
    fireEvent.click(view.getByTestId("composer-send-btn"));

    await waitFor(() => assert.equal(promptPosts(calls).length, 1, "fallback queued the prompt"));
    assert.deepEqual(promptPosts(calls)[0].body, { prompt: "改用 pnpm 吧", delivery_mode: "queue" });
    await waitFor(() => assert.equal(input.value, "", "draft cleared once the queued fallback landed"));
    assert.match(
      view.getByTestId("agent-workbench").textContent ?? "",
      /本轮已结束，消息已加入下一轮队列/,
      "fallback announces the demotion from steer to queue",
    );
  });

  it("accepted:false with a failing fallback keeps the draft and surfaces the error", async () => {
    const { view, calls } = mountBusyComposer({
      steerResponse: () => jsonRes({ accepted: false, reason: "no active turn" }),
      promptResponse: () => jsonRes({ message: "排队通道不可用" }, 500),
    });
    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "改用 pnpm 吧" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      assert.match(
        view.getByTestId("agent-workbench").textContent ?? "",
        /排队通道不可用/,
        "error banner visible",
      ),
    );
    assert.equal(promptPosts(calls).length, 1);
    assert.equal(input.value, "改用 pnpm 吧", "failed fallback keeps the draft for retry");
    assert.doesNotMatch(
      view.getByTestId("agent-workbench").textContent ?? "",
      /已加入下一轮队列/,
      "no success notice when the fallback itself failed",
    );
  });

  it("a failed steer request never double-sends and keeps the draft", async () => {
    const { view, calls } = mountBusyComposer({
      steerResponse: () => jsonRes({ message: "steer 通道已断开" }, 500),
    });
    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "改用 pnpm 吧" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() =>
      assert.match(
        view.getByTestId("agent-workbench").textContent ?? "",
        /steer 通道已断开/,
        "error banner visible",
      ),
    );
    assert.equal(promptPosts(calls).length, 0, "no blind double-send when steer itself errors");
    assert.equal(input.value, "改用 pnpm 吧", "draft preserved for retry");
  });

  it("preserves native Codex $skill references on the queued fallback", async () => {
    const { view, calls } = mountBusyComposer({
      thread: makeThread({ runtime: "codex" }),
      steerResponse: () => jsonRes({ accepted: false, reason: "no active turn" }),
    });
    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    // The $-popover appearing proves the commands (skills) query has resolved,
    // so the fallback below can collect native skill references.
    fireEvent.change(input, { target: { value: "先用 $co" } });
    await view.findByTestId("codex-skill-popover");

    fireEvent.change(input, { target: { value: "先用 $code-review 检查变更" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => assert.equal(promptPosts(calls).length, 1, "fallback queued the prompt"));
    assert.deepEqual(promptPosts(calls)[0].body, {
      prompt: "先用 $code-review 检查变更",
      delivery_mode: "queue",
      skills: [{ name: "code-review", path: "/repo/app/.codex/skills/code-review/SKILL.md" }],
    });
  });

  it("a busy send with an image bypasses steer entirely and queues the upload", async () => {
    const pngBytes = new Uint8Array(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const png = new dom.window.File([pngBytes as unknown as Blob], "shot.png", { type: "image/png" });
    const { view, calls } = mountBusyComposer({});
    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    fireEvent.paste(input, { clipboardData: { files: [png], types: ["Files"], getData: () => "" } });
    await view.findByTestId("composer-attachment-chip");
    fireEvent.change(input, { target: { value: "看下这张图" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => assert.equal(promptPosts(calls).length, 1, "queued send with attachment"));
    assert.equal(steerPosts(calls).length, 0, "images ride a queued turn; steer is never attempted");
    const body = promptPosts(calls)[0].body as {
      prompt: string;
      delivery_mode: string;
      attachments: Array<{ type: string; name: string }>;
    };
    assert.equal(body.prompt, "看下这张图");
    assert.equal(body.delivery_mode, "queue");
    assert.equal(body.attachments.length, 1, "stored image reference travels on the queued turn");
    assert.equal(
      calls.filter((c) => c.method === "POST" && c.url.includes("/attachments")).length,
      1,
      "the image is uploaded exactly once",
    );
  });

  it("keeps pasted long-text chips inside the exact steer and fallback submission", async () => {
    const bigText = Array.from({ length: 300 }, (_, i) => `line-${i + 1}`).join("\n");
    const { view, calls } = mountBusyComposer({
      steerResponse: () => jsonRes({ accepted: false, reason: "no active turn" }),
    });
    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    fireEvent.paste(input, {
      clipboardData: { files: [], types: ["text/plain"], getData: () => bigText },
    });
    await view.findByTestId("composer-pasted-strip");
    fireEvent.change(input, { target: { value: "总结一下" } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => assert.equal(promptPosts(calls).length, 1, "fallback queued the prompt"));
    assert.deepEqual(steerPosts(calls)[0].body, { text: `${bigText}\n\n总结一下` });
    assert.deepEqual(promptPosts(calls)[0].body, {
      prompt: `${bigText}\n\n总结一下`,
      delivery_mode: "queue",
    });
  });
});
