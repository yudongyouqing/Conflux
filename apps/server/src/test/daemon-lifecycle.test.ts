import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireDaemonLock,
  buildLinuxSystemdUnit,
  buildMacLaunchAgentPlist,
  buildWindowsStartupVbs,
  daemonLockPath,
  getDaemonAutostartStatus,
  getDaemonStatus,
  inspectRunningDaemon,
  installDaemonAutostart,
  readRuntimeInfo,
  releaseDaemonLock,
  removeRuntimeInfoIfOwned,
  resolveDefaultCliEntry,
  runtimeInfoPath,
  startDaemonBackground,
  stopDaemon,
  uninstallDaemonAutostart,
  writeRuntimeInfoAtomic,
} from "../core/daemon.js";
import { startHttpServer } from "../http/server.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("runtime.json atomic write/read/owner-gated removal and stale lock reclamation", () => {
  const dir = tempDir("conflux-daemon-unit-");
  try {
    const info = {
      pid: 4242,
      version: "26.1227.2",
      host: "127.0.0.1",
      port: 19527,
      base_url: "http://127.0.0.1:19527",
      mcp_http_url: "http://127.0.0.1:19527/mcp",
      data_dir: dir,
      started_at: "2026-12-29T00:00:00.000Z",
    };
    writeRuntimeInfoAtomic(dir, info);
    assert.deepEqual(readRuntimeInfo(dir), info);

    // Another PID must not delete an active owner's runtime.json.
    assert.equal(removeRuntimeInfoIfOwned(dir, 9999), false);
    assert.equal(existsSync(runtimeInfoPath(dir)), true);
    assert.equal(removeRuntimeInfoIfOwned(dir, 4242), true);
    assert.equal(existsSync(runtimeInfoPath(dir)), false);

    // Single-instance lock: live owner blocks contenders; dead owner is reclaimed.
    const aliveSet = new Set<number>([1001]);
    const isAlive = (pid: number) => aliveSet.has(pid);

    const first = acquireDaemonLock(dir, 1001, { isAlive });
    assert.equal(first.acquired, true);
    assert.equal(first.reclaimedStale, false);

    const blocked = acquireDaemonLock(dir, 1002, { isAlive });
    assert.equal(blocked.acquired, false);
    assert.equal(blocked.ownerPid, 1001);

    // Simulate crash of PID 1001 -> PID 1002 reclaims stale lock cleanly.
    aliveSet.delete(1001);
    aliveSet.add(1002);
    const reclaimed = acquireDaemonLock(dir, 1002, { isAlive });
    assert.equal(reclaimed.acquired, true);
    assert.equal(reclaimed.reclaimedStale, true);

    assert.equal(releaseDaemonLock(dir, 1001), false);
    assert.equal(releaseDaemonLock(dir, 1002), true);
    assert.equal(existsSync(daemonLockPath(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspectRunningDaemon cleans stale runtime.json and daemon.lock when owner PID is dead", async () => {
  const dir = tempDir("conflux-daemon-stale-");
  try {
    writeRuntimeInfoAtomic(dir, {
      pid: 777777,
      version: "26.1227.2",
      host: "127.0.0.1",
      port: 29527,
      base_url: "http://127.0.0.1:29527",
      mcp_http_url: "http://127.0.0.1:29527/mcp",
      data_dir: dir,
      started_at: "2026-12-29T00:00:00.000Z",
    });
    writeFileSync(daemonLockPath(dir), JSON.stringify({ pid: 777777 }), "utf8");

    const inspected = await inspectRunningDaemon(dir, { isAlive: () => false });
    assert.equal(inspected.running, false);
    assert.equal(inspected.stale_cleaned, true);
    assert.equal(inspected.runtime, null);
    assert.equal(existsSync(runtimeInfoPath(dir)), false);
    assert.equal(existsSync(daemonLockPath(dir)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startHttpServer with publishRuntime publishes runtime.json, exposes /system/daemon/status, and cleans up on close", async () => {
  const dir = tempDir("conflux-daemon-http-");
  const app = await startHttpServer({
    overrideDataDir: dir,
    port: 0,
    publishRuntime: true,
    enableDocs: false,
    discoveryOptions: { enabled: false },
    federationOptions: { enabled: false },
    extensionHostOptions: { autoSync: false },
  });
  try {
    const rt = readRuntimeInfo(dir);
    assert.ok(rt, "runtime.json published on listen");
    assert.equal(rt.pid, process.pid);
    assert.ok(rt.port > 0);
    assert.equal(rt.base_url, `http://127.0.0.1:${rt.port}`);

    // /healthz returns pid & port alongside legacy identity fields.
    const health = (await app.inject({ method: "GET", url: "/healthz" })).json();
    assert.equal(health.ok, true);
    assert.equal(health.service, "conflux");
    assert.equal(health.pid, process.pid);
    assert.equal(health.port, rt.port);

    // /system/daemon/status exposes structured status + runtime path.
    const statusRes = await app.inject({ method: "GET", url: "/system/daemon/status" });
    assert.equal(statusRes.statusCode, 200);
    const status = statusRes.json();
    assert.equal(status.running, true);
    assert.equal(status.runtime.port, rt.port);
    assert.equal(status.runtime_path, runtimeInfoPath(dir));

    // Loopback guard rejects wrong-PID shutdown request cleanly.
    const badShutdown = await app.inject({
      method: "POST",
      url: "/system/daemon/shutdown",
      payload: { pid: process.pid + 1 },
    });
    assert.equal(badShutdown.statusCode, 409);
  } finally {
    await app.close();
    assert.equal(existsSync(runtimeInfoPath(dir)), false, "runtime.json removed on close");
    assert.equal(existsSync(daemonLockPath(dir)), false, "daemon.lock removed on close");
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("startDaemonBackground -> idempotent second start -> status -> graceful stopDaemon lifecycle", async () => {
  const dir = tempDir("conflux-daemon-proc-");
  try {
    const started = await startDaemonBackground({
      dataDir: dir,
      host: "127.0.0.1",
      port: 0,
      waitTimeoutMs: 25_000,
    });
    assert.equal(started.ok, true);
    assert.equal(started.already_running, false);
    assert.ok(started.runtime.pid > 0);
    assert.ok(started.runtime.port > 0);

    // Second start is idempotent and returns the same running daemon.
    const again = await startDaemonBackground({
      dataDir: dir,
      host: "127.0.0.1",
      port: 0,
    });
    assert.equal(again.already_running, true);
    assert.equal(again.runtime.pid, started.runtime.pid);
    assert.equal(again.runtime.port, started.runtime.port);

    const status = await getDaemonStatus(dir);
    assert.equal(status.running, true);
    assert.equal(status.runtime?.pid, started.runtime.pid);

    const stopped = await stopDaemon(dir, { timeoutMs: 8000 });
    assert.equal(stopped.stopped, true);
    assert.equal(stopped.pid, started.runtime.pid);

    const after = await getDaemonStatus(dir);
    assert.equal(after.running, false);
    assert.equal(after.runtime, null);
    assert.equal(existsSync(runtimeInfoPath(dir)), false);
  } finally {
    await stopDaemon(dir).catch(() => {});
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
});

test("cross-platform OS autostart templates and install/uninstall roundtrip", () => {
  const fakeHome = tempDir("conflux-autostart-home-");
  const fakeData = join(fakeHome, ".muiltchat");
  try {
    const spec = {
      nodeBin: "/usr/local/bin/node",
      entryPath: "/opt/conflux/dist/index.js",
      dataDir: fakeData,
      host: "127.0.0.1",
      port: 9527,
    };
    const plist = buildMacLaunchAgentPlist(spec);
    assert.match(plist, /<string>dev\.conflux\.daemon<\/string>/);
    assert.match(plist, /<key>KeepAlive<\/key>/);

    const unit = buildLinuxSystemdUnit(spec);
    assert.match(unit, /\[Service\]/);
    assert.match(unit, /Restart=on-failure/);

    const vbs = buildWindowsStartupVbs(spec);
    assert.match(vbs, /WScript\.Shell/);
    assert.match(vbs, /WshShell\.CurrentDirectory/);
    assert.match(vbs, /, 0, False/);

    // Bundled single-file desktop server resolves directly to itself rather than `../index.js`.
    const bundled = resolveDefaultCliEntry(
      "/app/resources/server/dist/index.js",
      "/app/resources/server/dist",
    );
    assert.equal(bundled.prefixArgs.length, 0);
    assert.match(bundled.entryPath.replace(/\\/g, "/"), /\/resources\/server\/dist\/index\.js$/);

    for (const platform of ["darwin", "linux", "win32"] as const) {
      const env = { XDG_CONFIG_HOME: join(fakeHome, ".config"), APPDATA: join(fakeHome, "AppData") };
      assert.equal(getDaemonAutostartStatus({ platform, homeDir: fakeHome, env }).enabled, false);
      const installed = installDaemonAutostart({
        dataDir: fakeData,
        platform,
        homeDir: fakeHome,
        env,
        nodeBin: spec.nodeBin,
        entryPath: spec.entryPath,
      });
      assert.equal(installed.enabled, true);
      assert.ok(installed.target_path && existsSync(installed.target_path));
      if (platform === "win32") {
        const raw = readFileSync(installed.target_path);
        assert.equal(raw[0], 0xff, "Windows .vbs starts with UTF-16LE BOM");
        assert.equal(raw[1], 0xfe, "Windows .vbs starts with UTF-16LE BOM");
        assert.match(raw.subarray(2).toString("utf16le"), /WScript\.Shell/);
      } else {
        assert.ok(readFileSync(installed.target_path, "utf8").length > 20);
      }

      const removed = uninstallDaemonAutostart({ platform, homeDir: fakeHome, env });
      assert.equal(removed.enabled, false);
      assert.equal(existsSync(installed.target_path), false);
    }
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
