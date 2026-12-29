import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CliProbeEntry, TransportStatusSnapshot } from "@conflux/shared";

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
g.React = React;
if (!dom.window.HTMLElement.prototype.scrollIntoView) {
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
}

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react");
const { SettingsView } = await import("../src/components/SettingsView.tsx");
const { clearAllErrors } = await import("../src/errors/index.ts");

const originalFetch = globalThis.fetch;
const activeClients: QueryClient[] = [];

describe("SettingsView E2EE Relay & Device Pairing UI (#708)", () => {
  afterEach(() => {
    clearAllErrors();
    cleanup();
    globalThis.fetch = originalFetch;
    while (activeClients.length > 0) {
      activeClients.pop()?.clear();
    }
  });

  it("renders identity fingerprint, saves relay config, generates #fragment pairing link, and revokes paired devices", async () => {
    let transportState: TransportStatusSnapshot = {
      relay: {
        state: "disabled",
        enabled: false,
        relay_url: null,
        has_ticket_secret: false,
        connected_since: null,
        last_error: null,
        active_sessions: 0,
      },
      identity: {
        node_id: "node-local-708",
        x25519_public_key: "xpub-local",
        ed25519_public_key: "edpub-local",
        fingerprint: "A1B2-C3D4-E5F6-7890",
        created_at: "2026-12-29T00:00:00.000Z",
      },
      paired_devices: [
        {
          device_id: "dev-1",
          label: "随身 MacBook",
          x25519_public_key: "xpub-peer",
          ed25519_public_key: "edpub-peer",
          fingerprint: "1111-2222-3333-4444",
          paired_at: "2026-12-29T00:00:00.000Z",
          last_seen_at: "2026-12-29T01:00:00.000Z",
          revoked_at: null,
        },
      ],
      paths: [
        {
          peer_id: "node-mac-mini",
          peer_label: "Mac mini",
          path_kind: "direct",
          rtt_ms: 4,
          endpoint: "http://192.168.1.25:9527",
          switched_at: "2026-12-29T01:00:00.000Z",
          switch_reason: "direct_lan_reachable",
        },
        {
          peer_id: "node-remote-box",
          peer_label: "Home Linux",
          path_kind: "p2p",
          rtt_ms: 19,
          endpoint: "udp://203.0.113.5:51420",
          switched_at: "2026-12-29T01:05:00.000Z",
          switch_reason: "p2p_udp_punched",
        },
      ],
    };

    const requests: Array<{ method: string; url: string; body?: unknown }> = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = (init?.method ?? "GET").toUpperCase();
      const parsedBody =
        typeof init?.body === "string" && init.body.trim().startsWith("{")
          ? JSON.parse(init.body)
          : undefined;
      requests.push({ method, url, body: parsedBody });

      const json = (payload: unknown, status = 200) =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { "Content-Type": "application/json" },
        });

      if (url.includes("/system/transport/status")) {
        return json(transportState);
      }
      if (url.includes("/system/transport/relay") && method === "PUT") {
        const patch = (parsedBody ?? {}) as { enabled?: boolean; relay_url?: string | null };
        transportState = {
          ...transportState,
          relay: {
            ...transportState.relay,
            enabled: patch.enabled ?? transportState.relay.enabled,
            relay_url: patch.relay_url !== undefined ? patch.relay_url : transportState.relay.relay_url,
            state: (patch.enabled ?? transportState.relay.enabled) ? "connected" : "disabled",
          },
        };
        return json(transportState);
      }
      if (url.includes("/system/transport/pairing") && method === "POST") {
        return json(
          {
            token_id: "tok-id-1",
            label: "办公室笔记本",
            pairing_url:
              "https://relay.example.com/pair#v=1&node=node-local-708&xpub=xpub-local&edpub=edpub-local&token=one-time-999",
            expires_at: "2026-12-29T02:00:00.000Z",
            node_id: "node-local-708",
            fingerprint: "A1B2-C3D4-E5F6-7890",
          },
          201,
        );
      }
      if (url.includes("/system/transport/devices/dev-1/revoke") && method === "POST") {
        transportState = {
          ...transportState,
          paired_devices: transportState.paired_devices.map((d) =>
            d.device_id === "dev-1" ? { ...d, revoked_at: "2026-12-29T02:05:00.000Z" } : d,
          ),
        };
        return json({ ok: true, device: transportState.paired_devices[0], closed_sessions: 1 });
      }
      if (url.includes("/system/transport/paths/probe") && method === "POST") {
        transportState = {
          ...transportState,
          paths: [
            ...transportState.paths,
            {
              peer_id: "node-mobile-relay",
              peer_label: "Mobile Relay",
              path_kind: "relay",
              rtt_ms: 48,
              endpoint: "https://relay.example.com",
              switched_at: "2026-12-29T02:06:00.000Z",
              switch_reason: "p2p_punch_timeout_fallback_relay",
            },
          ],
        };
        return json({ paths: transportState.paths });
      }
      if (url.includes("/system/transport/peers/connect") && method === "POST") {
        return json(
          {
            ok: true,
            peer_id: "node-remote-paired",
            telemetry: {
              peer_id: "node-remote-paired",
              peer_label: "Remote Paired",
              path_kind: "p2p",
              rtt_ms: 12,
              endpoint: "udp://203.0.113.9:51000",
              switched_at: "2026-12-29T02:07:00.000Z",
              switch_reason: "pairing_connect_p2p_udp_punched",
            },
            health: { status: 200, body: { ok: true }, path_kind: "p2p", rtt_ms: 12 },
          },
          201,
        );
      }
      if (url.includes("/system/daemon/status")) {
        return json({
          running: true,
          runtime: {
            pid: 1234,
            version: "26.1229.1",
            host: "127.0.0.1",
            port: 9527,
            base_url: "http://127.0.0.1:9527",
            mcp_http_url: "http://127.0.0.1:9527/mcp",
            data_dir: "/tmp/conflux",
            started_at: "2026-12-29T00:00:00.000Z",
          },
          runtime_path: "/tmp/conflux/runtime.json",
          autostart: {
            supported: true,
            enabled: false,
            platform: "linux",
            target_path: "/tmp/conflux.service",
            command: "conflux serve",
          },
        });
      }
      if (url.includes("/system/network")) {
        return json({ hostname: "dev-box", port: 9527, tailscale: { installed: false, running: false } });
      }
      if (url.includes("/federation/nodes")) {
        return json({
          nodes: [
            {
              node_id: "node-mac-mini",
              hostname: "Mac mini",
              base_url: "http://192.168.1.25:9527",
              connected: true,
              last_seen_at: "2026-12-29T01:00:00.000Z",
            },
          ],
          settings: { manual_peers: [], has_secret: false },
        });
      }
      if (url.includes("/settings")) {
        return json({ settings: {}, codex_default: {} });
      }
      if (url.includes("/appearance/media")) {
        return json({ items: [] });
      }
      if (url.includes("/mica/status")) {
        return json({ available: false });
      }
      return json({});
    }) as typeof fetch;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    activeClients.push(qc);

    const view = render(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(SettingsView, {
          cliProbes: [] as CliProbeEntry[],
          onSelectTheme: () => {},
          focusTab: "network",
        }),
      ),
    );

    await waitFor(() => {
      const fp = view.queryByTestId("transport-identity-fingerprint");
      assert.equal(fp !== null && fp.textContent?.includes("A1B2-C3D4-E5F6-7890"), true);
    });

    // Save & enable relay URL
    const urlInput = view.getByTestId("transport-relay-url-input");
    fireEvent.change(urlInput, { target: { value: "https://relay.example.com" } });
    fireEvent.click(view.getByTestId("transport-relay-toggle"));

    await waitFor(() => {
      const stateEl = view.queryByTestId("transport-relay-state");
      assert.equal(stateEl !== null && stateEl.textContent?.includes("中继已连接"), true);
    });

    // Generate one-time pairing link
    fireEvent.change(view.getByTestId("transport-pairing-label-input"), {
      target: { value: "办公室笔记本" },
    });
    fireEvent.click(view.getByTestId("transport-pairing-create-btn"));

    await waitFor(() => {
      const linkEl = view.queryByTestId("transport-pairing-url");
      assert.equal(
        linkEl !== null && linkEl.textContent?.includes("#v=1&node=node-local-708") === true,
        true,
      );
    });

    // Revoke paired device
    fireEvent.click(view.getByTestId("transport-device-revoke-btn"));
    await waitFor(() => {
      const revoked = view.queryByTestId("transport-device-revoked-badge");
      assert.equal(revoked !== null, true);
    });

    const revokeCall = requests.find((r) => r.url.includes("/system/transport/devices/dev-1/revoke"));
    assert.equal(revokeCall !== undefined, true);

    // Verify direct & p2p telemetry badges + inline federation node path badge (#709)
    const initialBadges = view.getAllByTestId("transport-path-kind-badge").map((el) => el.textContent);
    assert.equal(initialBadges.some((t) => t?.includes("direct")), true);
    assert.equal(initialBadges.some((t) => t?.includes("p2p")), true);
    const initialRtts = view.getAllByTestId("transport-path-rtt").map((el) => el.textContent);
    assert.equal(initialRtts.includes("4ms"), true);
    assert.equal(initialRtts.includes("19ms"), true);
    const inlineFedBadge = view.getByTestId("federation-node-path-badge");
    assert.equal(inlineFedBadge.textContent?.includes("direct · 4ms"), true);

    // Trigger live path probe -> relay badge appears with 48ms RTT
    fireEvent.click(view.getByTestId("transport-paths-probe-btn"));
    await waitFor(() => {
      const badges = view.queryAllByTestId("transport-path-kind-badge").map((el) => el.textContent);
      assert.equal(badges.some((t) => t?.includes("relay")), true);
    });
    const probeCall = requests.find((r) => r.url.includes("/system/transport/paths/probe"));
    assert.equal(probeCall !== undefined, true);

    // Connect to a remote peer by pasting its #fragment pairing link (#709 E2E closure)
    fireEvent.change(view.getByTestId("transport-connect-pairing-input"), {
      target: { value: "https://relay.example.com/pair#node=n1&k=x1&s=e1&t=tok1" },
    });
    fireEvent.click(view.getByTestId("transport-connect-pairing-btn"));
    await waitFor(() => {
      const connectCall = requests.find((r) => r.url.includes("/system/transport/peers/connect"));
      assert.equal(connectCall !== undefined, true);
    });
  });
});
