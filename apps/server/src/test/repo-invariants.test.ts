import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { resolveConfig, resolveHttpHost } from "../config.js";
import { openDb, stopWalCheckpoint } from "../core/db.js";
import { defaultDiscoveryOptions } from "../core/discovery/coordinator.js";
import { assertPrivatePeerUrl } from "../core/federation/types.js";
import { ensureMcpThread } from "../mcp/server.js";
import { getThread, listExternalThreadSnapshots } from "../core/threads/store.js";
import { makeDb } from "./helpers.js";

test("repo invariant: session discovery and Mica auto-match stay opt-in by default", () => {
  const opts = defaultDiscoveryOptions();
  assert.equal(opts.enabled, false, "discovery must stay disabled by default so tests never touch real CLI homes");
  assert.equal(opts.enableMicaAutoMatch, false, "Mica auto-match must stay opt-in so tests never shell out to host Mica");
});

test("repo invariant: HTTP server default host bind is loopback-only", () => {
  const prev = process.env.CONFLUX_HOST;
  delete process.env.CONFLUX_HOST;
  try {
    assert.equal(resolveHttpHost(undefined), "127.0.0.1");
  } finally {
    if (prev !== undefined) process.env.CONFLUX_HOST = prev;
  }
});

test("repo invariant: federation peer URL SSRF guard rejects public targets and permits loopback/LAN/Tailnet", () => {
  assert.equal(assertPrivatePeerUrl("http://127.0.0.1:9527"), true);
  assert.equal(assertPrivatePeerUrl("http://192.168.1.50:9527"), true);
  assert.equal(assertPrivatePeerUrl("http://100.80.12.34:9527"), true);
  assert.equal(assertPrivatePeerUrl("https://mac.tail1234.ts.net"), true);
  assert.equal(assertPrivatePeerUrl("https://example.com"), false);
  assert.equal(assertPrivatePeerUrl("http://8.8.8.8:9527"), false);
});

test("repo invariant: remote MCP host never inherits local MICA_PANE_ID env", async () => {
  const { db, dataDir, cleanup } = makeDb();
  const prevPane = process.env.MICA_PANE_ID;
  process.env.MICA_PANE_ID = "99";
  try {
    const id = await ensureMcpThread(db, {
      id: "remote-host-invariant",
      host: "remote-macbook-pro",
      project_dir: "/Users/dev/project",
      runtime: "claude",
    });
    const thread = getThread(db, id);
    assert.ok(thread);
    assert.equal(thread.mica_pane_id, null, "remote hosts must never inherit local MICA_PANE_ID");
  } finally {
    if (prevPane === undefined) delete process.env.MICA_PANE_ID;
    else process.env.MICA_PANE_ID = prevPane;
    cleanup();
    void dataDir;
  }
});

test("repo invariant: openDb upgrades pre-existing v24 database missing heartbeat_at and presence_owner", () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-v24-upgrade-"));
  const cfg = resolveConfig("global", dir);
  const legacy = new Database(cfg.dbPath);
  try {
    legacy.exec(`
      CREATE TABLE agent_threads (
        id TEXT PRIMARY KEY,
        project_id INTEGER,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'external',
        runtime TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'idle',
        approval_mode TEXT NOT NULL DEFAULT 'ask',
        incoming_call_mode TEXT NOT NULL DEFAULT 'auto',
        host TEXT NOT NULL DEFAULT 'localhost',
        workdir TEXT NOT NULL,
        worktree_path TEXT,
        worktree_branch TEXT,
        base_branch TEXT,
        pr_url TEXT,
        preview_url TEXT,
        external_session_id TEXT,
        origin TEXT NOT NULL DEFAULT 'discovered',
        transcript_path TEXT,
        source_variant TEXT,
        model TEXT,
        instructions TEXT,
        extra_env TEXT,
        provider_thread_id TEXT,
        owner_token TEXT,
        active_turn_id TEXT,
        pid INTEGER,
        mica_pane_id INTEGER,
        parent_thread_id TEXT,
        last_synced_context_id INTEGER NOT NULL DEFAULT 0,
        last_seen_at TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      PRAGMA user_version = 24;
    `);
  } finally {
    legacy.close();
  }

  const upgraded = openDb(cfg);
  try {
    const cols = new Set(
      (upgraded.pragma("table_info(agent_threads)") as Array<{ name: string }>).map((c) => c.name),
    );
    assert.equal(cols.has("heartbeat_at"), true, "heartbeat_at must be added when upgrading v24");
    assert.equal(cols.has("presence_owner"), true, "presence_owner must be added when upgrading v24");
    assert.deepEqual(listExternalThreadSnapshots(upgraded), []);
  } finally {
    stopWalCheckpoint(upgraded);
    upgraded.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
