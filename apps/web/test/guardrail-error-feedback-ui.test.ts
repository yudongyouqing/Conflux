import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CliProbeEntry, Graph, Message, RuntimeSettings } from "@conflux/shared";

// Bootstrap JSDOM before importing @testing-library/react
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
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
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { LiveMeshGraph } = await import("../src/components/LiveMeshGraph.tsx");
const { SettingsView } = await import("../src/components/SettingsView.tsx");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];
const PROBES: CliProbeEntry[] = [];

const BASE_SETTINGS: RuntimeSettings = {
  claude_path: "claude",
  codex_path: "codex",
  antigravity_path: "agy",
  acp_path: "",
  mica_path: "mica",
  max_autonomous_hops: 5,
  pair_cooldown_ms: 2000,
};

interface FetchCall {
  url: string;
  method: string;
  body: unknown;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function withQueryClient(node: React.ReactElement) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 0, gcTime: 0 } },
  });
  activeClients.push(qc);
  return React.createElement(QueryClientProvider, { client: qc }, node);
}

function renderSettings(overrides?: {
  settings?: Partial<RuntimeSettings>;
  failSettingsFetch?: boolean;
}) {
  const calls: FetchCall[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit = {}) => {
    const url = String(input);
    const text = typeof init.body === "string" ? init.body : undefined;
    const call: FetchCall = {
      url,
      method: init.method ?? "GET",
      body: text ? (JSON.parse(text) as unknown) : undefined,
    };
    calls.push(call);
    if (overrides?.failSettingsFetch && url === "/settings") {
      return jsonRes({ code: "ERR", message: "boom" }, 500);
    }
    if (url.includes("/settings/takeover")) return jsonRes({ takeover_mode: "resume_wait" });
    if (url.includes("/federation/nodes")) {
      return jsonRes({
        nodes: [],
        settings: { manual_peers: [], has_secret: false, auto_discovery: true },
      });
    }
    if (url.includes("/mica/status")) {
      return jsonRes({ available: false, running: false, executable: "mica", panes: [] });
    }
    if (url.includes("/appearance/media")) return jsonRes({ items: [] });
    if (url.includes("/system/network")) {
      return jsonRes({ hostname: "local", addresses: [], preferred_ip: "127.0.0.1", port: 9527 });
    }
    if (url === "/settings" && (init.method ?? "GET") === "PUT") {
      const body = (call.body ?? {}) as Partial<RuntimeSettings>;
      return jsonRes({ settings: { ...BASE_SETTINGS, ...overrides?.settings, ...body } });
    }
    if (url.includes("/runtimes/probe")) {
      return jsonRes({ code: "ERR", message: "CLI 探测失败（测试桩）" }, 500);
    }
    return jsonRes({ settings: { ...BASE_SETTINGS, ...overrides?.settings } });
  }) as typeof fetch;
  const view = render(
    withQueryClient(
      React.createElement(SettingsView, { cliProbes: PROBES, onSelectTheme: () => {} }),
    ),
  );
  return { view, calls };
}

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

