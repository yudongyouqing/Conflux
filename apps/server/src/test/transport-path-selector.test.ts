import assert from "node:assert/strict";
import dgram from "node:dgram";
import { createServer, type Server as HttpServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  parsePairingUrl,
  type PairingTokenResponse,
  type TransportPathTelemetry,
  type TransportStatusSnapshot,
} from "@conflux/shared";
import { generateDeviceIdentity } from "../core/transport/crypto-e2ee.js";
import { SharedSecretRelayTicketIssuer } from "../core/transport/auth-boundary.js";
import { probeStunReflexiveAddress, SlidingReplayWindow } from "../core/transport/p2p-udp.js";
import { probeDirectCandidates, UnifiedPeerTransport } from "../core/transport/path-selector.js";
import { RelayE2eeClient } from "../core/transport/relay-client.js";
import { startRelayServer } from "../core/transport/relay-server.js";
import { startHttpServer } from "../http/server.js";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "conflux-path-selector-test-"));
  return Promise.resolve(fn(dir)).finally(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore on windows */ }
  });
}

async function startDirectProxyStub(port = 0): Promise<{ server: HttpServer; url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, via: "direct-lan" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url, via: "direct-lan" }));
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const boundPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    server,
    url: `http://127.0.0.1:${boundPort}`,
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
}

