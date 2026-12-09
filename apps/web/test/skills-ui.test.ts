import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillInventoryResponse } from "@conflux/shared";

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
g.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
g.IS_REACT_ACT_ENVIRONMENT = true;

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { SkillsView } = await import("../src/components/SkillsView.tsx");
const { ActivityRail } = await import("../src/components/ActivityRail.tsx");

const originalFetch = globalThis.fetch;

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0 } },
  });
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  dom.window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("Local Skill Manager UI", () => {
  it("ActivityRail exposes dedicated Skills screen button", () => {
    const screens: string[] = [];
    const view = render(
      React.createElement(ActivityRail, {
        screen: "skills",
        activeCallCount: 0,
        sidebarCollapsed: false,
        onSelectScreen: (s) => screens.push(s),
        onOpenHistory: () => {},
        onOpenConnect: () => {},
        onToggleTheme: () => {},
        onToggleSidebar: () => {},
      }),
    );
    fireEvent.click(view.getByTestId("rail-skills-btn"));
    assert.deepEqual(screens, ["skills"]);
  });

  it("filters by Agent x Global/Project, displays deployment map, and performs deploy, toggle, edit, and delete", async () => {
    const inventory: SkillInventoryResponse = {
      scanned_at: "2026-12-07T00:00:00Z",
      projects: [
        { id: 1, name: "muiltchat", root_path: "C:\\Projects\\muiltchat" },
        { id: 2, name: "mica", root_path: "C:\\Projects\\mica" },
      ],
      skills: [
        {
          skill_name: "interview-me",
          description: "Extract true intent before coding",
          agents: ["shared", "claude"],
          scopes: ["global", "project"],
          enabled_count: 2,
          disabled_count: 0,
          deployments: [
            {
              id: "shared:global:global:on:interview-me",
              skill_name: "interview-me",
              dir_name: "interview-me",
              agent: "shared",
              scope: "global",
              project_id: null,
              project_name: null,
              project_root: null,
              skill_dir: "C:\\Users\\u\\.agents\\skills\\interview-me",
              skill_file: "C:\\Users\\u\\.agents\\skills\\interview-me\\SKILL.md",
              enabled: true,
              is_symlink: false,
              content_hash: "aaaa1111bbbb",
              sync_state: "canonical",
              updated_at: "2026-12-07T00:00:00Z",
            },
            {
              id: "claude:project:1:on:interview-me",
              skill_name: "interview-me",
              dir_name: "interview-me",
              agent: "claude",
              scope: "project",
              project_id: 1,
              project_name: "muiltchat",
              project_root: "C:\\Projects\\muiltchat",
              skill_dir: "C:\\Projects\\muiltchat\\.claude\\skills\\interview-me",
              skill_file: "C:\\Projects\\muiltchat\\.claude\\skills\\interview-me\\SKILL.md",
              enabled: true,
              is_symlink: false,
              content_hash: "cccc2222dddd",
              sync_state: "customized",
              updated_at: "2026-12-07T00:00:00Z",
            },
          ],
        },
        {
          skill_name: "codex-only",
          description: "Codex specific workflow",
          agents: ["codex"],
          scopes: ["global"],
          enabled_count: 1,
          disabled_count: 0,
          deployments: [
            {
              id: "codex:global:global:on:codex-only",
              skill_name: "codex-only",
              dir_name: "codex-only",
              agent: "codex",
              scope: "global",
              project_id: null,
              project_name: null,
              project_root: null,
              skill_dir: "C:\\Users\\u\\.codex\\skills\\codex-only",
              skill_file: "C:\\Users\\u\\.codex\\skills\\codex-only\\SKILL.md",
              enabled: true,
              is_symlink: false,
              content_hash: "eeee3333ffff",
              sync_state: "canonical",
              updated_at: "2026-12-07T00:00:00Z",
            },
          ],
        },
      ],
    };

    const calls: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url.endsWith("/skills") && method === "GET") {
        return jsonRes(inventory);
      }
      if (url.includes("/skills/content") && method === "GET") {
        return jsonRes({
          skill_file: "C:\\Users\\u\\.agents\\skills\\interview-me\\SKILL.md",
          content: "# Interview Me\nAsk one question at a time.",
          content_hash: "aaaa1111bbbb",
          updated_at: "2026-12-07T00:00:00Z",
        });
      }
      if (url.endsWith("/skills/content") && method === "PUT") {
        return jsonRes({
          skill_file: body.skill_file,
          content: body.content,
          content_hash: "999988887777",
          updated_at: "2026-12-07T00:01:00Z",
        });
      }
      if (url.endsWith("/skills/deploy") && method === "POST") {
        return jsonRes({
          target_dir: "C:\\Projects\\mica\\.claude\\skills\\interview-me",
          target_file: "C:\\Projects\\mica\\.claude\\skills\\interview-me\\SKILL.md",
          overwritten: false,
        });
      }
      if (url.endsWith("/skills/toggle") && method === "POST") {
        return jsonRes({ skill_dir: body.skill_dir, enabled: body.enabled });
      }
      if (url.endsWith("/skills/deployment") && method === "DELETE") {
        return jsonRes({ deleted: body.skill_dir });
      }
      return jsonRes({});
    }) as typeof fetch;

    const view = render(withQueryClient(React.createElement(SkillsView)));

    await waitFor(() => {
      assert.ok(view.getByTestId("skill-row-interview-me"));
      assert.ok(view.getByTestId("skill-row-codex-only"));
      assert.ok(view.getByTestId("skill-deployment-map"));
      assert.ok(view.getByText("已本地定制"));
      assert.ok(view.getByText("Ask one question at a time."));
    });

    // Filter by Agent = codex
    fireEvent.click(view.getByTestId("skills-filter-agent-codex"));
    assert.equal(view.queryByTestId("skill-row-interview-me"), null);
    assert.ok(view.getByTestId("skill-row-codex-only"));

    // Reset Agent = all, filter Scope = project
    fireEvent.click(view.getByTestId("skills-filter-agent-all"));
    fireEvent.click(view.getByTestId("skills-filter-scope-project"));
    assert.ok(view.getByTestId("skill-row-interview-me"));
    assert.equal(view.queryByTestId("skill-row-codex-only"), null);

    // Copy deploy to project mica (id=2)
    fireEvent.change(view.getByTestId("skill-deploy-project-select"), { target: { value: "2" } });
    fireEvent.click(view.getByTestId("skill-deploy-submit-btn"));
    await waitFor(() => {
      assert.ok(
        calls.some(
          (c) =>
            c.method === "POST" &&
            c.url.endsWith("/skills/deploy") &&
            (c.body as { project_id?: number }).project_id === 2,
        ),
      );
    });

    // Toggle disable on project deployment
    fireEvent.click(view.getByTestId("skill-toggle-btn-claude:project:1:on:interview-me"));
    await waitFor(() => {
      assert.ok(
        calls.some(
          (c) =>
            c.method === "POST" &&
            c.url.endsWith("/skills/toggle") &&
            (c.body as { enabled?: boolean }).enabled === false,
        ),
      );
    });

    // Edit & save SKILL.md
    fireEvent.click(view.getByTestId("skill-edit-toggle-btn"));
    fireEvent.change(view.getByTestId("skill-content-editor"), {
      target: { value: "# Updated Skill\nNew content" },
    });
    fireEvent.click(view.getByTestId("skill-save-content-btn"));
    await waitFor(() => {
      assert.ok(
        calls.some(
          (c) =>
            c.method === "PUT" &&
            c.url.endsWith("/skills/content") &&
            (c.body as { content?: string }).content === "# Updated Skill\nNew content",
        ),
      );
    });

    // Two-step delete confirmation
    fireEvent.click(view.getByTestId("skill-delete-btn-claude:project:1:on:interview-me"));
    fireEvent.click(view.getByTestId("skill-confirm-delete-btn-claude:project:1:on:interview-me"));
    await waitFor(() => {
      assert.ok(calls.some((c) => c.method === "DELETE" && c.url.endsWith("/skills/deployment")));
    });
  });
});
