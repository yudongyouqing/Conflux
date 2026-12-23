import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WEB_CONSOLE_ID } from "@conflux/shared";
import { makeDb } from "./helpers.js";
import { startHttpServer } from "../http/server.js";
import {
  getRuntimeSettings,
  MAX_AUTONOMOUS_HOPS,
  MAX_PAIR_COOLDOWN_MS,
  MIN_AUTONOMOUS_HOPS,
  MIN_PAIR_COOLDOWN_MS,
  saveRuntimeSettings,
} from "../core/runtime-env.js";

const SETTINGS_VIEW_SRC = fileURLToPath(
  new URL("../../../web/src/components/SettingsView.tsx", import.meta.url),
);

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

function assertBadRequest(err: unknown, pattern: RegExp): void {
  const e = err as Error & { statusCode?: unknown };
  assert.equal(
    e.statusCode,
    400,
    "out-of-range guardrail values must fail as 400, not silently persist",
  );
  assert.match(e.message, pattern);
}

/** saveRuntimeSettings throws synchronously, so assert.rejects cannot be used. */
function expectBadRequest(fn: () => unknown, pattern: RegExp): void {
  try {
    fn();
  } catch (err) {
    assertBadRequest(err, pattern);
    return;
  }
  assert.fail("expected saveRuntimeSettings to reject the out-of-range guardrail value");
}

test("saveRuntimeSettings accepts boundary values and rejects out-of-range guardrail numbers with 400", () => {
  const { db, cleanup } = makeDb();
  try {
    // Boundaries of both ranges round-trip exactly.
    saveRuntimeSettings(db, {
      max_autonomous_hops: MIN_AUTONOMOUS_HOPS,
      pair_cooldown_ms: MIN_PAIR_COOLDOWN_MS,
    });
    assert.equal(getRuntimeSettings(db).max_autonomous_hops, MIN_AUTONOMOUS_HOPS);
    assert.equal(getRuntimeSettings(db).pair_cooldown_ms, MIN_PAIR_COOLDOWN_MS);
    saveRuntimeSettings(db, {
      max_autonomous_hops: MAX_AUTONOMOUS_HOPS,
      pair_cooldown_ms: MAX_PAIR_COOLDOWN_MS,
    });
    assert.equal(getRuntimeSettings(db).max_autonomous_hops, MAX_AUTONOMOUS_HOPS);
    assert.equal(getRuntimeSettings(db).pair_cooldown_ms, MAX_PAIR_COOLDOWN_MS);

    // A finite fractional cooldown stays accepted (floored), as before.
    saveRuntimeSettings(db, { pair_cooldown_ms: 1500.7 });
    assert.equal(getRuntimeSettings(db).pair_cooldown_ms, 1500);

    // Hops above the cap (the old UI allowed 50) is a caller error...
    expectBadRequest(
      () => saveRuntimeSettings(db, { max_autonomous_hops: MAX_AUTONOMOUS_HOPS + 1 }),
      new RegExp(`${MIN_AUTONOMOUS_HOPS}-${MAX_AUTONOMOUS_HOPS}`),
    );
    // ...and so are below-minimum hops and a non-integer value.
    expectBadRequest(
      () => saveRuntimeSettings(db, { max_autonomous_hops: 0 }),
      /最大互调跳数/,
    );
    expectBadRequest(
      () => saveRuntimeSettings(db, { max_autonomous_hops: 7.5 }),
      /最大互调跳数/,
    );
    // Cooldown above the cap is likewise explicit instead of a silent fallback.
    expectBadRequest(
      () => saveRuntimeSettings(db, { pair_cooldown_ms: MAX_PAIR_COOLDOWN_MS + 1 }),
      new RegExp(`${MIN_PAIR_COOLDOWN_MS}-${MAX_PAIR_COOLDOWN_MS}`),
    );
    expectBadRequest(
      () => saveRuntimeSettings(db, { pair_cooldown_ms: -1 }),
      /互调冷却/,
    );

    // Rejected saves never touch the previously stored values.
    const settled = getRuntimeSettings(db);
    assert.equal(settled.max_autonomous_hops, MAX_AUTONOMOUS_HOPS);
    assert.equal(settled.pair_cooldown_ms, 1500);

    // Absent fields keep partial-patch semantics: only cooldown changes here.
    saveRuntimeSettings(db, { pair_cooldown_ms: 2000 });
    const after = getRuntimeSettings(db);
    assert.equal(after.max_autonomous_hops, MAX_AUTONOMOUS_HOPS);
    assert.equal(after.pair_cooldown_ms, 2000);
  } finally {
    cleanup();
  }
});

