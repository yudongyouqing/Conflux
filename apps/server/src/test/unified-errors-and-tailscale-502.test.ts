import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatAppErrorCopyText, isAppErrorPayload } from "@conflux/shared";
import {
  AppError,
  buildFederationProbeError,
  buildTailscaleServeError,
  toAppErrorPayload,
} from "../core/errors/index.js";
import {
  classifyPeerHttpStatus,
  rankPeerProbeErrorKind,
} from "../core/federation/peer-prober.js";
import {
  inspectTailscaleServeStatus,
  parseTailscaleServeStatus,
} from "../core/tailscale/serve.js";
import { startHttpServer } from "../http/server.js";

test("classifyPeerHttpStatus separates bad_gateway (502/503/504) from auth and generic http", () => {
  assert.equal(classifyPeerHttpStatus(401), "auth");
  assert.equal(classifyPeerHttpStatus(403), "auth");
  assert.equal(classifyPeerHttpStatus(502), "bad_gateway");
  assert.equal(classifyPeerHttpStatus(503), "bad_gateway");
  assert.equal(classifyPeerHttpStatus(504), "bad_gateway");
  assert.equal(classifyPeerHttpStatus(500), "http");
  assert.equal(classifyPeerHttpStatus(404), "http");

  assert.ok(rankPeerProbeErrorKind("auth") < rankPeerProbeErrorKind("bad_gateway"));
  assert.ok(rankPeerProbeErrorKind("bad_gateway") < rankPeerProbeErrorKind("http"));
  assert.ok(rankPeerProbeErrorKind("http") < rankPeerProbeErrorKind("timeout"));
  assert.ok(rankPeerProbeErrorKind("timeout") < rankPeerProbeErrorKind("refused"));
});

test("buildFederationProbeError diagnoses 502 Serve upstream unreachable with command and attempts", () => {
  const attempts = [
    {
      url: "http://100.81.113.83:9527",
      status: null,
      kind: "refused",
      rtt_ms: 14,
      error: "连接失败：ECONNREFUSED",
    },
    {
      url: "https://mac-mini.tail0c7d2b.ts.net",
      status: 502,
      kind: "bad_gateway",
      rtt_ms: 82,
      error: "Tailscale 代理返回 HTTP 502（对方本地 Conflux 未运行或代理端口不匹配）",
    },
  ];
  const payload = buildFederationProbeError({
    hostname: "杨欣怡的Mac mini",
    port: 9527,
    best: {
      baseUrl: "https://mac-mini.tail0c7d2b.ts.net",
      status: 502,
      kind: "bad_gateway",
      message: attempts[1].error,
      rttMs: 82,
    },
    attempts,
  });

  assert.equal(isAppErrorPayload(payload), true);
  assert.equal(payload.code, "FEDERATION_UPSTREAM_BAD_GATEWAY");
  assert.equal(payload.severity, "modal");
  assert.equal(payload.retryable, true);
  assert.equal(payload.command, "tailscale serve status");
  assert.match(payload.title, /杨欣怡的Mac mini.*HTTP 502/);
  assert.match(payload.message, /Tailscale Serve/);
  assert.equal(payload.attempts?.length, 2);

  const copyText = formatAppErrorCopyText(payload);
  assert.match(copyText, /FEDERATION_UPSTREAM_BAD_GATEWAY/);
  assert.match(copyText, /https:\/\/mac-mini\.tail0c7d2b\.ts\.net/);
  assert.match(copyText, /tailscale serve status/);
});

