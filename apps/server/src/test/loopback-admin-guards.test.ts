import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { startHttpServer } from "../http/server.js";
import { RESET_ALL_CONFIRM_TOKEN } from "../core/reset-storage.js";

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

function makeFakePng(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([sig, Buffer.alloc(32, 0x41)]);
}

const LAN_PEER = "192.168.1.50";
const TAILNET_PEER = "100.101.102.103";

test("destructive settings, appearance media writes and the federation console are loopback-only", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-loopback-guard-"));
  const port = await getFreePort();
  let app: FastifyInstance;
  try {
    app = await startHttpServer({
      host: "127.0.0.1",
      port,
      overrideDataDir: dataDir,
      discoveryOptions: { enabled: false },
      federationOptions: { enabled: false },
    });
  } catch (err) {
    rmSync(dataDir, { recursive: true, force: true });
    throw err;
  }

  const jsonHeaders = { "content-type": "application/json" };

  try {
    // ---- 1. Non-loopback LAN/Tailnet callers are refused with 403 ----
    // app.inject({ remoteAddress }) drives req.socket.remoteAddress, so these
    // requests simulate a remote browser/peer without touching the network.
    const denyCases: Array<{
      method: "GET" | "PUT" | "POST" | "DELETE";
      url: string;
      payload?: string | Buffer;
      headers?: Record<string, string>;
    }> = [
      { method: "PUT", url: "/settings", payload: JSON.stringify({ default_model: "x" }), headers: jsonHeaders },
      // Even WITH the valid confirm token, reset-all stays loopback-only.
      {
        method: "POST",
        url: "/settings/reset-all",
        payload: JSON.stringify({ confirm: RESET_ALL_CONFIRM_TOKEN }),
        headers: jsonHeaders,
      },
      {
        method: "PUT",
        url: "/settings/takeover",
        payload: JSON.stringify({ takeover_mode: "worktree_fork" }),
        headers: jsonHeaders,
      },
      {
        method: "POST",
        url: "/appearance/media",
        payload: makeFakePng(),
        headers: { "content-type": "image/png", "x-conflux-filename": "bg.png" },
      },
      // Guard fires before the existence check, so even unknown ids get 403.
      { method: "DELETE", url: "/appearance/media/nonexistent" },
      { method: "GET", url: "/federation/nodes" },
    ];
    for (const peer of [LAN_PEER, TAILNET_PEER]) {
      for (const c of denyCases) {
        const res = await app.inject({
          method: c.method,
          url: c.url,
          remoteAddress: peer,
          headers: c.headers,
          payload: c.payload,
        });
        assert.equal(
          res.statusCode,
          403,
          `${peer} ${c.method} ${c.url} must be rejected for non-loopback callers`,
        );
        const body = res.json() as { code?: string; message?: string };
        assert.equal(body.code, "FORBIDDEN");
        assert.ok(body.message);
      }
    }

    // Sibling admin routes keep their pre-existing loopback guard: the whole
    // local-console surface stays consistent under one canonical helper.
    for (const c of [
      { method: "GET" as const, url: "/federation/nodes/remote-node/workspace" },
      {
        method: "PUT" as const,
        url: "/federation/settings",
        payload: JSON.stringify({ auto_discovery: false }),
      },
      { method: "POST" as const, url: "/federation/refresh" },
      {
        method: "POST" as const,
        url: "/federation/nodes/test",
        payload: JSON.stringify({ base_url: "http://127.0.0.1:1" }),
      },
      {
        method: "POST" as const,
        url: "/system/tailscale/serve",
        payload: JSON.stringify({ enabled: true }),
      },
    ]) {
      const res = await app.inject({
        method: c.method,
        url: c.url,
        remoteAddress: LAN_PEER,
        headers: "payload" in c ? jsonHeaders : undefined,
        payload: "payload" in c ? c.payload : undefined,
      });
      assert.equal(res.statusCode, 403, `pre-existing guard must keep rejecting ${c.method} ${c.url}`);
      const body = res.json() as { code?: string; message?: string };
      assert.equal(body.code, "FORBIDDEN");
      assert.ok(body.message);
    }

    // The guard must trust only the socket address: spoofed forwarding
    // headers can never launder a LAN peer into a loopback caller.
    const spoofed = await app.inject({
      method: "PUT",
      url: "/settings",
      remoteAddress: LAN_PEER,
      headers: { ...jsonHeaders, "x-forwarded-for": "127.0.0.1" },
      payload: JSON.stringify({}),
    });
    assert.equal(spoofed.statusCode, 403, "x-forwarded-for must not bypass the loopback guard");

    // Only 127.0.0.1 / ::1 / ::ffff:127.0.0.1 count as local: the wider
    // 127.0.0.0/8 range (e.g. 127.0.0.2) is deliberately NOT admitted.
    const oddLoopback = await app.inject({
      method: "GET",
      url: "/federation/nodes",
      remoteAddress: "127.0.0.2",
    });
    assert.equal(oddLoopback.statusCode, 403, "127.0.0.0/8 beyond 127.0.0.1 stays rejected");

    // ---- 2. Read endpoints stay reachable for remote browser UIs ----
    for (const url of ["/settings", "/settings/takeover", "/appearance/media"]) {
      const res = await app.inject({ method: "GET", url, remoteAddress: LAN_PEER });
      assert.equal(res.statusCode, 200, `reads must stay reachable for remote UIs: ${url}`);
    }

    // ---- 3. Loopback callers (default + IPv4-mapped IPv6 + IPv6) keep working ----
    const putSettings = await app.inject({
      method: "PUT",
      url: "/settings",
      headers: jsonHeaders,
      payload: JSON.stringify({ default_model: "claude-opus-4-6" }),
    });
    assert.equal(putSettings.statusCode, 200);

    const putTakeover = await app.inject({
      method: "PUT",
      url: "/settings/takeover",
      headers: jsonHeaders,
      payload: JSON.stringify({ takeover_mode: "worktree_fork" }),
    });
    assert.equal(putTakeover.statusCode, 200);
    assert.equal((putTakeover.json() as { takeover_mode: string }).takeover_mode, "worktree_fork");

    const upload = await app.inject({
      method: "POST",
      url: "/appearance/media",
      headers: { "content-type": "image/png", "x-conflux-filename": encodeURIComponent("壁纸.png") },
      payload: makeFakePng(),
    });
    assert.equal(upload.statusCode, 201);
    const uploadedId = (upload.json() as { item: { id: string } }).item.id;

    // Unknown media ids fall through to the regular 404 for loopback callers,
    // proving the guard admits local traffic before existence checks run.
    const loopbackMiss = await app.inject({ method: "DELETE", url: "/appearance/media/nonexistent" });
    assert.equal(loopbackMiss.statusCode, 404);

    const del = await app.inject({ method: "DELETE", url: `/appearance/media/${uploadedId}` });
    assert.equal(del.statusCode, 200);

    const refresh = await app.inject({ method: "POST", url: "/federation/refresh" });
    assert.equal(refresh.statusCode, 200);
    assert.equal((refresh.json() as { ok: boolean }).ok, true);

    for (const local of ["::ffff:127.0.0.1", "::1"]) {
      const nodes = await app.inject({ method: "GET", url: "/federation/nodes", remoteAddress: local });
      assert.equal(nodes.statusCode, 200, `IPv6-form loopback callers must pass: ${local}`);
      const body = nodes.json() as { nodes: unknown[]; settings: unknown };
      assert.ok(Array.isArray(body.nodes));
      assert.ok(body.settings);
      const settings = await app.inject({
        method: "PUT",
        url: "/settings",
        remoteAddress: local,
        headers: jsonHeaders,
        payload: JSON.stringify({}),
      });
      assert.equal(settings.statusCode, 200, `IPv6-form loopback callers must pass: ${local}`);
    }

    // Last because it wipes the DB: loopback reset-all with the valid token
    // still succeeds end-to-end behind the new guard.
    const reset = await app.inject({
      method: "POST",
      url: "/settings/reset-all",
      headers: jsonHeaders,
      payload: JSON.stringify({ confirm: RESET_ALL_CONFIRM_TOKEN }),
    });
    assert.equal(reset.statusCode, 200);
    assert.equal((reset.json() as { ok: boolean }).ok, true);
  } finally {
    // Swallow close failures so cleanup always runs and the original
    // assertion error (not a teardown error) surfaces.
    await app.close().catch(() => {});
    rmSync(dataDir, { recursive: true, force: true });
  }
});