test("PUT /settings returns 400 with a clear message for out-of-range guardrails and keeps stored settings", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-guardrail-http-"));
  const port = await getFreePort();
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    discoveryOptions: { enabled: false },
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  const headers = { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID };
  try {
    const before = (await (await fetch(`${baseUrl}/settings`)).json()) as {
      settings: { max_autonomous_hops: number; pair_cooldown_ms: number };
    };

    const hopsRes = await fetch(`${baseUrl}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ max_autonomous_hops: 30 }),
    });
    assert.equal(hopsRes.status, 400);
    const hopsBody = (await hopsRes.json()) as { message?: string };
    assert.match(hopsBody.message ?? "", /1-20/);

    const cooldownRes = await fetch(`${baseUrl}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ pair_cooldown_ms: 120000 }),
    });
    assert.equal(cooldownRes.status, 400);
    const cooldownBody = (await cooldownRes.json()) as { message?: string };
    assert.match(cooldownBody.message ?? "", /60000/);

    // Neither rejected write may leak into storage.
    const after = (await (await fetch(`${baseUrl}/settings`)).json()) as {
      settings: { max_autonomous_hops: number; pair_cooldown_ms: number };
    };
    assert.deepEqual(
      { hops: after.settings.max_autonomous_hops, cooldown: after.settings.pair_cooldown_ms },
      { hops: before.settings.max_autonomous_hops, cooldown: before.settings.pair_cooldown_ms },
    );

    // A clamped, in-range save still succeeds end-to-end.
    const okRes = await fetch(`${baseUrl}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ max_autonomous_hops: 20, pair_cooldown_ms: 60000 }),
    });
    assert.equal(okRes.status, 200);
    const okBody = (await okRes.json()) as {
      settings: { max_autonomous_hops: number; pair_cooldown_ms: number };
    };
    assert.equal(okBody.settings.max_autonomous_hops, 20);
    assert.equal(okBody.settings.pair_cooldown_ms, 60000);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("SettingsView mirrors the exact server guardrail constants (UI/server parity pin)", () => {
  const src = readFileSync(SETTINGS_VIEW_SRC, "utf8");
  const mirrored = (name: string): string => {
    const match = src.match(new RegExp(`^const ${name} = ([^;]+);`, "m"));
    assert.ok(match, `SettingsView.tsx must declare a top-level ${name} constant`);
    return match[1]!.trim();
  };
  const numericLiteral = (name: string): number => {
    const raw = mirrored(name).replace(/_/g, "");
    const value = Number(raw);
    assert.ok(Number.isFinite(value), `${name} must be a numeric literal, got: ${raw}`);
    return value;
  };
  assert.equal(numericLiteral("MIN_AUTONOMOUS_HOPS"), MIN_AUTONOMOUS_HOPS);
  assert.equal(numericLiteral("MAX_AUTONOMOUS_HOPS"), MAX_AUTONOMOUS_HOPS);
  assert.equal(numericLiteral("MIN_PAIR_COOLDOWN_MS"), MIN_PAIR_COOLDOWN_MS);
  assert.equal(numericLiteral("MAX_PAIR_COOLDOWN_MS"), MAX_PAIR_COOLDOWN_MS);
  // The inputs must actually consume the constants, not re-hardcode numbers.
  assert.match(src, /min=\{MIN_AUTONOMOUS_HOPS\}/);
  assert.match(src, /max=\{MAX_AUTONOMOUS_HOPS\}/);
  assert.match(src, /min=\{MIN_PAIR_COOLDOWN_MS\}/);
  assert.match(src, /max=\{MAX_PAIR_COOLDOWN_MS\}/);
});
