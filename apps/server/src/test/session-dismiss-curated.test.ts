import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import type { LiveEventEnvelope } from "@conflux/shared";
import { openDb, SCHEMA_VERSION } from "../core/db.js";
import { startHttpServer } from "../http/server.js";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";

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

test("soft-dismiss hides observed sessions without touching disk jsonl, resists passive poll resurrection, and allows re-import", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cfx-dismiss-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "cfx-dismiss-repo-"));
  const claudeHome = mkdtempSync(join(tmpdir(), "cfx-dismiss-claude-"));

  const projectSlug = repoDir.replace(/[:\\/]/g, "-");
  const projDir = join(claudeHome, "projects", projectSlug);
  mkdirSync(projDir, { recursive: true });
  mkdirSync(join(claudeHome, "sessions"), { recursive: true });

  const sessionId = "claude-dismiss-test-1";
  const sessionMetaPath = join(claudeHome, "sessions", `${sessionId}.json`);
  writeFileSync(
    sessionMetaPath,
    JSON.stringify({ pid: process.pid, sessionId, cwd: repoDir }),
    "utf8",
  );
  const transcriptPath = join(projDir, `${sessionId}.jsonl`);
  const originalContent =
    `${JSON.stringify({
      type: "user",
      cwd: repoDir,
      message: { content: "帮我检查支付接口超时" },
      timestamp: new Date(Date.now() - 120_000).toISOString(),
    })}\n` +
    `${JSON.stringify({
      type: "assistant",
      cwd: repoDir,
      message: { content: [{ type: "text", text: "已经定位到重试退避配置。" }], stop_reason: "end_turn" },
      timestamp: new Date(Date.now() - 60_000).toISOString(),
    })}\n`;
  writeFileSync(transcriptPath, originalContent, "utf8");

  resetLiveEventBusForTest();
  const events: LiveEventEnvelope[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => {
    if (ev.type === "thread.updated") events.push(ev);
  });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    discoveryOptions: {
      enabled: true,
      claudeHome,
      codexHome: join(claudeHome, "codex-empty"),
      agyHomes: [],
      pollIntervalMs: 60_000,
    },
  });
  const discovery = (app as unknown as { confluxDiscovery: { scanOnce(): Promise<void> } }).confluxDiscovery;
  await discovery.scanOnce();

  try {
    // 1. Passive scan observed the recent offline session (imported_at is null).
    const beforeList = (await (await fetch(`${baseUrl}/threads`)).json()) as {
      threads: Array<{ id: string; external_session_id: string | null; imported_at?: string | null }>;
    };
    const observed = beforeList.threads.find((t) => t.external_session_id === sessionId);
    assert.ok(observed, "recent passive session should be discovered initially");
    assert.equal(observed.imported_at ?? null, null, "passive observation must not set imported_at");

    // 2. Soft-dismiss via HTTP: returns 200 and hides from /threads & /workspace/tree.
    const dismissRes = await fetch(`${baseUrl}/threads/${observed.id}/dismiss`, { method: "POST" });
    assert.equal(dismissRes.status, 200);
    assert.deepEqual(await dismissRes.json(), { ok: true, id: observed.id });

    // Second dismiss on already-dismissed thread returns 404.
    const dismissAgain = await fetch(`${baseUrl}/threads/${observed.id}/dismiss`, { method: "POST" });
    assert.equal(dismissAgain.status, 404);

    // Disk .jsonl file is 100% untouched.
    assert.equal(existsSync(transcriptPath), true);
    assert.equal(readFileSync(transcriptPath, "utf8"), originalContent);

    const afterDismiss = (await (await fetch(`${baseUrl}/workspace/tree`)).json()) as {
      threads: Array<{ id: string }>;
    };
    assert.equal(
      afterDismiss.threads.some((t) => t.id === observed.id),
      false,
      "dismissed session must be absent from workspace tree",
    );
    assert.equal(
      events.some((e) => e.thread_id === observed.id && (e.payload as { action?: string }).action === "dismissed"),
      true,
      "dismiss must broadcast thread.updated(action=dismissed)",
    );

    // 3. Once the live process exits, subsequent passive scan MUST NOT resurrect the dismissed session.
    rmSync(sessionMetaPath, { force: true });
    await discovery.scanOnce();
    const afterRescan = (await (await fetch(`${baseUrl}/threads`)).json()) as {
      threads: Array<{ id: string }>;
    };
    assert.equal(
      afterRescan.threads.some((t) => t.id === observed.id),
      false,
      "passive discovery poll must not resurrect a soft-dismissed session",
    );

    // 4. Archive search reports the dismissed session as available to re-import (already_imported: false).
    const archiveRes = (await (
      await fetch(`${baseUrl}/threads/archive?include_recent=1&dir=${encodeURIComponent(repoDir)}`)
    ).json()) as {
      sessions: Array<{ external_session_id: string; already_imported: boolean }>;
    };
    const archivedEntry = archiveRes.sessions.find((s) => s.external_session_id === sessionId);
    assert.ok(archivedEntry, "dismissed session must remain discoverable in archive modal");
    assert.equal(archivedEntry.already_imported, false);

    // 5. Explicit import restores the session, clears dismissed_at, and stamps imported_at.
    const importRes = await fetch(`${baseUrl}/threads/archive/import`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        runtime: "claude",
        external_session_id: sessionId,
        ensure_project: true,
      }),
    });
    assert.equal(importRes.status, 201);
    const { thread: restored } = (await importRes.json()) as {
      thread: { id: string; imported_at?: string | null };
    };
    assert.equal(restored.id, observed.id);
    assert.ok(restored.imported_at, "explicit archive import must stamp imported_at");

    const afterReimport = (await (await fetch(`${baseUrl}/workspace/tree`)).json()) as {
      threads: Array<{ id: string; imported_at?: string | null }>;
    };
    const foundRestored = afterReimport.threads.find((t) => t.id === observed.id);
    assert.ok(foundRestored, "re-imported session must reappear in workspace tree");
    assert.ok(foundRestored.imported_at);
  } finally {
    unsubscribe();
    await app.close();
    for (const dir of [dataDir, repoDir, claudeHome]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // ignore transient Windows handle release
      }
    }
  }
});

test("openDb migrates existing v27 databases to add dismissed_at and imported_at columns", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfx-mig-v27-"));
  const dbPath = join(dir, "conflux-v2.db");
  try {
    // Simulate a legacy v27 DB created before dismissed_at / imported_at existed.
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE agent_threads (
        id TEXT PRIMARY KEY,
        project_id INTEGER,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'managed',
        runtime TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'idle',
        workdir TEXT NOT NULL,
        external_session_id TEXT,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      PRAGMA user_version = 27;
    `);
    raw.close();

    const migrated = openDb({ dataDir: dir, dbPath, host: "127.0.0.1", port: 0, logLevel: "silent" });
    try {
      const version = migrated.pragma("user_version", { simple: true }) as number;
      assert.equal(version, SCHEMA_VERSION);
      const cols = new Set(
        (migrated.pragma("table_info(agent_threads)") as Array<{ name: string }>).map((c) => c.name),
      );
      assert.equal(cols.has("dismissed_at"), true);
      assert.equal(cols.has("imported_at"), true);
    } finally {
      migrated.close();
    }
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // ignore transient Windows handle release
    }
  }
});
