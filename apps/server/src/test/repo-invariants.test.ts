import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveHttpHost } from "../config.js";
import { defaultDiscoveryOptions } from "../core/discovery/coordinator.js";
import { assertPrivatePeerUrl } from "../core/federation/types.js";
import { ensureMcpThread } from "../mcp/server.js";
import { getThread } from "../core/threads/store.js";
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

test("repo invariant: remote MCP host never inherits local MICA_PANE_ID env", () => {
  const { db, dataDir, cleanup } = makeDb();
  const prevPane = process.env.MICA_PANE_ID;
  process.env.MICA_PANE_ID = "99";
  try {
    const id = ensureMcpThread(db, {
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
