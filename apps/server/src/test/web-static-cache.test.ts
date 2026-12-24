import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startHttpServer } from "../http/server.js";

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

test("serves unhashed web entrypoints with no-store while keeping hashed assets cacheable", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-static-cache-data-"));
  const webDist = mkdtempSync(join(tmpdir(), "conflux-static-cache-web-"));
  mkdirSync(join(webDist, "assets"), { recursive: true });
  writeFileSync(join(webDist, "index.html"), "<!doctype html><html><body>v1</body></html>", "utf8");
  writeFileSync(join(webDist, "theme-preload.js"), "window.__theme = 'dark';", "utf8");
  writeFileSync(join(webDist, "assets", "index-abc123.js"), "console.log('ok');", "utf8");

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    webDist,
    discoveryOptions: { enabled: false },
  });

  try {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("cache-control"), "no-store, must-revalidate");

    const preloadRes = await fetch(`${baseUrl}/theme-preload.js`);
    assert.equal(preloadRes.status, 200);
    assert.equal(preloadRes.headers.get("cache-control"), "no-store, must-revalidate");

    const assetRes = await fetch(`${baseUrl}/assets/index-abc123.js`);
    assert.equal(assetRes.status, 200);
    assert.notEqual(assetRes.headers.get("cache-control"), "no-store, must-revalidate");
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(webDist, { recursive: true, force: true });
  }
});

test("skips Swagger /docs registration when enableDocs is false (desktop mode)", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-no-docs-data-"));
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    enableDocs: false,
    discoveryOptions: { enabled: false },
  });

  try {
    const health = await fetch(`${baseUrl}/healthz`);
    assert.equal(health.status, 200);
    const docs = await fetch(`${baseUrl}/docs`);
    assert.equal(docs.status, 404);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
