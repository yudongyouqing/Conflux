import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedCorsOrigin } from "../http/server.js";
import {
  candidateBinaryPaths,
  createTailscaleDetector,
  parseStatusJson,
  type TailscaleExec,
} from "../core/tailscale/detector.js";
import {
  createTailscaleServeCapabilityProbe,
  disableTailscaleServe,
  enableTailscaleServe,
  getTailscaleServeStatus,
  isTailscaleServeAdminError,
  parseTailscaleServeStatus,
  resolveTailscaleBinary,
} from "../core/tailscale/serve.js";

const RUNNING_STATUS = JSON.stringify({
  BackendState: "Running",
  Self: {
    ID: "1",
    HostName: "macbook",
    DNSName: "macbook.tail1234.ts.net.",
    TailscaleIPs: ["100.101.102.103", "fd7a::1"],
  },
  Peer: {
    "2": {
      ID: "2",
      HostName: "win-desktop",
      DNSName: "win-desktop.tail1234.ts.net.",
      TailscaleIPs: ["100.101.102.104"],
      Online: true,
      OS: "windows",
    },
    "3": {
      ID: "3",
      HostName: "offline-box",
      DNSName: "offline-box.tail1234.ts.net.",
      TailscaleIPs: ["100.101.102.105"],
      Online: false,
      OS: "linux",
    },
  },
});

test("multi-level MagicDNS CORS: <machine>.<tailnet>.ts.net passes, public domains rejected", () => {
  assert.equal(isAllowedCorsOrigin("https://macbook.tail1234.ts.net"), true);
  assert.equal(isAllowedCorsOrigin("https://a.b.tail1234.ts.net"), true);
  assert.equal(isAllowedCorsOrigin("http://macbook.tail1234.ts.net:9527"), true);
  assert.equal(isAllowedCorsOrigin("https://evil.com"), false);
  assert.equal(isAllowedCorsOrigin("https://ts.net.evil.com"), false);
  assert.equal(isAllowedCorsOrigin("https://fake-ts.net"), false);
  assert.equal(isAllowedCorsOrigin(undefined), true);
});