test("inspectTailscaleServeStatus detects HTTPS :443 port mismatch without false positives on non-443 ports", () => {
  const mismatchJson = JSON.stringify({
    TCP: { "443": { HTTPS: true } },
    Web: {
      "mac-mini.tail0c7d2b.ts.net:443": {
        Handlers: {
          "/": { Proxy: "http://127.0.0.1:9527" },
        },
      },
    },
  });
  const mismatched = inspectTailscaleServeStatus(mismatchJson, 19527);
  assert.equal(mismatched.enabled, false);
  assert.equal(mismatched.https_url, null);
  assert.deepEqual(mismatched.mismatch, {
    expected_port: 19527,
    configured_target: "http://127.0.0.1:9527",
    configured_port: 9527,
    https_url: "https://mac-mini.tail0c7d2b.ts.net",
    suggested_command: "tailscale serve --bg 19527",
  });

  // Same config against matching port 9527 is healthy with no mismatch.
  const matched = inspectTailscaleServeStatus(mismatchJson, 9527);
  assert.equal(matched.enabled, true);
  assert.equal(matched.https_url, "https://mac-mini.tail0c7d2b.ts.net");
  assert.equal(matched.mismatch, null);

  // Non-443 serve port (e.g. :7443) and HTTP static files must NOT trigger a 443 mismatch.
  const otherPortJson = JSON.stringify({
    Web: {
      "yuqi.tail0c7d2b.ts.net:7443": {
        Handlers: { "/": { Proxy: "http://127.0.0.1:17581" } },
      },
      "yuqi.tail0c7d2b.ts.net:80": {
        Handlers: { "/demo.html": { Path: "C:\\demo.html" } },
      },
    },
  });
  const otherPort = inspectTailscaleServeStatus(otherPortJson, 9527);
  assert.equal(otherPort.enabled, false);
  assert.equal(otherPort.mismatch, null);
  assert.deepEqual(parseTailscaleServeStatus(otherPortJson, 9527), {
    enabled: false,
    https_url: null,
  });

  // Text fallback also detects 443 mismatch.
  const legacyText = [
    "https://mac-mini.tail0c7d2b.ts.net (tailnet only)",
    "|-- / proxy http://127.0.0.1:9527",
  ].join("\n");
  const textMismatch = inspectTailscaleServeStatus(legacyText, 19527);
  assert.equal(textMismatch.enabled, false);
  assert.equal(textMismatch.mismatch?.configured_port, 9527);
  assert.equal(textMismatch.mismatch?.suggested_command, "tailscale serve --bg 19527");
});

test("AppError and toAppErrorPayload produce unified structured payloads", () => {
  const custom = new AppError(
    buildTailscaleServeError({
      action: "enable",
      port: 9527,
      requiresAdmin: true,
      message: "需要管理员权限",
      rawError: "401 Unauthorized: must be a Windows local admin",
    }),
    403,
  );
  const mappedCustom = toAppErrorPayload(custom);
  assert.equal(mappedCustom.status, 403);
  assert.equal(mappedCustom.code, "TAILSCALE_SERVE_ADMIN_REQUIRED");
  assert.equal(mappedCustom.payload.command, "tailscale serve --bg 9527");

  const mappedGeneric = toAppErrorPayload({ statusCode: 404, message: "missing item" });
  assert.equal(mappedGeneric.status, 404);
  assert.equal(mappedGeneric.code, "NOT_FOUND");
  assert.equal(isAppErrorPayload(mappedGeneric.payload), true);
});

test("POST /federation/nodes/test returns bad_gateway app_error and per-candidate attempts on 502", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-err-layer-"));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("http://100.81.113.83:9527")) {
      const err = new Error("fetch failed") as Error & { cause?: Error };
      err.cause = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
      throw err;
    }
    if (url.startsWith("https://mac-mini.tail0c7d2b.ts.net")) {
      return new Response("", { status: 502 });
    }
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;

  const app = await startHttpServer({
    overrideDataDir: dataDir,
    port: 0,
    enableDocs: false,
    discoveryOptions: { enabled: false },
    federationOptions: { enabled: false },
    extensionHostOptions: { autoSync: false },
  });
  try {
    const res = await app.inject({
      method: "POST",
      url: "/federation/nodes/test",
      payload: {
        tailscale_ip: "100.81.113.83",
        dns_name: "mac-mini.tail0c7d2b.ts.net",
        hostname: "杨欣怡的Mac mini",
        port: 9527,
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, false);
    assert.equal(body.status, 502);
    assert.equal(body.error_kind, "bad_gateway");
    assert.equal(Array.isArray(body.attempts), true);
    assert.equal(body.attempts.length, 2);
    assert.equal(body.app_error?.code, "FEDERATION_UPSTREAM_BAD_GATEWAY");
    assert.equal(body.app_error?.command, "tailscale serve status");
    assert.match(body.app_error?.title ?? "", /杨欣怡的Mac mini/);

    // Non-existent route also attaches unified app_error alongside legacy fields.
    const notFound = await app.inject({ method: "GET", url: "/api/does-not-exist-check" });
    assert.equal(notFound.statusCode, 404);
    const nfBody = notFound.json();
    assert.equal(nfBody.code, "NOT_FOUND");
    assert.equal(typeof nfBody.message, "string");
    assert.equal(isAppErrorPayload(nfBody.app_error), true);
  } finally {
    globalThis.fetch = originalFetch;
    await app.close();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
