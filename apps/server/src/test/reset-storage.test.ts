import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WEB_CONSOLE_ID } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { RESET_ALL_CONFIRM_TOKEN, resetAllLocalStorage } from "../core/reset-storage.js";
import type { ThreadManager } from "../core/threads/executor.js";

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
      failed_paths: string[];
    };
    assert.equal(body.ok, true);
    assert.ok(body.cleared_tables >= 20, `expected >= 20 tables cleared, got ${body.cleared_tables}`);
    assert.ok(body.cleared_paths >= 3, `expected >= 3 paths cleared, got ${body.cleared_paths}`);
    assert.deepEqual(body.failed_paths, [], "clean reset must report zero failed paths");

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

test("resetAllLocalStorage reports locked dataDir entries in failed_paths while tables and other paths still wipe", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-reset-all-locked-"));
  const db = new Database(":memory:");
  db.exec("CREATE TABLE projects (id INTEGER PRIMARY KEY, name TEXT)");
  db.exec("INSERT INTO projects (name) VALUES ('demo')");

  // Seed removable + locked entries plus one keep-list entry (the live log).
  mkdirSync(join(dataDir, "attachments", "thr-demo"), { recursive: true });
  writeFileSync(join(dataDir, "attachments", "thr-demo", "sample.png"), "png-bytes");
  mkdirSync(join(dataDir, "appearance-media"), { recursive: true });
  writeFileSync(join(dataDir, "appearance-media", "bg.webp"), "webp-bytes");
  writeFileSync(join(dataDir, "plugin-secrets.key"), Buffer.alloc(32, 7));
  writeFileSync(join(dataDir, "desktop-server.log"), "keep-live-log\n", "utf8");

  const threadManager = {
    shutdown: async () => {},
    startQueuePolling: () => {},
  } as unknown as ThreadManager;

  try {
    const result = await resetAllLocalStorage({
      db,
      dbPath: ":memory:",
      dataDir,
      threadManager,
      // Simulate a Windows EBUSY lock held by antivirus/another handle on
      // exactly one entry; every other removal goes through real rmSync.
      removePath: (target) => {
        if (target === join(dataDir, "appearance-media")) {
          throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        }
        rmSync(target, { recursive: true, force: true });
      },
    });

    assert.equal(result.ok, true);
    assert.deepEqual(result.failed_paths, ["appearance-media"]);
    assert.ok(result.cleared_paths >= 2, `expected >= 2 paths cleared, got ${result.cleared_paths}`);

    // Tables still wiped cleanly despite the locked file.
    const rows = db.prepare("SELECT COUNT(*) AS c FROM projects").get() as { c: number };
    assert.equal(rows.c, 0);

    // Unlocked siblings removed; the locked dir and the live log survive.
    assert.equal(existsSync(join(dataDir, "attachments")), false);
    assert.equal(existsSync(join(dataDir, "plugin-secrets.key")), false);
    assert.equal(existsSync(join(dataDir, "appearance-media")), true);
    assert.equal(existsSync(join(dataDir, "desktop-server.log")), true);
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
