import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WEB_CONSOLE_ID } from "@conflux/shared";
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

test("POST /settings/reset-all requires explicit confirmation, wipes DB & dataDir artifacts, and keeps server healthy", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-reset-all-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-reset-all-repo-"));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    discoveryOptions: { enabled: false },
    federationOptions: { enabled: false },
  });

  const headers = { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID };

  try {
    // Seed project, runtime setting, backdrop media, attachment dir, secret key & desktop log.
    const projRes = await fetch(`${baseUrl}/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ root_path: repoDir, name: "ResetDemo" }),
    });
    assert.equal(projRes.status, 201);

    const setRes = await fetch(`${baseUrl}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ default_model: "claude-opus-4-6" }),
    });
    assert.equal(setRes.status, 200);

    mkdirSync(join(dataDir, "attachments", "thr-demo"), { recursive: true });
    writeFileSync(join(dataDir, "attachments", "thr-demo", "sample.png"), "png-bytes");
    mkdirSync(join(dataDir, "appearance-media"), { recursive: true });
    writeFileSync(join(dataDir, "appearance-media", "bg.webp"), "webp-bytes");
    writeFileSync(join(dataDir, "plugin-secrets.key"), Buffer.alloc(32, 7));
    writeFileSync(join(dataDir, "desktop-server.log"), "keep-live-log\n", "utf8");

    // 1. Missing or invalid confirm token must fail with 400 and leave data intact.
    const badRes = await fetch(`${baseUrl}/settings/reset-all`, {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: "WRONG" }),
    });
    assert.equal(badRes.status, 400);

    const beforeProjects = (await fetch(`${baseUrl}/projects`).then((r) => r.json())) as {
      projects: Array<{ name: string }>;
    };
    assert.equal(beforeProjects.projects.length, 1);

    // 2. Valid confirm token wipes all tables and non-live dataDir entries.
    const okRes = await fetch(`${baseUrl}/settings/reset-all`, {
      method: "POST",
      headers,
      body: JSON.stringify({ confirm: RESET_ALL_CONFIRM_TOKEN }),
    });
    assert.equal(okRes.status, 200);
    const body = (await okRes.json()) as {
      ok: boolean;
      cleared_tables: number;
      cleared_paths: number;
    };
    assert.equal(body.ok, true);
    assert.ok(body.cleared_tables >= 20, `expected >= 20 tables cleared, got ${body.cleared_tables}`);
    assert.ok(body.cleared_paths >= 3, `expected >= 3 paths cleared, got ${body.cleared_paths}`);

    // Verify files removed, while active DB and log remain intact.
    assert.equal(existsSync(join(dataDir, "attachments")), false);
    assert.equal(existsSync(join(dataDir, "appearance-media")), false);
    assert.equal(existsSync(join(dataDir, "plugin-secrets.key")), false);
    assert.equal(existsSync(join(dataDir, "conflux-v2.db")), true);
    assert.equal(existsSync(join(dataDir, "desktop-server.log")), true);
    // User repository directory must never be touched.
    assert.equal(existsSync(repoDir), true);

    // 3. Server immediately serves empty state and accepts fresh writes.
    const afterProjects = (await fetch(`${baseUrl}/projects`).then((r) => r.json())) as {
      projects: Array<{ name: string }>;
    };
    assert.equal(afterProjects.projects.length, 0);

    const afterSettings = (await fetch(`${baseUrl}/settings`).then((r) => r.json())) as {
      settings: { default_model?: string | null };
    };
    assert.equal(afterSettings.settings.default_model ?? null, null);

    const recreateRes = await fetch(`${baseUrl}/projects`, {
      method: "POST",
      headers,
      body: JSON.stringify({ root_path: repoDir, name: "AfterReset" }),
    });
    assert.equal(recreateRes.status, 201);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  }
});
