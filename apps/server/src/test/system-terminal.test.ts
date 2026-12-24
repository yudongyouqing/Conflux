import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startHttpServer } from "../http/server.js";
import { resolveConfig } from "../config.js";
import { openDb } from "../core/db.js";
import { insertThread } from "../core/threads/store.js";
import {
  openDefaultSystemTerminal,
  setSystemTerminalLauncherForTest,
} from "../core/workspace-tools.js";

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolvePort(port)));
    });
    srv.on("error", reject);
  });
}

test("openDefaultSystemTerminal validates directory and invokes OS launcher with absolute cwd", async () => {
  const missingDir = join(tmpdir(), `conflux-missing-term-${Date.now()}`);
  await assert.rejects(
    () => openDefaultSystemTerminal(missingDir),
    (err: { statusCode?: number }) => err.statusCode === 400,
  );

  const dir = mkdtempSync(join(tmpdir(), "conflux-sys-term-"));
  const launchedCwds: string[] = [];
  setSystemTerminalLauncherForTest(async (absCwd) => {
    launchedCwds.push(absCwd);
    return {
      ok: true,
      terminal: "Test Terminal",
      cwd: absCwd,
      message: "已在系统终端 (Test Terminal) 中打开",
    };
  });
  try {
    const res = await openDefaultSystemTerminal(dir);
    assert.equal(res.ok, true);
    assert.equal(res.terminal, "Test Terminal");
    assert.equal(res.cwd, resolve(dir));
    assert.deepEqual(launchedCwds, [resolve(dir)]);
  } finally {
    setSystemTerminalLauncherForTest(null);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("POST /threads/:id/terminal/open-system launches system terminal in thread workdir", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "conflux-sys-term-wd-"));
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-sys-term-data-"));
  const port = await getFreePort();
  const db = openDb(resolveConfig("global", dataDir));
  const thread = insertThread(db, {
    name: "sys-term-thread",
    workdir,
    runtime: "claude",
    kind: "managed",
  });
  db.close();

  const launchedCwds: string[] = [];
  setSystemTerminalLauncherForTest(async (absCwd) => {
    launchedCwds.push(absCwd);
    return {
      ok: true,
      terminal: "Windows Terminal",
      cwd: absCwd,
      message: "已在系统终端 (Windows Terminal) 中打开",
    };
  });

  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    discoveryOptions: { enabled: false },
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    const missingRes = await fetch(`${baseUrl}/threads/nonexistent-thread/terminal/open-system`, {
      method: "POST",
    });
    assert.equal(missingRes.status, 404);

    const res = await fetch(`${baseUrl}/threads/${thread.id}/terminal/open-system`, {
      method: "POST",
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      ok: boolean;
      terminal: string;
      cwd: string;
      message: string;
    };
    assert.equal(body.ok, true);
    assert.equal(body.terminal, "Windows Terminal");
    assert.equal(body.cwd, resolve(workdir));
    assert.match(body.message, /Windows Terminal/);
    assert.deepEqual(launchedCwds, [resolve(workdir)]);
  } finally {
    setSystemTerminalLauncherForTest(null);
    await app.close();
    rmSync(workdir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