describe("SettingsView guardrail bounds & reprobe error feedback", () => {
  it("clamps hops to 1-20 on blur, explains the adjustment, and saves the clamped value", async () => {
    const { view, calls } = renderSettings();
    const hops = await view.findByTestId("settings-max-hops-input");
    assert.equal((hops as HTMLInputElement).min, "1");
    assert.equal((hops as HTMLInputElement).max, "20", "UI cap must mirror the server's 20-hop bound");

    fireEvent.change(hops, { target: { value: "30" } });
    fireEvent.blur(hops);
    assert.equal((hops as HTMLInputElement).value, "20");
    const hint = view.getByTestId("settings-guardrail-hint");
    assert.match(hint.textContent ?? "", /20/);
    assert.equal(hint.getAttribute("role"), "alert");

    await view.findByTestId("settings-save-bar");
    fireEvent.click(view.getByTestId("settings-save-btn"));
    await view.findByTestId("settings-notice");
    const put = calls.find((c) => c.url === "/settings" && c.method === "PUT");
    assert.ok(put, "saving must reach PUT /settings");
    assert.equal((put.body as Partial<RuntimeSettings>).max_autonomous_hops, 20);
    // The clamped value sticks in the form instead of snapping back to the 5 baseline.
    assert.equal((view.getByTestId("settings-max-hops-input") as HTMLInputElement).value, "20");
    // Saving consumes the clamp notice — it must not linger as stale advice.
    assert.equal(view.queryByTestId("settings-guardrail-hint"), null);
  });

  it("clamps cooldown to 0-60000 ms on blur, explains the adjustment, and saves the clamped value", async () => {
    const { view, calls } = renderSettings();
    const cooldown = await view.findByTestId("settings-pair-cooldown-input");
    assert.equal((cooldown as HTMLInputElement).min, "0");
    assert.equal(
      (cooldown as HTMLInputElement).max,
      "60000",
      "cooldown input needs the same 60s cap the server enforces",
    );

    fireEvent.change(cooldown, { target: { value: "120000" } });
    fireEvent.blur(cooldown);
    assert.equal((cooldown as HTMLInputElement).value, "60000");
    assert.match(view.getByTestId("settings-guardrail-hint").textContent ?? "", /60000/);

    await view.findByTestId("settings-save-bar");
    fireEvent.click(view.getByTestId("settings-save-btn"));
    await view.findByTestId("settings-notice");
    const put = calls.find((c) => c.url === "/settings" && c.method === "PUT");
    assert.ok(put);
    assert.equal((put.body as Partial<RuntimeSettings>).pair_cooldown_ms, 60000);
    assert.equal(
      (view.getByTestId("settings-pair-cooldown-input") as HTMLInputElement).value,
      "60000",
      "the clamped cooldown sticks after save",
    );
  });

  it("clamps below-minimum and fractional drafts to the lower bound / whole milliseconds with an explanation", async () => {
    const { view } = renderSettings();
    const hops = await view.findByTestId("settings-max-hops-input");
    const cooldown = await view.findByTestId("settings-pair-cooldown-input");

    fireEvent.change(hops, { target: { value: "0" } });
    fireEvent.blur(hops);
    assert.equal((hops as HTMLInputElement).value, "1");
    assert.match(view.getByTestId("settings-guardrail-hint").textContent ?? "", /已调整为 1/);

    fireEvent.change(cooldown, { target: { value: "-3" } });
    fireEvent.blur(cooldown);
    assert.equal((cooldown as HTMLInputElement).value, "0");
    assert.match(view.getByTestId("settings-guardrail-hint").textContent ?? "", /已调整为 0/);

    fireEvent.change(cooldown, { target: { value: "1500.7" } });
    fireEvent.blur(cooldown);
    assert.equal((cooldown as HTMLInputElement).value, "1500");
    assert.match(view.getByTestId("settings-guardrail-hint").textContent ?? "", /1500/);
  });

  it("restoring the form drops pending drafts and the guardrail hint", async () => {
    const { view } = renderSettings();
    const hops = await view.findByTestId("settings-max-hops-input");

    fireEvent.change(hops, { target: { value: "30" } });
    fireEvent.blur(hops);
    await view.findByTestId("settings-save-bar");
    // Leave an uncommitted draft on top of the dirty form, then hit 还原.
    fireEvent.change(hops, { target: { value: "15" } });
    fireEvent.click(view.getByTestId("settings-reset-btn"));

    assert.equal((hops as HTMLInputElement).value, "5", "reset restores the stored baseline, not the draft");
    assert.equal(view.queryByTestId("settings-guardrail-hint"), null);
    await waitFor(() => assert.equal(view.queryByTestId("settings-save-bar"), null));
  });

  it("shows a load-error alert instead of an empty guardrails section when GET /settings fails", async () => {
    const { view } = renderSettings({ failSettingsFetch: true });
    const alert = await view.findByTestId("settings-load-error");
    assert.equal(alert.getAttribute("role"), "alert");
    assert.equal(view.queryByTestId("settings-max-hops-input"), null);
    assert.equal(view.queryByTestId("settings-pair-cooldown-input"), null);
  });

  it("rejects a fractional hops draft with an inline explanation and keeps the stored value", async () => {
    const { view, calls } = renderSettings();
    const hops = await view.findByTestId("settings-max-hops-input");

    // Number inputs never hold letters (browsers sanitize to empty), so the
    // reachable invalid input is a non-integer like 7.5.
    fireEvent.change(hops, { target: { value: "7.5" } });
    fireEvent.blur(hops);
    assert.equal((hops as HTMLInputElement).value, "5", "invalid drafts revert to the stored value");
    assert.match(view.getByTestId("settings-guardrail-hint").textContent ?? "", /整数/);
    // An all-invalid edit never marks the form dirty, so no save happens.
    await waitFor(() => {
      assert.equal(view.queryByTestId("settings-save-bar"), null);
      assert.equal(calls.find((c) => c.method === "PUT"), undefined);
    });

    // A follow-up valid commit clears the stale hint.
    fireEvent.change(hops, { target: { value: "7" } });
    fireEvent.blur(hops);
    assert.equal((hops as HTMLInputElement).value, "7");
    await waitFor(() => assert.equal(view.queryByTestId("settings-guardrail-hint"), null));

    // Clearing the field and blurring also reverts with an explicit notice
    // (this is how browser badInput, e.g. letters, reaches the blur handler).
    fireEvent.change(hops, { target: { value: "" } });
    fireEvent.blur(hops);
    assert.equal((hops as HTMLInputElement).value, "7");
    assert.match(view.getByTestId("settings-guardrail-hint").textContent ?? "", /不能为空/);
  });

  it("surfaces a failed CLI reprobe as the danger notice and re-enables the button", async () => {
    const { view } = renderSettings();
    const reprobeBtn = await view.findByRole("button", { name: /重新探测/ });
    fireEvent.click(reprobeBtn);
    const notice = await view.findByTestId("settings-error-notice");
    assert.match(notice.textContent ?? "", /CLI 探测失败/);
    assert.equal(notice.getAttribute("role"), "alert");
    await waitFor(() => assert.equal(reprobeBtn.hasAttribute("disabled"), false));
    assert.equal(view.queryByTestId("settings-notice"), null, "failed probe must not show the green toast");
  });
});

