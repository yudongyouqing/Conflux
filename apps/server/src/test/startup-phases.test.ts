import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import type { FastifyInstance } from "fastify";
import { startHttpServer, type BootPhaseTimings } from "../http/server.js";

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

const PHASE_KEYS = ["db_ms", "plugins_ms", "routes_ms", "listen_ms", "total_ms"] as const;

test("boot phase timings are non-negative integers and /healthz answers without waiting on warmups", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-boot-phases-"));
  const port = await getFreePort();
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    pluginsHomeDir: join(dataDir, "plugins"),
    extensionHostOptions: { autoSync: true },
    discoveryOptions: { enabled: false },
  });

  try {
    const timings = (
      app as FastifyInstance & { confluxBootTimings?: BootPhaseTimings }
    ).confluxBootTimings;
    assert.ok(timings, "boot phase timings must be exposed on the app instance");
    for (const key of PHASE_KEYS) {
      assert.equal(Number.isInteger(timings[key]), true, `${key} must be an integer`);
      assert.ok(timings[key] >= 0, `${key} must be non-negative, got ${timings[key]}`);
    }

    const startedAt = performance.now();
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    const healthzMs = performance.now() - startedAt;
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; schema: string; service: string };
    assert.equal(body.ok, true);
    assert.equal(body.schema, "v2");
    assert.equal(body.service, "conflux");
    assert.ok(healthzMs < 1000, `/healthz must answer promptly, took ${healthzMs}ms`);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
