import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import type { TailscalePeerInfo, TailscaleStatusSnapshot } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import {
  PeerProber,
  classifyPeerProbeError,
  decorateTailnetPeer,
  peerProbeTimeoutMs,
  rankPeerProbeErrorKind,
  tailnetProbeCandidates,
  type DiscoveredFederationNode,
} from "../core/federation/peer-prober.js";
import type { TailscaleDetector } from "../core/tailscale/detector.js";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createNetServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

async function until(desc: string, fn: () => Promise<boolean> | boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) return;
    if (Date.now() > deadline) throw new Error(`timeout waiting for: ${desc}`);
    await new Promise((r) => setTimeout(r, 120));
  }
}

function listenOn(server: NetServer, port: number, host = "127.0.0.1"): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
}

function peerOf(
  hostname: string,
  ip: string,
  dnsName: string | null,
  online: boolean,
): TailscalePeerInfo {
  return {
    id: `ts-${hostname}`,
    hostname,
    dns_name: dnsName,
    tailscale_ip: ip,
    online,
    os: "windows",
    conflux_detected: false,
    conflux_url: null,
  };
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function nodeInfo(nodeId: string, hostname: string): Record<string, unknown> {
  return {
    node_id: nodeId,
    hostname,
    platform: "win32",
    version: "26.1227.2",
    port: 9527,
    active_threads: 0,
    locked_threads: 0,
  };
}

test("tailnetProbeCandidates covers direct IP:port plus the Tailscale Serve HTTPS URL", () => {
  assert.deepEqual(
    tailnetProbeCandidates({
      tailscaleIp: "100.111.186.21",
      dnsName: "yuqi.tail.ts.net.",
      port: 9527,
    }),
    ["http://100.111.186.21:9527", "https://yuqi.tail.ts.net"],
    "trailing DNS dot must be trimmed; serve probes ride HTTPS/443 without a port",
  );
  // An explicit base_url wins and dedupes against the synthesized IP candidate.
  assert.deepEqual(
    tailnetProbeCandidates({ baseUrl: "http://10.0.0.5:9527/", tailscaleIp: "10.0.0.5", port: 9527 }),
    ["http://10.0.0.5:9527"],
  );
  assert.deepEqual(tailnetProbeCandidates({ port: 9527 }), []);
  // DERP-relayed peers need multi-second headroom, not LAN-grade timeouts.
  assert.ok(peerProbeTimeoutMs() >= 5_000, `probe budget too tight for DERP relays: ${peerProbeTimeoutMs()}`);
  // An HTTP-level verdict outranks connection-level silence when aggregating.
  assert.ok(rankPeerProbeErrorKind("auth") < rankPeerProbeErrorKind("http"));
  assert.ok(rankPeerProbeErrorKind("http") < rankPeerProbeErrorKind("timeout"));
  assert.ok(rankPeerProbeErrorKind("timeout") < rankPeerProbeErrorKind("refused"));
});

test("classifyPeerProbeError reads through undici's wrapped causes", () => {
  assert.equal(
    classifyPeerProbeError(new DOMException("The operation was aborted due to timeout", "TimeoutError")),
    "timeout",
  );
  const cause = new Error("connect ECONNREFUSED 127.0.0.1:9527") as NodeJS.ErrnoException;
  cause.code = "ECONNREFUSED";
  assert.equal(classifyPeerProbeError(new TypeError("fetch failed", { cause })), "refused");
  assert.equal(
    classifyPeerProbeError(new TypeError("fetch failed", { cause: new Error("redirect mode is set to error") })),
    "redirect",
  );
  assert.equal(classifyPeerProbeError(new Error("getaddrinfo ENOTFOUND nope.ts.net")), "network");
});

test("decorateTailnetPeer annotates only peers the prober actually reached", () => {
  const byHost = new Map<string, string>([
    ["100.111.186.21", "http://100.111.186.21:9527"],
    ["yuqi.tail.ts.net", "https://yuqi.tail.ts.net"],
  ]);
  const byIp = decorateTailnetPeer(peerOf("yuqi", "100.111.186.21", "yuqi.tail.ts.net.", true), byHost);
  assert.equal(byIp.conflux_detected, true);
  assert.equal(byIp.conflux_url, "http://100.111.186.21:9527");
  const byDns = decorateTailnetPeer(peerOf("yuqi-alt", "100.9.9.9", "yuqi.tail.ts.net", true), byHost);
  assert.equal(byDns.conflux_detected, true);
  assert.equal(byDns.conflux_url, "https://yuqi.tail.ts.net");
  const untouched = decorateTailnetPeer(peerOf("nas", "100.1.1.1", null, false), byHost);
  assert.equal(untouched.conflux_detected, false);
  assert.equal(untouched.conflux_url, null);
});

test("peer prober survives DERP-relayed first hops and discovers serve-only peers", async () => {
  const snapshot: TailscaleStatusSnapshot = {
    installed: true,
    running: true,
    backend_state: "Running",
    binary_path: null,
    self_ip: "100.64.0.1",
    magic_dns: "mac.tail1234.ts.net",
    https_url: null,
    peers: [
      peerOf("yuqi", "100.111.186.21", "yuqi.tail.ts.net", true),
      peerOf("hidden", "100.115.0.9", "hidden.tail.ts.net", true),
      peerOf("offline-box", "100.115.0.10", "offline.tail.ts.net", false),
    ],
  };
  const detector: TailscaleDetector = { status: async () => snapshot };
  const probed: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    probed.push(url);
    if (url.startsWith("https://hidden.tail.ts.net/")) {
      // Serve-only peer: reachable exclusively through Tailscale Serve HTTPS.
      return jsonRes(nodeInfo("node-hidden", "hidden"));
    }
    if (url.startsWith("http://100.111.186.21")) {
      // DERP-relayed first hop: slower than the retired 1500ms budget.
      await new Promise((r) => setTimeout(r, 1_600));
      return jsonRes(nodeInfo("node-yuqi", "yuqi"));
    }
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    });
  }) as typeof fetch;
  const found: DiscoveredFederationNode[] = [];
  const prober = new PeerProber({
    manualPeers: () => [],
    detector,
    ownPort: () => 9527,
    selfNodeId: () => "self-node",
    fetchImpl,
    onNodeFound: (node) => found.push(node),
    onNodeLost: () => {},
  });
  prober.start();
  try {
    await until("both reachable tailnet peers discovered", () => found.length >= 2);
    assert.ok(
      found.some((n) => n.info.node_id === "node-yuqi" && n.base_url === "http://100.111.186.21:9527"),
      "slow DERP-relayed peer must still be discovered",
    );
    assert.ok(
      found.some((n) => n.info.node_id === "node-hidden" && n.base_url === "https://hidden.tail.ts.net"),
      "serve-only peer must be discovered via its Tailscale Serve HTTPS URL",
    );
    assert.ok(
      !probed.some((url) => url.includes("100.115.0.10")),
      "offline peers must never be probed",
    );
    const byHost = prober.knownUrlByHost();
    assert.equal(byHost.get("100.111.186.21"), "http://100.111.186.21:9527");
    assert.equal(byHost.get("hidden.tail.ts.net"), "https://hidden.tail.ts.net");
  } finally {
    prober.stop();
  }
});

