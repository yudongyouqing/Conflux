import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentThread, SlashCommandItem } from "@conflux/shared";
import {
  buildCodexSkillOptions,
  collectCodexTurnSkills,
  extractDollarSkillTrigger,
  filterCodexSkillOptions,
  insertDollarSkillToken,
} from "../src/codex-skills.ts";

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
g.React = React;
g.IS_REACT_ACT_ENVIRONMENT = true;
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { AgentWorkbench } = await import("../src/components/AgentWorkbench.tsx");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0, refetchInterval: false } },
  });
  activeClients.push(qc);
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function makeThread(overrides: Partial<AgentThread>): AgentThread {
  return {
    id: "t-codex",
    project_id: 1,
    name: "Codex-Worker",
    runtime: "codex",
    kind: "managed",
    origin: "managed",
    workdir: "/repo/app",
    worktree_path: null,
    worktree_branch: "main",
    base_branch: "main",
    pr_url: null,
    model: "gpt-5.3-codex",
    instructions: null,
    extra_env: null,
    approval_mode: "ask",
    incoming_call_mode: "auto",
    state: "idle",
    live: true,
    host: "win-dev",
    provider_thread_id: "prov-codex-1",
    external_session_id: null,
    active_turn_id: null,
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    mica_pane_id: null,
    last_seen_at: "2026-12-22T02:00:00Z",
    created_at: "2026-12-22T01:00:00Z",
    updated_at: "2026-12-22T02:00:00Z",
    ...overrides,
  };
}

const SAMPLE_COMMANDS: SlashCommandItem[] = [
  {
    name: "compact",
    description: "压缩当前 Codex 会话上下文（原生 RPC）",
    source: "runtime",
    native_rpc: true,
  },
  {
    name: "code-review",
    description: "多维度代码审查",
    argument_hint: "[参数或说明]",
    source: "skill",
    scope: "project",
    skill_path: "/repo/app/.codex/skills/code-review/SKILL.md",
  },
  {
    name: "tdd",
    description: "红绿重构测试驱动开发",
    argument_hint: "[参数或说明]",
    source: "skill",
    scope: "global",
    skill_path: "/home/user/.agents/skills/tdd/SKILL.md",
  },
  {
    name: "export",
    description: "导出当前会话为 Markdown 交接文档并复制",
    source: "host",
  },
];

describe("codex-skills pure helpers", () => {
  it("extracts options with skill_path and filters by query rank", () => {
    const opts = buildCodexSkillOptions(SAMPLE_COMMANDS);
    assert.equal(opts.length, 2);
    assert.deepEqual(
      opts.map((o) => o.name),
      ["code-review", "tdd"],
    );
    const ranked = filterCodexSkillOptions(opts, "review");
    assert.deepEqual(
      ranked.map((o) => o.name),
      ["code-review"],
    );
  });

  it("detects $ triggers at start, after whitespace, and after CJK punctuation, but not mid-word", () => {
    assert.equal(extractDollarSkillTrigger("$"), "");
    assert.equal(extractDollarSkillTrigger("帮我用 $code"), "code");
    assert.equal(extractDollarSkillTrigger("先看下，$td"), "td");
    assert.equal(extractDollarSkillTrigger("price is 100$"), null);
    assert.equal(extractDollarSkillTrigger("foo$bar"), null);
    assert.equal(extractDollarSkillTrigger("$code-review "), null);
  });

  it("inserts $skill token preserving prefix and collects deduplicated turn skills", () => {
    assert.equal(insertDollarSkillToken("帮我用 $cod", "code-review"), "帮我用 $code-review ");
    assert.equal(insertDollarSkillToken("$", "tdd"), "$tdd ");

    const opts = buildCodexSkillOptions(SAMPLE_COMMANDS);
    const resolved = collectCodexTurnSkills(
      "先用 $code-review 检查，再用 $TDD. 补测试；重复 $code-review 且忽略 $100 和 $unknown。",
      opts,
    );
    assert.deepEqual(resolved, [
      { name: "code-review", path: "/repo/app/.codex/skills/code-review/SKILL.md" },
      { name: "tdd", path: "/home/user/.agents/skills/tdd/SKILL.md" },
    ]);
  });
});

