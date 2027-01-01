import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildPairingUrl,
  parsePairingUrl,
  type DeviceIdentityPublic,
  type PairedDeviceRecord,
  type PairingTokenResponse,
  type RelayWireMessage,
  type TransportStatusSnapshot,
} from "@conflux/shared";
import { AppError } from "../core/errors/index.js";
import {
  acceptClientHandshake,
  beginClientHandshake,
  generateDeviceIdentity,
  loadOrCreateDeviceIdentity,
  toPublicIdentity,
} from "../core/transport/crypto-e2ee.js";
import {
  SharedSecretRelayTicketIssuer,
  type PeerIdentityProvider,
  type PeerVerificationInput,
  type PeerVerificationResult,
  type RelayTicketIssuer,
} from "../core/transport/auth-boundary.js";
import { RelayE2eeClient } from "../core/transport/relay-client.js";
import { startRelayServer } from "../core/transport/relay-server.js";
import { startHttpServer } from "../http/server.js";

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "conflux-transport-test-"));
  return Promise.resolve(fn(dir)).finally(() => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore on windows */ }
  });
}

describe("Unified Transport Layer & Zero-Knowledge E2EE Relay (#708)", () => {
  it("persists X25519+Ed25519 identity, performs authenticated E2EE handshake, and rejects MITM/replay/tamper", async () => {
    await withTempDir((dir) => {
      const id1 = loadOrCreateDeviceIdentity(dir);
      const id2 = loadOrCreateDeviceIdentity(dir);
      assert.equal(id1.node_id, id2.node_id);
      assert.equal(id1.x25519_public_key, id2.x25519_public_key);
      assert.equal(id1.ed25519_public_key, id2.ed25519_public_key);
      assert.equal(id1.fingerprint, id2.fingerprint);

      const clientId = generateDeviceIdentity("client-1");
      const pairingToken = "tok-secret-123";
      const hs = beginClientHandshake({
        clientIdentity: clientId,
        clientLabel: "MacBook Pro",
        serverX25519Pub: id1.x25519_public_key,
        serverEd25519Pub: id1.ed25519_public_key,
        pairingToken,
      });

      const accepted = acceptClientHandshake({
        serverIdentity: id1,
        init: hs.frame,
      });
      assert.equal(accepted.pairingToken, pairingToken);
      const clientSession = hs.complete(accepted.ack);

      const secretMsg = { prompt: "TOP_SECRET_PROMPT_42", cwd: "/private/repo" };
      const frame = clientSession.encrypt(secretMsg);
      const rawJson = JSON.stringify(frame);
      assert.equal(rawJson.includes("TOP_SECRET_PROMPT_42"), false);
      assert.equal(rawJson.includes("/private/repo"), false);

      const decrypted = accepted.session.decrypt<typeof secretMsg>(frame);
      assert.deepEqual(decrypted, secretMsg);

      // Replay attack must fail
      assert.throws(() => accepted.session.decrypt(frame), (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.payload.code, "E2EE_HANDSHAKE_FAILED");
        return true;
      });

      // Ciphertext tampering must fail
      const frame2 = clientSession.encrypt({ hello: "world" });
      const tampered = { ...frame2, ciphertext: `${frame2.ciphertext.slice(0, -2)}AA` };
      assert.throws(() => accepted.session.decrypt(tampered));

      // Tampering outer client_ed25519_pub or client_label must fail AEAD authentication
      const tamperedInit = { ...hs.frame, client_label: "Evil Label" };
      assert.throws(() => acceptClientHandshake({ serverIdentity: id1, init: tamperedInit }), (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.payload.code, "E2EE_HANDSHAKE_FAILED");
        return true;
      });

      // Replaying the same valid handshake_init ephemeral key must be rejected by the replay cache
      assert.throws(() => acceptClientHandshake({ serverIdentity: id1, init: hs.frame }), (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.payload.code, "E2EE_HANDSHAKE_FAILED");
        return true;
      });

      // MITM wrong server key pinning must fail
      const rogueServer = generateDeviceIdentity("rogue-node");
      const rogueHs = beginClientHandshake({
        clientIdentity: clientId,
        clientLabel: "MacBook Pro",
        serverX25519Pub: id1.x25519_public_key,
        serverEd25519Pub: id1.ed25519_public_key,
      });
      const fakeAck = acceptClientHandshake({
        serverIdentity: rogueServer,
        init: beginClientHandshake({
          clientIdentity: clientId,
          clientLabel: "MacBook Pro",
          serverX25519Pub: rogueServer.x25519_public_key,
          serverEd25519Pub: rogueServer.ed25519_public_key,
        }).frame,
      }).ack;
      assert.throws(() => rogueHs.complete(fakeAck), (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.payload.code, "E2EE_PUBLIC_KEY_MISMATCH");
        return true;
      });
    });
  });

  it("keeps pairing keys and one-time tokens strictly in URL #fragment, never in query string", () => {
    const url = buildPairingUrl({
      relayUrl: "https://relay.conflux.local",
      nodeId: "node-abc",
      x25519PublicKey: "xpub-123",
      ed25519PublicKey: "edpub-456",
      pairingToken: "onetime-token-789",
    });
    const parsedUrl = new URL(url);
    assert.equal(parsedUrl.search, "");
    assert.equal(parsedUrl.hash.includes("onetime-token-789"), true);

    const payload = parsePairingUrl(url);
    assert.ok(payload);
    assert.equal(payload.relay_url, "https://relay.conflux.local");
    assert.equal(payload.node_id, "node-abc");
    assert.equal(payload.x25519_public_key, "xpub-123");
    assert.equal(payload.ed25519_public_key, "edpub-456");
    assert.equal(payload.pairing_token, "onetime-token-789");
  });

  it("runs full zero-knowledge E2EE relay RPC, enforces loopback admin isolation, instant revocation, re-pair, and clean offline status", async () => {
    await withTempDir(async (dir) => {
      const wireMessages: RelayWireMessage[] = [];
      const ticketSecret = "relay-admission-secret-2026";
      const relay = await startRelayServer({
        host: "127.0.0.1",
        port: 0,
        ticketSecret,
        onWireMessage: (msg) => wireMessages.push(msg),
      });

      const app = await startHttpServer({
        host: "127.0.0.1",
        port: 0,
        overrideDataDir: dir,
        enableDocs: false,
        discoveryOptions: { enabled: false },
        federationOptions: { enabled: false },
      });

      try {
        // 1. Configure relay over local HTTP API
        const cfgRes = await app.inject({
          method: "PUT",
          url: "/system/transport/relay",
          payload: {
            enabled: true,
            relay_url: relay.wsUrl,
            ticket_secret: ticketSecret,
          },
        });
        assert.equal(cfgRes.statusCode, 200);

        const transport = (app as typeof app & {
          confluxTransport?: import("../core/transport/manager.js").TransportManager;
        }).confluxTransport;
        assert.ok(transport);
        await transport.getAgent()!.waitUntilConnected(5000);
        assert.equal(relay.onlineNodeCount(), 1);

        // 2. Create one-time #fragment pairing link
        const pairRes = await app.inject({
          method: "POST",
          url: "/system/transport/pairing",
          payload: { label: "随身电脑" },
        });
        assert.equal(pairRes.statusCode, 201);
        const pairing = pairRes.json() as PairingTokenResponse;
        const parsedPairing = parsePairingUrl(pairing.pairing_url);
        assert.ok(parsedPairing);

        // 3. Connect client using ticket + parsed pairing link
        const issuer = new SharedSecretRelayTicketIssuer(ticketSecret);
        const clientIdentity = generateDeviceIdentity("laptop-client-1");
        const client = new RelayE2eeClient({
          relayUrl: parsedPairing.relay_url,
          targetNodeId: parsedPairing.node_id,
          serverX25519Pub: parsedPairing.x25519_public_key,
          serverEd25519Pub: parsedPairing.ed25519_public_key,
          clientIdentity,
          clientLabel: "随身电脑",
          pairingToken: parsedPairing.pairing_token,
          ticket: issuer.issueTicket({ nodeId: parsedPairing.node_id, role: "client" }),
        });
        await client.connect();

        // 4. Execute encrypted RPC into local Fastify server
        const health = await client.request<{ ok: boolean; version: string }>("GET", "/healthz");
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);

        const sensitiveMarker = "ULTRA_SECRET_WORKSPACE_CANARY_991";
        const echoRes = await client.request("GET", `/projects?q=${sensitiveMarker}`);
        assert.equal(echoRes.status, 200);

        // 5. Security boundary: remote relay RPC must NOT reach host-admin, RCE-adjacent, or infinite SSE routes
        const adminStatus = await client.request("GET", "/system/transport/status");
        assert.equal(adminStatus.status, 403);
        const adminShutdown = await client.request("POST", "/system/daemon/shutdown");
        assert.equal(adminShutdown.status, 403);
        const pluginTrust = await client.request("POST", "/plugins/evil/trust", { trusted: true });
        assert.equal(pluginTrust.status, 403);
        const toolPolicy = await client.request("PATCH", "/tools/shell/policy", { policy: "allow_always" });
        assert.equal(toolPolicy.status, 403);
        const prewarm = await client.request("POST", "/runtime/prewarm", {});
        assert.equal(prewarm.status, 403);
        const sseBlocked = await client.request("GET", "/live/events");
        assert.equal(sseBlocked.status, 403);

        // Cross-node ticket confusion must be rejected by relay
        const wrongNodeClient = new RelayE2eeClient({
          relayUrl: parsedPairing.relay_url,
          targetNodeId: parsedPairing.node_id,
          serverX25519Pub: parsedPairing.x25519_public_key,
          serverEd25519Pub: parsedPairing.ed25519_public_key,
          clientIdentity: generateDeviceIdentity("wrong-ticket-client"),
          ticket: issuer.issueTicket({ nodeId: "some-other-node-id", role: "client" }),
        });
        await assert.rejects(() => wrongNodeClient.connect(), (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal(err.payload.code, "RELAY_TICKET_INVALID");
          return true;
        });

        // Third-party cross-session relay_frame injection must NOT disrupt the victim client
        const victimSessionId = (client as unknown as { sessionId: string }).sessionId;
        const attackerWs = new WebSocket(relay.wsUrl);
        await new Promise<void>((res) => attackerWs.addEventListener("open", () => res()));
        attackerWs.send(
          JSON.stringify({
            type: "relay_frame",
            session_id: victimSessionId,
            frame: { kind: "data", seq: 999, nonce: "AAAA", ciphertext: "BBBB", tag: "CCCC" },
          }),
        );
        await new Promise((r) => setTimeout(r, 40));
        attackerWs.close();
        const postAttackHealth = await client.request<{ ok: boolean }>("GET", "/healthz");
        assert.equal(postAttackHealth.status, 200);
        assert.equal(postAttackHealth.body.ok, true);

        // 6. Zero-knowledge wire audit: neither pairing token nor sensitive RPC marker may ever appear in wire traffic
        const wireDump = JSON.stringify(wireMessages);
        assert.equal(wireDump.includes(parsedPairing.pairing_token), false);
        assert.equal(wireDump.includes(sensitiveMarker), false);
        assert.equal(wireDump.includes("/healthz"), false);
        assert.equal(wireDump.includes("/system/daemon/shutdown"), false);

        // 7. Device appears in paired_devices list, and revoking terminates active session & blocks reconnect
        const statusRes = await app.inject({ method: "GET", url: "/system/transport/status" });
        const statusBody = statusRes.json() as TransportStatusSnapshot;
        assert.equal(statusBody.paired_devices.length, 1);
        const deviceId = statusBody.paired_devices[0]!.device_id;

        const revokeRes = await app.inject({
          method: "POST",
          url: `/system/transport/devices/${encodeURIComponent(deviceId)}/revoke`,
        });
        assert.equal(revokeRes.statusCode, 200);
        const revokeBody = revokeRes.json() as { ok: boolean; closed_sessions: number };
        assert.equal(revokeBody.closed_sessions, 1);
        client.close();

        // Reconnect without new pairing token must be rejected with DEVICE_REVOKED
        const blockedClient = new RelayE2eeClient({
          relayUrl: parsedPairing.relay_url,
          targetNodeId: parsedPairing.node_id,
          serverX25519Pub: parsedPairing.x25519_public_key,
          serverEd25519Pub: parsedPairing.ed25519_public_key,
          clientIdentity,
          ticket: issuer.issueTicket({ nodeId: parsedPairing.node_id, role: "client" }),
        });
        await assert.rejects(() => blockedClient.connect(), (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal(err.payload.code, "DEVICE_REVOKED");
          return true;
        });

        // Re-pair same revoked device with a fresh one-time pairing token must succeed
        const pair2Res = await app.inject({
          method: "POST",
          url: "/system/transport/pairing",
          payload: { label: "随身电脑（重新配对）" },
        });
        const parsed2 = parsePairingUrl((pair2Res.json() as PairingTokenResponse).pairing_url)!;
        const repairedClient = new RelayE2eeClient({
          relayUrl: parsed2.relay_url,
          targetNodeId: parsed2.node_id,
          serverX25519Pub: parsed2.x25519_public_key,
          serverEd25519Pub: parsed2.ed25519_public_key,
          clientIdentity,
          clientLabel: "随身电脑（重新配对）",
          pairingToken: parsed2.pairing_token,
          ticket: issuer.issueTicket({ nodeId: parsed2.node_id, role: "client" }),
        });
        await repairedClient.connect();

        // 8. Clean offline notification (no HTTP 502): stop daemon and observe immediate peer_status offline
        const offlinePromise = new Promise<string | undefined>((resolveOffline) => {
          repairedClient.onPeerStatus((online, reason) => {
            if (!online) resolveOffline(reason);
          });
        });
        await app.close();
        const offlineReason = await offlinePromise;
        assert.equal(offlineReason, "daemon_disconnected");
        repairedClient.close();

        // New connection while daemon is offline returns clean PEER_OFFLINE
        const offlineClient = new RelayE2eeClient({
          relayUrl: parsed2.relay_url,
          targetNodeId: parsed2.node_id,
          serverX25519Pub: parsed2.x25519_public_key,
          serverEd25519Pub: parsed2.ed25519_public_key,
          clientIdentity,
          ticket: issuer.issueTicket({ nodeId: parsed2.node_id, role: "client" }),
        });
        await assert.rejects(() => offlineClient.connect(), (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal(err.payload.code, "PEER_OFFLINE");
          return true;
        });
      } finally {
        await app.close().catch(() => {});
        await relay.close();
      }
    });
  });

  it("supports zero-rewrite swapping of PeerIdentityProvider and RelayTicketIssuer", async () => {
    await withTempDir(async (dir) => {
      const serverIdentity = generateDeviceIdentity("enterprise-node-1");
      const allowedClient = generateDeviceIdentity("enterprise-user-1");
      const unauthorizedClient = generateDeviceIdentity("intruder-1");
      const verifyCalls: string[] = [];

      const customTicketIssuer: RelayTicketIssuer = {
        required: true,
        issueTicket: ({ nodeId, role }) => `sso:${role}:${nodeId}`,
        verifyTicket: (ticket, role) => {
          if (!ticket || !ticket.startsWith(`sso:${role}:`)) return null;
          return { node_id: ticket.slice(`sso:${role}:`.length), role, exp: Number.MAX_SAFE_INTEGER };
        },
      };

      const customIdentityProvider: PeerIdentityProvider = {
        getLocalIdentity: () => serverIdentity,
        getPublicIdentity: (): DeviceIdentityPublic => toPublicIdentity(serverIdentity),
        createPairingToken: ({ relayUrl, label }) => ({
          token_id: "sso-managed",
          label: label ?? "Enterprise",
          pairing_url: buildPairingUrl({
            relayUrl,
            nodeId: serverIdentity.node_id,
            x25519PublicKey: serverIdentity.x25519_public_key,
            ed25519PublicKey: serverIdentity.ed25519_public_key,
            pairingToken: "sso-managed",
          }),
          expires_at: new Date(Date.now() + 60_000).toISOString(),
          node_id: serverIdentity.node_id,
          fingerprint: serverIdentity.fingerprint,
        }),
        verifyAndAuthorizePeer: (input: PeerVerificationInput): PeerVerificationResult => {
          verifyCalls.push(input.ed25519PublicKey);
          if (input.ed25519PublicKey !== allowedClient.ed25519_public_key) {
            throw new AppError(
              {
                code: "FORBIDDEN",
                title: "企业身份未授权",
                message: "该设备不在企业目录允许列表中。",
                severity: "modal",
              },
              403,
            );
          }
          const rec: PairedDeviceRecord = {
            device_id: "sso-dev-1",
            label: input.label,
            x25519_public_key: input.x25519PublicKey,
            ed25519_public_key: input.ed25519PublicKey,
            fingerprint: allowedClient.fingerprint,
            paired_at: new Date().toISOString(),
            last_seen_at: new Date().toISOString(),
            revoked_at: null,
          };
          return { allowed: true, device: rec, newlyPaired: false };
        },
        listPairedDevices: () => [],
        revokeDevice: () => null,
      };

      const relay = await startRelayServer({
        host: "127.0.0.1",
        port: 0,
        ticketIssuer: customTicketIssuer,
      });

      const { DaemonRelayAgent } = await import("../core/transport/relay-client.js");
      const agent = new DaemonRelayAgent({
        relayUrl: relay.wsUrl,
        identityProvider: customIdentityProvider,
        ticketIssuer: customTicketIssuer,
        onRpcRequest: async (req) => ({ status: 200, body: { echo: req.path } }),
      });

      try {
        agent.start();
        await agent.waitUntilConnected(5000);

        const goodClient = new RelayE2eeClient({
          relayUrl: relay.wsUrl,
          targetNodeId: serverIdentity.node_id,
          serverX25519Pub: serverIdentity.x25519_public_key,
          serverEd25519Pub: serverIdentity.ed25519_public_key,
          clientIdentity: allowedClient,
          ticket: customTicketIssuer.issueTicket({ nodeId: serverIdentity.node_id, role: "client" }),
        });
        await goodClient.connect();
        const res = await goodClient.request<{ echo: string }>("GET", "/enterprise-ping");
        assert.equal(res.status, 200);
        assert.equal(res.body.echo, "/enterprise-ping");
        goodClient.close();

        const badClient = new RelayE2eeClient({
          relayUrl: relay.wsUrl,
          targetNodeId: serverIdentity.node_id,
          serverX25519Pub: serverIdentity.x25519_public_key,
          serverEd25519Pub: serverIdentity.ed25519_public_key,
          clientIdentity: unauthorizedClient,
          ticket: customTicketIssuer.issueTicket({ nodeId: serverIdentity.node_id, role: "client" }),
        });
        await assert.rejects(() => badClient.connect(), (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal(err.payload.code, "FORBIDDEN");
          return true;
        });
        assert.equal(verifyCalls.length, 2);
      } finally {
        agent.stop();
        await relay.close();
      }
      assert.ok(dir.length > 0);
    });
  });
});