const MESH_GRAPH: Graph = {
  nodes: [
    {
      id: "local-lead",
      name: "Local-Lead",
      kind: "managed",
      runtime: "claude",
      state: "idle",
      host: "win-dev",
      incoming_call_mode: "auto",
      project_id: 1,
      project_name: "app",
      workdir: "C:\\repo\\app",
      worktree_branch: "main",
      pending_approvals: 0,
      context_count: 0,
      room_ids: [],
      live: true,
    },
    {
      id: "remote::mac-1::worker-1",
      name: "Remote-Mac",
      kind: "managed",
      runtime: "codex",
      state: "idle",
      host: "studio-mac",
      incoming_call_mode: "ask",
      project_id: null,
      project_name: null,
      workdir: "/Users/dev/app",
      worktree_branch: "feat/remote",
      pending_approvals: 0,
      context_count: 0,
      room_ids: [],
      live: true,
      remote_node_id: "mac-1",
    },
  ],
  edges: [
    {
      id: 1,
      from: "local-lead",
      to: "remote::mac-1::worker-1",
      weight: 2,
      last_interact_at: "2026-12-22T03:00:00Z",
      last_message: "反向确认配置",
      last_message_id: 202,
      last_status: "awaiting_approval",
      trace_id: "tr_1",
      hop_count: 2,
    },
  ],
};

const AWAITING_CALL: Message = {
  id: 202,
  edge_id: 1,
  from_session: "remote::mac-1::worker-1",
  to_session: "local-lead",
  from_name: "Remote-Mac",
  to_name: "Local-Lead",
  from_host: "studio-mac",
  question: "反向确认配置",
  reply: null,
  status: "awaiting_approval",
  room_id: null,
  trace_id: "tr_1",
  hop_count: 2,
  created_at: "2026-12-22T03:00:00Z",
  replied_at: null,
};

