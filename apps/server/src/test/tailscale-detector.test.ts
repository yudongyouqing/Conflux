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
  enableTailscaleServe,
  getTailscaleServeStatus,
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