test("/federation/nodes/test probes both tailnet candidate shapes and classifies verdicts", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cfx-tsg-route-"));
  const freePort = await getFreePort();
  let app: FastifyInstance;
  try {
    app = await startHttpServer({
      host: "127.0.0.1",
      port: freePort,
      overrideDataDir: dataDir,
      discoveryOptions: { enabled: false },
      federationOptions: { enabled: false },
    });
  } catch (err) {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
    throw err;
  }

  // Stand-in Conflux peer on loopback answering federation info.
  const peerPort = await getFreePort();
  const peerApp = createHttpServer((req, res) => {
    if (req.url?.startsWith("/api/federation/info")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(nodeInfo("node-loop-peer", "loop-peer")));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  // Peer that rejects federation admission with 403 (secret mismatch).
  const authPort = await getFreePort();
  const authApp = createHttpServer((_req, res) => {
    res.writeHead(403, { "content-type": "application/json" });
    res.end(JSON.stringify({ code: "FORBIDDEN", message: "secret mismatch" }));
  });
  // Silent server: accepts the socket, never answers -> pure timeout.
  const silentServer = createNetServer(() => {});
  const closedPort = await getFreePort();

  const base = `http://127.0.0.1:${freePort}`;
  const probeJson = async (body: unknown) =>
    (await (
      await fetch(`${base}/federation/nodes/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    ).json()) as {
      ok: boolean;
      secret_valid: boolean | null;
      status: number | null;
      base_url?: string | null;
      error?: string;
      error_kind?: string;
      node_id?: string | null;
    };

  try {
    await listenOn(peerApp, peerPort);
    await listenOn(authApp, authPort);
    await listenOn(silentServer, 0);
    const silentPort = (silentServer.address() as AddressInfo).port;

    // 1. Tailnet-shaped target against the live loopback peer: direct
    //    IP:port wins and the winning URL is reported for manual_peers.
    const ok = await probeJson({ tailscale_ip: "127.0.0.1", port: peerPort });
    assert.equal(ok.ok, true);
    assert.equal(ok.node_id, "node-loop-peer");
    assert.equal(ok.base_url, `http://127.0.0.1:${peerPort}`);

    // 2. Closed port: fast refusal must classify as refused, not timeout.
    const refused = await probeJson({ tailscale_ip: "127.0.0.1", port: closedPort });
    assert.equal(refused.ok, false);
    assert.equal(refused.error_kind, "refused");
    assert.match(refused.error ?? "", /连接失败/);

    // 3. Never-responding peer with a shrunken probe budget: the verdict is a
    //    timeout, the exact fact behind "peer online but not exposed".
    const prevBudget = process.env.CONFLUX_FEDERATION_PROBE_TIMEOUT_MS;
    process.env.CONFLUX_FEDERATION_PROBE_TIMEOUT_MS = "400";
    try {
      const timedOut = await probeJson({ tailscale_ip: "127.0.0.1", port: silentPort });
      assert.equal(timedOut.ok, false);
      assert.equal(timedOut.error_kind, "timeout");
      assert.equal(timedOut.secret_valid, null);
      assert.match(timedOut.error ?? "", /连接失败/);
    } finally {
      if (prevBudget === undefined) delete process.env.CONFLUX_FEDERATION_PROBE_TIMEOUT_MS;
      else process.env.CONFLUX_FEDERATION_PROBE_TIMEOUT_MS = prevBudget;
    }

    // 4. 403 from a reachable peer: auth verdict, never a not-exposed claim.
    const auth = await probeJson({ base_url: `http://127.0.0.1:${authPort}` });
    assert.equal(auth.ok, false);
    assert.equal(auth.error_kind, "auth");
    assert.equal(auth.secret_valid, false);
    assert.equal(auth.status, 403);
    assert.match(auth.error ?? "", /密钥/);
    // Same verdict when the peer is addressed through the tailscale shape —
    // an HTTP-level answer outranks connection-level silence.
    const authViaTailnet = await probeJson({
      tailscale_ip: "127.0.0.1",
      port: authPort,
      dns_name: "127.0.0.1",
    });
    assert.equal(authViaTailnet.ok, false);
    assert.equal(authViaTailnet.error_kind, "auth");

    // 5. SSRF guard keeps refusing public / non-HTTP targets outright.
    for (const evil of [{ tailscale_ip: "8.8.8.8" }, { dns_name: "evil.com" }, {}]) {
      const res = await fetch(`${base}/federation/nodes/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(evil),
      });
      assert.equal(res.status, 400, `public target must be rejected: ${JSON.stringify(evil)}`);
    }
  } finally {
    await app.close().catch(() => {});
    peerApp.close();
    authApp.close();
    silentServer.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("/system/network annotates Tailscale peers with honest conflux detection", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cfx-tsg-net-"));
  const portA = await getFreePort();
  const snapshot: TailscaleStatusSnapshot = {
    installed: true,
    running: true,
    backend_state: "Running",
    binary_path: null,
    self_ip: "100.64.0.1",
    magic_dns: "mac.tail1234.ts.net",
    https_url: null,
    peers: [
      peerOf("yuqi", "100.64.0.2", "yuqi.tail1234.ts.net", true),
      peerOf("nas", "100.64.0.3", "nas.tail1234.ts.net", true),
    ],
  };
  const detector: TailscaleDetector = { status: async () => snapshot };
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("http://100.64.0.2") && url.includes("/api/federation/info")) {
      return jsonRes(nodeInfo("node-yuqi", "yuqi"));
    }
    if (url.includes("/api/federation/events")) {
      return new Response("no events", { status: 404 });
    }
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
    });
  }) as typeof fetch;

  let app: FastifyInstance;
  try {
    app = await startHttpServer({
      host: "127.0.0.1",
      port: portA,
      overrideDataDir: dataDir,
      discoveryOptions: { enabled: false },
      federationOptions: {
        enabled: true,
        probeIntervalMs: 150,
        tailscaleDetector: detector,
        fetchImpl,
      },
    });
    const base = `http://127.0.0.1:${portA}`;
    await until("exposed peer annotated as detected", async () => {
      const net = (await (await fetch(`${base}/system/network?refresh=1`)).json()) as {
        tailscale?: { peers?: TailscalePeerInfo[] };
      };
      const yuqi = net.tailscale?.peers?.find((p) => p.hostname === "yuqi");
      return yuqi?.conflux_detected === true;
    });
    const net = (await (await fetch(`${base}/system/network`)).json()) as {
      tailscale?: { peers?: TailscalePeerInfo[] };
    };
    const yuqi = net.tailscale?.peers?.find((p) => p.hostname === "yuqi");
    const nas = net.tailscale?.peers?.find((p) => p.hostname === "nas");
    assert.equal(yuqi?.conflux_detected, true, "peer the prober reached must be detected");
    assert.equal(yuqi?.conflux_url, `http://100.64.0.2:${portA}`);
    assert.equal(nas?.conflux_detected, false, "unreachable peer must stay undetected");
    assert.equal(nas?.conflux_url, null);
  } finally {
    try {
      if (app) await app.close();
    } catch {
      // already closed
    }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 });
  }
});