describe("AgentWorkbench Codex $skill autocomplete and native turn/start injection", () => {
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
  });

  it("opens $skill popover on Codex thread, inserts via Enter, and sends native skills array on prompt", async () => {
    const codexThread = makeThread({ id: "t-codex", runtime: "codex" });
    const promptsSent: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/threads/t-codex/events")) {
        return jsonRes({ events: [], next_seq: 0 });
      }
      if (url.includes("/threads/t-codex/commands")) {
        return jsonRes({ thread_id: "t-codex", runtime: "codex", commands: SAMPLE_COMMANDS });
      }
      if (url.includes("/threads/t-codex/prompt") && method === "POST") {
        promptsSent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonRes({ run: null });
      }
      if (url.includes("/threads/t-codex") && method === "GET") {
        return jsonRes({ thread: codexThread, runs: [], checkpoints: [], pending_approvals: [] });
      }
      if (url.includes("/settings/takeover")) {
        return jsonRes({ takeover_mode: "resume_wait" });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "t-codex",
          cliProbes: [],
          allThreads: [codexThread],
          peerCalls: [],
          onResolveApproval: () => {},
          onSelectThread: () => {},
        }),
      ),
    );

    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    // Wait until commands query resolves so skill options are available
    fireEvent.change(input, { target: { value: "帮我用 $rev" } });

    await waitFor(() => {
      assert.ok(view.queryByTestId("codex-skill-popover"));
      assert.ok(view.queryByTestId("codex-skill-option-code-review"));
      assert.equal(view.queryByTestId("codex-skill-option-tdd"), null);
    });

    // Pressing Enter while popover is open inserts `$code-review ` without sending yet
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      assert.equal(input.value, "帮我用 $code-review ");
      assert.equal(view.queryByTestId("codex-skill-popover"), null);
    });
    assert.equal(promptsSent.length, 0);

    // Append a second skill via $tdd and send
    fireEvent.change(input, { target: { value: "帮我用 $code-review 和 $tdd 检查变更" } });
    fireEvent.click(view.getByTestId("composer-send-btn"));

    await waitFor(() => {
      assert.equal(promptsSent.length, 1);
    });
    assert.equal(promptsSent[0].prompt, "帮我用 $code-review 和 $tdd 检查变更");
    assert.deepEqual(promptsSent[0].skills, [
      { name: "code-review", path: "/repo/app/.codex/skills/code-review/SKILL.md" },
      { name: "tdd", path: "/home/user/.agents/skills/tdd/SKILL.md" },
    ]);
  });

  it("inserts $skill prefix when selecting a skill from the / menu on a Codex thread", async () => {
    const codexThread = makeThread({ id: "t-codex-slash", runtime: "codex" });

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/threads/t-codex-slash/events")) return jsonRes({ events: [], next_seq: 0 });
      if (url.includes("/threads/t-codex-slash/commands")) {
        return jsonRes({ thread_id: "t-codex-slash", runtime: "codex", commands: SAMPLE_COMMANDS });
      }
      if (url.includes("/threads/t-codex-slash")) {
        return jsonRes({ thread: codexThread, runs: [], checkpoints: [], pending_approvals: [] });
      }
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "t-codex-slash",
          cliProbes: [],
          allThreads: [codexThread],
          peerCalls: [],
          onResolveApproval: () => {},
          onSelectThread: () => {},
        }),
      ),
    );

    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "/code" } });

    const option = await view.findByTestId("slash-cmd-option-code-review");
    assert.match(option.textContent ?? "", /\$code-review/);
    fireEvent.click(option);
    await waitFor(() => {
      assert.equal(input.value, "$code-review ");
    });
  });

  it("does not trigger $skill popover or attach skills on non-Codex (Claude) threads", async () => {
    const claudeThread = makeThread({
      id: "t-claude",
      name: "Claude-Lead",
      runtime: "claude",
      model: "claude-sonnet-4-6",
    });
    const promptsSent: Array<Record<string, unknown>> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.includes("/threads/t-claude/events")) return jsonRes({ events: [], next_seq: 0 });
      if (url.includes("/threads/t-claude/commands")) {
        return jsonRes({ thread_id: "t-claude", runtime: "claude", commands: SAMPLE_COMMANDS });
      }
      if (url.includes("/threads/t-claude/prompt") && method === "POST") {
        promptsSent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return jsonRes({ run: null });
      }
      if (url.includes("/threads/t-claude") && method === "GET") {
        return jsonRes({ thread: claudeThread, runs: [], checkpoints: [], pending_approvals: [] });
      }
      if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
      return jsonRes({});
    }) as typeof fetch;

    const view = render(
      withQueryClient(
        React.createElement(AgentWorkbench, {
          threadId: "t-claude",
          cliProbes: [],
          allThreads: [claudeThread],
          peerCalls: [],
          onResolveApproval: () => {},
          onSelectThread: () => {},
        }),
      ),
    );

    const input = (await view.findByTestId("workbench-composer-input")) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "$code-review 检查" } });
    assert.equal(view.queryByTestId("codex-skill-popover"), null);

    fireEvent.click(view.getByTestId("composer-send-btn"));
    await waitFor(() => {
      assert.equal(promptsSent.length, 1);
    });
    assert.equal(promptsSent[0].skills, undefined);
  });
});