describe("Multi-Path Transport Priority, P2P NAT Punch & Telemetry (#709)", () => {
  it("prefers direct LAN fast-path, seamlessly fails over in-flight RPC to E2EE relay on link drop, and upgrades back on network recovery", async () => {
    await withTempDir(async (dir) => {
      const secret = "path-test-secret";
      const relay = await startRelayServer({ host: "127.0.0.1", port: 0, ticketSecret: secret });
      const app = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        overrideDataDir: dir,
        enableDocs: false,
        discoveryOptions: { enabled: false },
        federationOptions: { enabled: false },
      });
      const directStub = await startDirectProxyStub(0);
      const directUrl = directStub.url;
      const directPort = Number(new URL(directUrl).port);

      let recoveredStub: Awaited<ReturnType<typeof startDirectProxyStub>> | null = null;
      let client: RelayE2eeClient | null = null;
      let transport: UnifiedPeerTransport | null = null;

      try {
        await app.inject({
          method: "PUT",
          url: "/system/transport/relay",
          payload: { enabled: true, relay_url: relay.wsUrl, ticket_secret: secret },
        });
        const mgr = (app as typeof app & {
          confluxTransport?: import("../core/transport/manager.js").TransportManager;
        }).confluxTransport!;
        await mgr.getAgent()!.waitUntilConnected(5000);

        const pairRes = await app.inject({
          method: "POST",
          url: "/system/transport/pairing",
          payload: { label: "LAN Laptop" },
        });
        const parsed = parsePairingUrl((pairRes.json() as PairingTokenResponse).pairing_url)!;
        const issuer = new SharedSecretRelayTicketIssuer(secret);

        client = new RelayE2eeClient({
          relayUrl: parsed.relay_url,
          targetNodeId: parsed.node_id,
          serverX25519Pub: parsed.x25519_public_key,
          serverEd25519Pub: parsed.ed25519_public_key,
          clientIdentity: generateDeviceIdentity("lan-client"),
          clientLabel: "LAN Laptop",
          pairingToken: parsed.pairing_token,
          ticket: issuer.issueTicket({ nodeId: parsed.node_id, role: "client" }),
        });
        await client.connect();

        const telemetryEvents: TransportPathTelemetry[] = [];
        transport = new UnifiedPeerTransport({
          peerId: parsed.node_id,
          peerLabel: "Dev Desktop",
          directEndpoints: ["http://127.0.0.1:1", directUrl],
          relayClient: client,
          relayEndpoint: relay.wsUrl,
          enableP2pUpgrade: false,
          directProbeTimeoutMs: 400,
          directRequestTimeoutMs: 500,
          onTelemetry: (t) => telemetryEvents.push(t),
        });

        // 1. Direct LAN wins over unreachable endpoint and relay
        const initial = await transport.selectBestPath();
        assert.equal(initial.path_kind, "direct");
        assert.equal(initial.endpoint, directUrl);
        assert.equal(typeof initial.rtt_ms, "number");

        const r1 = await transport.request<{ ok: boolean; via?: string }>("GET", "/healthz");
        assert.equal(r1.status, 200);
        assert.equal(r1.path_kind, "direct");
        assert.equal(r1.body.via, "direct-lan");

        // 2. Drop the direct LAN endpoint mid-session -> in-flight RPC transparently fails over to relay!
        await directStub.close();
        const r2 = await transport.request<{ ok: boolean; version?: string }>("GET", "/healthz");
        assert.equal(r2.status, 200);
        assert.equal(r2.body.ok, true);
        assert.equal(r2.path_kind, "relay");

        const degraded = transport.getTelemetry();
        assert.equal(degraded.path_kind, "relay");
        assert.equal(degraded.degraded_from, "direct");
        assert.equal(degraded.switch_reason, "direct_link_lost_fallback_relay");

        // 3. Direct LAN recovers (network change / Wi-Fi reconnect) -> renegotiate upgrades back to direct!
        recoveredStub = await startDirectProxyStub(directPort);
        const upgraded = await transport.renegotiate("network_change");
        assert.equal(upgraded.path_kind, "direct");
        assert.equal(upgraded.endpoint, directUrl);
        assert.equal(telemetryEvents.length >= 3, true);
      } finally {
        transport?.close();
        client?.close();
        await recoveredStub?.close().catch(() => {});
        await directStub.close().catch(() => {});
        await app.close().catch(() => {});
        await relay.close();
      }
    });
  });

  it("upgrades to encrypted UDP P2P via relay signaling, enforces admin isolation over P2P, and fails over on UDP loss", async () => {
    await withTempDir(async (dir) => {
      const relay = await startRelayServer({ host: "127.0.0.1", port: 0 });
      const app = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        overrideDataDir: dir,
        enableDocs: false,
        discoveryOptions: { enabled: false },
        federationOptions: { enabled: false },
        transportOptions: {
          p2pOptions: {
            bindHost: "127.0.0.1",
            includeLoopbackCandidates: true,
          },
        },
      });

      let client: RelayE2eeClient | null = null;
      let transport: UnifiedPeerTransport | null = null;

      try {
        await app.inject({
          method: "PUT",
          url: "/system/transport/relay",
          payload: { enabled: true, relay_url: relay.wsUrl },
        });
        const mgr = (app as typeof app & {
          confluxTransport?: import("../core/transport/manager.js").TransportManager;
        }).confluxTransport!;
        await mgr.getAgent()!.waitUntilConnected(5000);

        const pairRes = await app.inject({
          method: "POST",
          url: "/system/transport/pairing",
          payload: { label: "Remote P2P Peer" },
        });
        const parsed = parsePairingUrl((pairRes.json() as PairingTokenResponse).pairing_url)!;

        client = new RelayE2eeClient({
          relayUrl: parsed.relay_url,
          targetNodeId: parsed.node_id,
          serverX25519Pub: parsed.x25519_public_key,
          serverEd25519Pub: parsed.ed25519_public_key,
          clientIdentity: generateDeviceIdentity("p2p-client"),
          clientLabel: "Remote P2P Peer",
          pairingToken: parsed.pairing_token,
        });
        await client.connect();

        transport = new UnifiedPeerTransport({
          peerId: parsed.node_id,
          peerLabel: "Remote Host",
          directEndpoints: [],
          relayClient: client,
          relayEndpoint: relay.wsUrl,
          enableP2pUpgrade: true,
          p2pPunchTimeoutMs: 1500,
          p2pRequestTimeoutMs: 350,
          includeLoopbackP2pCandidates: true,
        });

        const selected = await transport.selectBestPath();
        assert.equal(selected.path_kind, "p2p");
        assert.equal(selected.endpoint?.startsWith("udp://"), true);
        assert.equal(typeof selected.rtt_ms, "number");

        // Encrypted RPC over punched UDP P2P channel
        const health = await transport.request<{ ok: boolean }>("GET", "/healthz");
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);
        assert.equal(health.path_kind, "p2p");

        // Loopback admin isolation still applies over P2P UDP
        const blockedAdmin = await transport.request("POST", "/system/daemon/shutdown");
        assert.equal(blockedAdmin.status, 403);
        assert.equal(blockedAdmin.path_kind, "p2p");

        // Revoking the paired device must ALSO immediately terminate its punched UDP P2P offer
        const pairedId = mgr.getStatus().paired_devices[0]!.device_id;
        mgr.revokeDevice(pairedId);
        await assert.rejects(() => transport!.request("GET", "/healthz"));

        // Re-pair fresh session to verify mid-session UDP blackhole failover to relay
        const pair2 = parsePairingUrl(
          ((await app.inject({ method: "POST", url: "/system/transport/pairing", payload: { label: "P2P Failover" } })).json() as PairingTokenResponse).pairing_url,
        )!;
        client.close();
        transport.close();
        client = new RelayE2eeClient({
          relayUrl: pair2.relay_url,
          targetNodeId: pair2.node_id,
          serverX25519Pub: pair2.x25519_public_key,
          serverEd25519Pub: pair2.ed25519_public_key,
          clientIdentity: generateDeviceIdentity("p2p-client-2"),
          clientLabel: "P2P Failover",
          pairingToken: pair2.pairing_token,
        });
        await client.connect();
        transport = new UnifiedPeerTransport({
          peerId: pair2.node_id,
          peerLabel: "Remote Host",
          directEndpoints: [],
          relayClient: client,
          relayEndpoint: relay.wsUrl,
          enableP2pUpgrade: true,
          p2pPunchTimeoutMs: 1500,
          p2pRequestTimeoutMs: 350,
          includeLoopbackP2pCandidates: true,
        });
        assert.equal((await transport.selectBestPath()).path_kind, "p2p");

        // Simulate sudden UDP path blackhole -> in-flight RPC transparently falls back to E2EE relay!
        mgr.p2pResponder.dispose();
        const fallbackRes = await transport.request<{ ok: boolean }>("GET", "/healthz");
        assert.equal(fallbackRes.status, 200);
        assert.equal(fallbackRes.body.ok, true);
        assert.equal(fallbackRes.path_kind, "relay");
        assert.equal(transport.getTelemetry().degraded_from, "p2p");
        assert.equal(transport.getTelemetry().switch_reason, "p2p_timeout_fallback_relay");
      } finally {
        transport?.close();
        client?.close();
        await app.close().catch(() => {});
        await relay.close();
      }
    });
  });

  it("smoothly falls back to E2EE relay within timeout budget under symmetric NAT / strict firewall", async () => {
    await withTempDir(async (dir) => {
      const relay = await startRelayServer({ host: "127.0.0.1", port: 0 });
      const app = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        overrideDataDir: dir,
        enableDocs: false,
        discoveryOptions: { enabled: false },
        federationOptions: { enabled: false },
        transportOptions: {
          p2pOptions: {
            bindHost: "127.0.0.1",
            simulateFirewallDrop: true,
            candidatesOverride: [{ ip: "127.0.0.1", port: 59_991, type: "host", priority: 100 }],
          },
        },
      });

      let client: RelayE2eeClient | null = null;
      let transport: UnifiedPeerTransport | null = null;

      try {
        await app.inject({
          method: "PUT",
          url: "/system/transport/relay",
          payload: { enabled: true, relay_url: relay.wsUrl },
        });
        const mgr = (app as typeof app & {
          confluxTransport?: import("../core/transport/manager.js").TransportManager;
        }).confluxTransport!;
        await mgr.getAgent()!.waitUntilConnected(5000);

        const pairRes = await app.inject({
          method: "POST",
          url: "/system/transport/pairing",
          payload: { label: "Symmetric NAT Client" },
        });
        const parsed = parsePairingUrl((pairRes.json() as PairingTokenResponse).pairing_url)!;

        client = new RelayE2eeClient({
          relayUrl: parsed.relay_url,
          targetNodeId: parsed.node_id,
          serverX25519Pub: parsed.x25519_public_key,
          serverEd25519Pub: parsed.ed25519_public_key,
          clientIdentity: generateDeviceIdentity("sym-nat-client"),
          pairingToken: parsed.pairing_token,
        });
        await client.connect();

        transport = new UnifiedPeerTransport({
          peerId: parsed.node_id,
          relayClient: client,
          relayEndpoint: relay.wsUrl,
          enableP2pUpgrade: true,
          p2pPunchTimeoutMs: 250,
          includeLoopbackP2pCandidates: true,
        });

        const started = performance.now();
        const telemetry = await transport.selectBestPath();
        const elapsedMs = performance.now() - started;

        assert.equal(telemetry.path_kind, "relay");
        assert.equal(telemetry.degraded_from, "p2p");
        assert.equal(telemetry.switch_reason, "p2p_punch_timeout_fallback_relay");
        assert.equal(elapsedMs < 1500, true, `expected bounded punch timeout, got ${elapsedMs}ms`);

        const rpc = await transport.request<{ ok: boolean }>("GET", "/healthz");
        assert.equal(rpc.status, 200);
        assert.equal(rpc.body.ok, true);
        assert.equal(rpc.path_kind, "relay");
      } finally {
        transport?.close();
        client?.close();
        await app.close().catch(() => {});
        await relay.close();
      }
    });
  });

  it("parses RFC 5389 STUN XOR-MAPPED-ADDRESS and serves POST /system/transport/paths/probe telemetry", async () => {
    // 1. Verify RFC 5389 STUN XOR-MAPPED-ADDRESS parser against a local mock STUN server
    const stunServer = dgram.createSocket("udp4");
    stunServer.on("message", (msg, rinfo) => {
      if (msg.length < 20) return;
      const magic = 0x2112a442;
      const txId = msg.subarray(8, 20);
      const resp = Buffer.alloc(32);
      resp.writeUInt16BE(0x0101, 0); // Binding Success Response
      resp.writeUInt16BE(12, 2); // Attr length
      resp.writeUInt32BE(magic, 4);
      txId.copy(resp, 8);
      // XOR-MAPPED-ADDRESS (0x0020): 203.0.113.42:54321
      resp.writeUInt16BE(0x0020, 20);
      resp.writeUInt16BE(8, 22);
      resp[24] = 0x00;
      resp[25] = 0x01; // IPv4
      resp.writeUInt16BE(54321 ^ (magic >>> 16), 26);
      const ipInt = ((203 << 24) | (0 << 16) | (113 << 8) | 42) >>> 0;
      resp.writeUInt32BE((ipInt ^ magic) >>> 0, 28);
      stunServer.send(resp, rinfo.port, rinfo.address);
    });
    await new Promise<void>((res) => stunServer.bind(0, "127.0.0.1", () => res()));
    const stunPort = stunServer.address().port;

    const clientSock = dgram.createSocket("udp4");
    await new Promise<void>((res) => clientSock.bind(0, "127.0.0.1", () => res()));
    try {
      const srflx = await probeStunReflexiveAddress(clientSock, "127.0.0.1", stunPort, 1000);
      assert.ok(srflx);
      assert.equal(srflx.type, "srflx");
      assert.equal(srflx.ip, "203.0.113.42");
      assert.equal(srflx.port, 54321);
    } finally {
      clientSock.close();
      stunServer.close();
    }

    // 2. Verify POST /system/transport/paths/probe records direct vs relay telemetry
    await withTempDir(async (dir) => {
      const directStub = await startDirectProxyStub(0);
      const app = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        overrideDataDir: dir,
        enableDocs: false,
        discoveryOptions: { enabled: false },
        federationOptions: { enabled: false },
      });
      try {
        const probeRes = await app.inject({
          method: "POST",
          url: "/system/transport/paths/probe",
          payload: {
            targets: [
              {
                peer_id: "peer-lan",
                peer_label: "Office Mac",
                direct_endpoints: [directStub.url],
              },
              {
                peer_id: "peer-remote",
                peer_label: "Home Linux",
                direct_endpoints: ["http://127.0.0.1:1"],
                relay_available: true,
              },
            ],
          },
        });
        assert.equal(probeRes.statusCode, 200);
        const body = probeRes.json() as { paths: TransportPathTelemetry[] };
        const lan = body.paths.find((p) => p.peer_id === "peer-lan");
        const remote = body.paths.find((p) => p.peer_id === "peer-remote");
        assert.ok(lan);
        assert.equal(lan.path_kind, "direct");
        assert.equal(typeof lan.rtt_ms, "number");
        assert.ok(remote);
        assert.equal(remote.path_kind, "relay");

        const statusRes = await app.inject({ method: "GET", url: "/system/transport/status" });
        const snap = statusRes.json() as TransportStatusSnapshot;
        assert.equal(snap.paths.length, 2);
      } finally {
        await app.close();
        await directStub.close();
      }
    });
  });

  it("enforces sliding anti-replay window for out-of-order UDP, blocks SSRF probes, and closes E2E POST /system/transport/peers/connect", async () => {
    // 1. Out-of-order UDP replay window accepts reordered packets & rejects duplicates/stale
    const win = new SlidingReplayWindow(128);
    assert.equal(win.commit(5), true);
    assert.equal(win.commit(3), true);
    assert.equal(win.commit(4), true);
    assert.equal(win.commit(3), false); // duplicate rejected
    assert.equal(win.commit(200), true);
    assert.equal(win.commit(1), false); // older than 200 - 128 rejected

    // 2. SSRF guard blocks public and metadata URLs before calling fetch
    const fetchedUrls: string[] = [];
    const ssrfProbe = await probeDirectCandidates(
      ["http://169.254.169.254", "https://example.com", "http://8.8.8.8:9527"],
      {
        federationSecret: "must-never-leak",
        fetchImpl: (async (url: RequestInfo | URL) => {
          fetchedUrls.push(String(url));
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }) as typeof fetch,
      },
    );
    assert.equal(ssrfProbe.tried, 0);
    assert.equal(fetchedUrls.length, 0);

    // 3. Full two-daemon E2E closure: Daemon B consumes Daemon A's #fragment pairing URL via HTTP
    await withTempDir(async (dirA) => {
      await withTempDir(async (dirB) => {
        const relay = await startRelayServer({ host: "127.0.0.1", port: 0 });
        const appA = await startHttpServer({
          host: "127.0.0.1",
          port: 0,
          overrideDataDir: dirA,
          enableDocs: false,
          discoveryOptions: { enabled: false },
          federationOptions: { enabled: false },
          transportOptions: {
            p2pOptions: { bindHost: "127.0.0.1", includeLoopbackCandidates: true },
          },
        });
        const appB = await startHttpServer({
          host: "127.0.0.1",
          port: 0,
          overrideDataDir: dirB,
          enableDocs: false,
          discoveryOptions: { enabled: false },
          federationOptions: { enabled: false },
          transportOptions: {
            p2pOptions: { bindHost: "127.0.0.1", includeLoopbackCandidates: true },
          },
        });
        try {
          await appA.inject({
            method: "PUT",
            url: "/system/transport/relay",
            payload: { enabled: true, relay_url: relay.wsUrl },
          });
          const mgrA = (appA as typeof appA & {
            confluxTransport?: import("../core/transport/manager.js").TransportManager;
          }).confluxTransport!;
          await mgrA.getAgent()!.waitUntilConnected(5000);

          const pairRes = await appA.inject({
            method: "POST",
            url: "/system/transport/pairing",
            payload: { label: "Daemon B" },
          });
          const pairingUrl = (pairRes.json() as PairingTokenResponse).pairing_url;

          const connectRes = await appB.inject({
            method: "POST",
            url: "/system/transport/peers/connect",
            payload: { pairing_url: pairingUrl, label: "Daemon A" },
          });
          assert.equal(connectRes.statusCode, 201);
          const connected = connectRes.json() as {
            ok: boolean;
            telemetry: TransportPathTelemetry;
            health: { status: number; path_kind: string };
          };
          assert.equal(connected.ok, true);
          assert.equal(connected.telemetry.path_kind, "p2p");
          assert.equal(connected.health.status, 200);
          assert.equal(connected.health.path_kind, "p2p");

          // Malformed UDP punch packet (non-string mac) must not crash Daemon A
          const rogueSock = dgram.createSocket("udp4");
          rogueSock.send(
            Buffer.from(JSON.stringify({ kind: "punch", offer_id: "any", nonce: 123, mac: 456 })),
            mgrA.p2pResponder.port,
            "127.0.0.1",
          );
          await new Promise((r) => setTimeout(r, 40));
          rogueSock.close();

          // Live probe on Daemon B re-negotiates the connected paired peer
          const reprobe = await appB.inject({ method: "POST", url: "/system/transport/paths/probe", payload: {} });
          assert.equal(reprobe.statusCode, 200);
          const reprobeBody = reprobe.json() as { paths: TransportPathTelemetry[] };
          assert.equal(reprobeBody.paths.some((p) => p.path_kind === "p2p"), true);
        } finally {
          await appB.close().catch(() => {});
          await appA.close().catch(() => {});
          await relay.close();
        }
      });
    });
  });
});