function renderMesh(respond: (call: FetchCall) => Response | undefined) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit = {}) => {
    const text = typeof init.body === "string" ? init.body : undefined;
    const call: FetchCall = {
      url: String(input),
      method: init.method ?? "GET",
      body: text ? (JSON.parse(text) as unknown) : undefined,
    };
    if (call.url.includes("/settings") && call.method === "GET") {
      // Non-default cap so the drawer's hop denominator is distinguishable
      // from the legacy hardcoded /5.
      return jsonRes({ settings: { ...BASE_SETTINGS, max_autonomous_hops: 12 } });
    }
    return respond(call) ?? jsonRes({});
  }) as typeof fetch;
  return render(
    withQueryClient(
      React.createElement(LiveMeshGraph, {
        graph: MESH_GRAPH,
        activeCalls: [AWAITING_CALL],
        allCalls: [AWAITING_CALL],
        localHostname: "win-dev",
        onEnterWorkspace: () => {},
      }),
    ),
  );
}

describe("LiveMeshGraph call-action error feedback", () => {
  it("shows a 409 approve race in the error banner and clears the busy state", async () => {
    const view = renderMesh((call) => {
      if (call.url.endsWith("/mesh/calls/202/approve")) {
        return jsonRes({ code: "CONFLICT", message: "该来电已在其他窗口处理" }, 409);
      }
      return undefined;
    });
    const approveBtn = await view.findByTestId("edge-approve-call-202");
    fireEvent.click(approveBtn);
    const banner = await view.findByTestId("mesh-action-error");
    assert.match(banner.textContent ?? "", /该来电已在其他窗口处理/);
    assert.equal(banner.getAttribute("role"), "alert");
    await waitFor(() => assert.equal(approveBtn.hasAttribute("disabled"), false));
  });

  it("shows a 409 hangup failure in the error banner and clears the busy state", async () => {
    const view = renderMesh((call) => {
      if (call.url.endsWith("/mesh/calls/202/hangup")) {
        return jsonRes({ code: "CONFLICT", message: "该通话已被另一方挂断" }, 409);
      }
      return undefined;
    });
    fireEvent.click(await view.findByTestId("mesh-edge-pill-202"));
    const hangupBtn = await view.findByTestId("audit-hangup-btn");
    // The drawer header hop counter must use the configured cap (12), not a
    // hardcoded 5 (F7-N9).
    const drawerMeta = view.getByTestId("mesh-drawer-meta");
    assert.match(drawerMeta.getAttribute("title") ?? "", /hop 2\/12/);
    fireEvent.click(hangupBtn);
    const banner = await view.findByTestId("mesh-action-error");
    assert.match(banner.textContent ?? "", /该通话已被另一方挂断/);
    await waitFor(() => assert.equal(hangupBtn.hasAttribute("disabled"), false));
  });

  it("shows a 429 call-mode switch failure in the error banner", async () => {
    const view = renderMesh((call) => {
      if (call.url.endsWith("/threads/local-lead/call-mode")) {
        return jsonRes({ code: "TOO_MANY_REQUESTS", message: "操作过于频繁，请稍后再试" }, 429);
      }
      return undefined;
    });
    fireEvent.click(await view.findByTestId("node-call-mode-local-lead"));
    const banner = await view.findByTestId("mesh-action-error");
    assert.match(banner.textContent ?? "", /操作过于频繁/);
    // The dismiss control closes the banner without waiting for another action.
    fireEvent.click(view.getByRole("button", { name: "关闭错误提示" }));
    await waitFor(() => assert.equal(view.queryByTestId("mesh-action-error"), null));
  });

  it("clears the error banner once a later action succeeds", async () => {
    let failApprove = true;
    const view = renderMesh((call) => {
      if (call.url.endsWith("/mesh/calls/202/approve")) {
        if (failApprove) return jsonRes({ code: "CONFLICT", message: "该来电已在其他窗口处理" }, 409);
        return jsonRes({ message: AWAITING_CALL, delivered: true, delivery_method: "direct" });
      }
      return undefined;
    });
    fireEvent.click(await view.findByTestId("edge-approve-call-202"));
    await view.findByTestId("mesh-action-error");

    failApprove = false;
    fireEvent.click(view.getByTestId("edge-approve-call-202"));
    await waitFor(() => assert.equal(view.queryByTestId("mesh-action-error"), null));
  });
});