test("candidateBinaryPaths covers macOS App Store path first and Windows Program Files", () => {
  const mac = candidateBinaryPaths("darwin");
  assert.equal(mac[0], "/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  assert.ok(mac.includes("/opt/homebrew/bin/tailscale"));
  const win = candidateBinaryPaths("win32");
  assert.ok(win[0].endsWith("tailscale.exe"));
  assert.ok(win[0].includes("Program Files"));
  const linux = candidateBinaryPaths("linux");
  assert.ok(linux.includes("/usr/bin/tailscale"));
});

test("parseStatusJson normalizes Running state, IPv4 self address, MagicDNS and online peers", () => {
  const snap = parseStatusJson(RUNNING_STATUS);
  assert.equal(snap.installed, true);
  assert.equal(snap.running, true);
  assert.equal(snap.backend_state, "Running");
  assert.equal(snap.self_ip, "100.101.102.103");
  assert.equal(snap.magic_dns, "macbook.tail1234.ts.net");
  assert.equal(snap.peers.length, 2);
  const online = snap.peers.find((p) => p.hostname === "win-desktop")!;
  assert.equal(online.tailscale_ip, "100.101.102.104");
  assert.equal(online.online, true);
  assert.equal(online.os, "windows");
  assert.equal(online.dns_name, "win-desktop.tail1234.ts.net");
});

test("detector reports NeedsLogin as installed-but-not-running and falls back cleanly when absent", async () => {
  const calls: string[] = [];
  const needsLoginExec: TailscaleExec = async (bin) => {
    calls.push(bin);
    return {
      stdout: JSON.stringify({
        BackendState: "NeedsLogin",
        Self: { TailscaleIPs: [], DNSName: "" },
        Peer: {},
      }),
    };
  };
  const detector = createTailscaleDetector({
    candidateBinaries: ["/opt/homebrew/bin/tailscale"],
    exec: needsLoginExec,
    localApiStatus: null,
  });
  const snap = await detector.status();
  assert.equal(snap.installed, true);
  assert.equal(snap.running, false);
  assert.equal(snap.backend_state, "NeedsLogin");
  assert.equal(snap.peers.length, 0);

  // Cached for the TTL: a second read must not re-exec.
  await detector.status();
  assert.deepEqual(calls, ["/opt/homebrew/bin/tailscale"]);

  const brokenDetector = createTailscaleDetector({
    candidateBinaries: ["/nonexistent/tailscale"],
    exec: async () => {
      throw new Error("ENOENT");
    },
    localApiStatus: null,
  });
  const absent = await brokenDetector.status();
  assert.equal(absent.installed, false);
  assert.equal(absent.running, false);
  assert.equal(absent.backend_state, null);
  assert.deepEqual(absent.peers, []);
});

test("serve commands run the resolved binary (injected candidate path), never a hardcoded name", async () => {
  const invoked: Array<{ bin: string; args: string[] }> = [];
  const recordingExec: TailscaleExec = async (bin, args, opts) => {
    invoked.push({ bin, args });
    assert.ok(opts.timeout > 0, "serve commands keep an explicit timeout");
    if (args[0] === "serve" && args[1] === "status" && args[2] === "--json") {
      return { stdout: JSON.stringify({ "443": { TCP: { target: "http://127.0.0.1:9527" } } }) };
    }
    return { stdout: "" };
  };

  // Explicit candidates are trusted as-is (test/managed environments).
  assert.equal(resolveTailscaleBinary(["/opt/custom/ts", "tailscale"]), "/opt/custom/ts");
  // Default resolution prefers an installed concrete path over the bare name.
  const resolved = resolveTailscaleBinary();
  assert.ok(
    resolved === "tailscale" ||
      resolved === "tailscale.exe" ||
      resolved.toLowerCase().includes("tailscale"),
    `unexpected default binary: ${resolved}`,
  );

  const status = await getTailscaleServeStatus(9527, {
    exec: recordingExec,
    candidates: ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"],
  });
  assert.equal(invoked[0].bin, "/Applications/Tailscale.app/Contents/MacOS/Tailscale");
  assert.equal(status.enabled, true);
  assert.equal(status.https_url, null);

  const enabled = await enableTailscaleServe(9527, {
    exec: recordingExec,
    candidates: ["/opt/custom/ts"],
  });
  assert.equal(enabled.ok, true);
  assert.deepEqual(
    invoked[invoked.length - 1],
    { bin: "/opt/custom/ts", args: ["serve", "--bg", "9527"] },
    "enable must invoke the resolved binary, not the hardcoded name",
  );
});

test("macOS detector avoids spawning Tailscale.app when no Tailscale interface is active", async () => {
  const calls: string[] = [];
  const detector = createTailscaleDetector({
    platform: "darwin",
    candidateBinaries: ["/Applications/Tailscale.app/Contents/MacOS/Tailscale"],
    localApiStatus: null,
    hasActiveInterface: () => false,
    exec: async (bin) => {
      calls.push(bin);
      return { stdout: "{}" };
    },
  });
  const snap = await detector.status();
  assert.equal(snap.installed, true);
  assert.equal(snap.running, false);
  assert.equal(snap.backend_state, "Stopped");
  assert.deepEqual(calls, [], "must not spawn Tailscale.app bundle executable when tunnel interface is down");
});

test("parseTailscaleServeStatus matches exact backend ports structurally, never digit substrings", () => {
  // Modern `serve status --json` shape: Web handler maps keyed by host:port.
  const webShape = JSON.stringify({
    "machine.tail1234.ts.net": {
      Web: {
        "machine.tail1234.ts.net:443": {
          Handlers: {
            "/": { Proxy: "http://127.0.0.1:19527" },
          },
        },
      },
    },
  });
  assert.deepEqual(parseTailscaleServeStatus(webShape, 9527), { enabled: false, https_url: null });
  assert.deepEqual(parseTailscaleServeStatus(webShape, 19527), {
    enabled: true,
    https_url: "https://machine.tail1234.ts.net",
  });

  // TCP forward shape (serve --bg <port>) under a DNS host key.
  const tcpShape = JSON.stringify({
    "machine.tail1234.ts.net": { TCP: { "443": { TCPForward: "127.0.0.1:9527" } } },
  });
  assert.deepEqual(parseTailscaleServeStatus(tcpShape, 9527), {
    enabled: true,
    https_url: "https://machine.tail1234.ts.net",
  });
  assert.deepEqual(parseTailscaleServeStatus(tcpShape, 19527), { enabled: false, https_url: null });

  // Legacy simplified shape (serve port keyed at the top level, no host): the
  // port matches but no public URL can be attributed.
  const legacyShape = JSON.stringify({ "443": { TCP: { target: "http://127.0.0.1:9527" } } });
  assert.deepEqual(parseTailscaleServeStatus(legacyShape, 9527), { enabled: true, https_url: null });
  assert.deepEqual(parseTailscaleServeStatus(legacyShape, 19527), { enabled: false, https_url: null });

  // Multiple hosts on non-443 serve ports: each port maps to ITS site URL.
  const multiHost = JSON.stringify({
    "alpha.tail1234.ts.net": {
      Web: {
        "alpha.tail1234.ts.net:8443": {
          Handlers: { "/": { Proxy: "http://127.0.0.1:9527" } },
        },
      },
    },
    "beta.tail1234.ts.net": {
      Web: {
        "beta.tail1234.ts.net:443": {
          Handlers: { "/": { Proxy: "http://localhost:19527" } },
        },
      },
    },
  });
  assert.deepEqual(parseTailscaleServeStatus(multiHost, 9527), {
    enabled: true,
    https_url: "https://alpha.tail1234.ts.net",
  });
  assert.deepEqual(parseTailscaleServeStatus(multiHost, 19527), {
    enabled: true,
    https_url: "https://beta.tail1234.ts.net",
  });

  // IPv6 loopback backends (bracketed) and unbracketed non-forward literals.
  const ipv6Shape = JSON.stringify({
    "machine.tail1234.ts.net": {
      Web: {
        "machine.tail1234.ts.net:443": {
          Handlers: { "/": { Proxy: "http://[::1]:9527" } },
        },
      },
    },
  });
  assert.deepEqual(parseTailscaleServeStatus(ipv6Shape, 9527), {
    enabled: true,
    https_url: "https://machine.tail1234.ts.net",
  });
  assert.deepEqual(parseTailscaleServeStatus(ipv6Shape, 1), { enabled: false, https_url: null });
  assert.deepEqual(
    parseTailscaleServeStatus(
      JSON.stringify({ "machine.tail1234.ts.net": { TCP: { "443": { TCPForward: "fd7a::1" } } } }),
      1,
    ),
    { enabled: false, https_url: null },
    "unbracketed IPv6 literal is not a host:port forward for port 1",
  );

  // Empty / unrelated payloads report not-served instead of guessing.
  assert.deepEqual(parseTailscaleServeStatus("{}", 9527), { enabled: false, https_url: null });
  assert.deepEqual(parseTailscaleServeStatus("", 9527), { enabled: false, https_url: null });
});

test("parseTailscaleServeStatus text fallback stays boundary-safe for legacy non-JSON output", () => {
  const legacyText = "https://machine.tail1234.ts.net/ => http://127.0.0.1:9527\n";
  assert.deepEqual(parseTailscaleServeStatus(legacyText, 9527), {
    enabled: true,
    https_url: "https://machine.tail1234.ts.net",
  });
  // ":19527" must not light up port 9527 the way a substring check would.
  assert.deepEqual(parseTailscaleServeStatus(legacyText.replace("9527", "19527"), 9527), {
    enabled: false,
    https_url: null,
  });
  // A trailing slash after the port is still the same port.
  assert.deepEqual(parseTailscaleServeStatus("https://machine.tail1234.ts.net/ => http://127.0.0.1:9527/\n", 9527), {
    enabled: true,
    https_url: "https://machine.tail1234.ts.net",
  });
  // Multi-host legacy output attributes each port to ITS site's URL.
  const multiHostText = [
    "https://alpha.tail1234.ts.net/ => http://127.0.0.1:19527",
    "https://beta.tail1234.ts.net/ => http://127.0.0.1:9527",
    "",
  ].join("\n");
  assert.deepEqual(parseTailscaleServeStatus(multiHostText, 9527), {
    enabled: true,
    https_url: "https://beta.tail1234.ts.net",
  });
  assert.deepEqual(parseTailscaleServeStatus(multiHostText, 19527), {
    enabled: true,
    https_url: "https://alpha.tail1234.ts.net",
  });
  assert.deepEqual(parseTailscaleServeStatus("tailscale serve is off\n", 9527), {
    enabled: false,
    https_url: null,
  });
});

const WIN_ADMIN_401_STDERR =
  "sending serve config: 401 Unauthorized: must be a Windows local admin to serve a path or Unix socket\r\n";

test("isTailscaleServeAdminError matches the Windows admin 401 wherever the CLI prints it", () => {
  // promisify(execFile) folds stderr into err.message; the raw stderr and
  // stdout properties must be inspected too so detection does not depend on
  // which surface carried the text.
  assert.equal(isTailscaleServeAdminError(new Error(`Command failed: tailscale.exe serve --bg 9527\r\n${WIN_ADMIN_401_STDERR}`)), true);
  assert.equal(
    isTailscaleServeAdminError(
      Object.assign(new Error("Command failed: tailscale.exe serve --bg 9527"), {
        stderr: WIN_ADMIN_401_STDERR,
      }),
    ),
    true,
  );
  assert.equal(
    isTailscaleServeAdminError(
      Object.assign(new Error("exit status 1"), { stdout: "sending serve config: 401 Unauthorized: must be a Windows local admin to serve a path or Unix socket" }),
    ),
    true,
  );
  // 401 wording drift on serve config still counts as the same auth wall.
  assert.equal(isTailscaleServeAdminError(new Error("sending serve config: 401 Unauthorized")), true);
  // Unrelated failures (missing binary, timeouts, other errors) must not
  // trigger admin guidance.
  assert.equal(isTailscaleServeAdminError(Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" })), false);
  assert.equal(isTailscaleServeAdminError(new Error("Command failed: tailscale.exe serve --bg 9527")), false);
  assert.equal(isTailscaleServeAdminError(new Error("failed to connect to tailscaled")), false);
  assert.equal(isTailscaleServeAdminError("not an error object"), false);
});

test("enableTailscaleServe converts the Windows admin 401 into structured guidance", async () => {
  const stderrOnly = await enableTailscaleServe(9527, {
    candidates: ["C:\\Program Files\\Tailscale\\tailscale.exe"],
    exec: async () => {
      throw Object.assign(new Error("Command failed: tailscale.exe serve --bg 9527"), {
        stderr: WIN_ADMIN_401_STDERR,
      });
    },
  });
  assert.equal(stderrOnly.ok, false);
  assert.equal(stderrOnly.enabled, false);
  assert.equal(stderrOnly.requires_admin, true);
  assert.equal(stderrOnly.suggested_command, "tailscale serve --bg 9527");
  assert.match(stderrOnly.message, /管理员/);
  assert.match(stderrOnly.message, /持久/);
  assert.match(stderrOnly.raw_error ?? "", /401 Unauthorized/);

  // Same failure arriving only inside err.message (how promisify surfaces it).
  const messageOnly = await enableTailscaleServe(9527, {
    candidates: ["C:\\Program Files\\Tailscale\\tailscale.exe"],
    exec: async () => {
      throw new Error(`Command failed: C:\\Program Files\\Tailscale\\tailscale.exe serve --bg 9527\r\n${WIN_ADMIN_401_STDERR}`);
    },
  });
  assert.equal(messageOnly.requires_admin, true);
  assert.equal(messageOnly.suggested_command, "tailscale serve --bg 9527");

  // Unrelated CLI failures keep the plain error message, no admin guidance.
  const enoent = await enableTailscaleServe(9527, {
    candidates: ["C:\\Program Files\\Tailscale\\tailscale.exe"],
    exec: async () => {
      throw Object.assign(new Error("spawn tailscale ENOENT"), { code: "ENOENT" });
    },
  });
  assert.equal(enoent.ok, false);
  assert.equal(enoent.requires_admin, undefined);
  assert.equal(enoent.suggested_command, undefined);
  assert.match(enoent.message, /^开启失败：/);
});

test("disableTailscaleServe keeps the truthful enabled state and suggests the admin off command", async () => {
  const adminErr = Object.assign(
    new Error("Command failed: tailscale.exe serve --https=443 off"),
    { stderr: WIN_ADMIN_401_STDERR },
  );
  const servedStatus = JSON.stringify({
    "win-desktop.tail1234.ts.net": { TCP: { "443": { TCPForward: "127.0.0.1:9527" } } },
  });

  const stillServed = await disableTailscaleServe(9527, {
    candidates: ["C:\\Program Files\\Tailscale\\tailscale.exe"],
    exec: async (_bin, args) => {
      if (args[0] === "serve" && args[1] === "status") return { stdout: servedStatus };
      throw adminErr;
    },
  });
  assert.equal(stillServed.ok, false);
  assert.equal(stillServed.enabled, true, "a failed disable must not claim enabled: false");
  assert.equal(stillServed.https_url, "https://win-desktop.tail1234.ts.net");
  assert.equal(stillServed.requires_admin, true);
  assert.equal(stillServed.suggested_command, "tailscale serve --https=443 off");
  assert.match(stillServed.message, /未能关闭/);
  assert.match(stillServed.raw_error ?? "", /401 Unauthorized/);

  // When even the status re-read fails, default to "unchanged" (still on)
  // instead of guessing "off".
  const probeBlind = await disableTailscaleServe(9527, {
    candidates: ["C:\\Program Files\\Tailscale\\tailscale.exe"],
    exec: async () => {
      throw adminErr;
    },
  });
  assert.equal(probeBlind.ok, false);
  assert.equal(probeBlind.enabled, true);
  assert.equal(probeBlind.https_url, null);
  assert.equal(probeBlind.requires_admin, true);
});

test("serve capability probe: cached per TTL, Windows-only, honest about unknown", async () => {
  let spawns = 0;
  const denied = createTailscaleServeCapabilityProbe({
    platform: "win32",
    exec: async (bin, args, opts) => {
      spawns += 1;
      assert.equal(bin, "net");
      assert.deepEqual(args, ["session"]);
      assert.ok(opts.timeout > 0, "elevation probe keeps an explicit timeout");
      throw Object.assign(new Error("Access is denied."), { code: 2 });
    },
  });
  assert.deepEqual(await denied.capability(), {
    platform: "win32",
    is_windows: true,
    elevated: false,
    can_manage_serve: false,
  });
  await denied.capability();
  assert.equal(spawns, 1, "elevation result is cached for the TTL");
  await denied.capability(true);
  assert.equal(spawns, 2, "refresh forces a fresh probe");

  let adminSpawns = 0;
  const elevated = createTailscaleServeCapabilityProbe({
    platform: "win32",
    exec: async () => {
      adminSpawns += 1;
      return { stdout: "" };
    },
  });
  const asAdmin = await elevated.capability();
  assert.equal(asAdmin.elevated, true);
  assert.equal(asAdmin.can_manage_serve, true, "an elevated process must never see a false admin hint");
  assert.equal(adminSpawns, 1);

  let darwinSpawns = 0;
  const darwin = createTailscaleServeCapabilityProbe({
    platform: "darwin",
    exec: async () => {
      darwinSpawns += 1;
      return { stdout: "" };
    },
  });
  const mac = await darwin.capability();
  assert.deepEqual(mac, { platform: "darwin", is_windows: false, elevated: null, can_manage_serve: null });
  assert.equal(darwinSpawns, 0, "non-Windows platforms never spawn the elevation probe");

  const broken = createTailscaleServeCapabilityProbe({
    platform: "win32",
    exec: async () => {
      throw Object.assign(new Error("spawn net ENOENT"), { code: "ENOENT" });
    },
  });
  assert.equal((await broken.capability()).can_manage_serve, null, "spawn failure stays unknown");

  const hung = createTailscaleServeCapabilityProbe({
    platform: "win32",
    exec: async () => {
      throw Object.assign(new Error("net session timed out"), { killed: true, code: null });
    },
  });
  assert.equal((await hung.capability()).can_manage_serve, null, "timeout stays unknown");
});
