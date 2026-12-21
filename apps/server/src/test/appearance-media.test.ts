import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackdropMediaEntry } from "@conflux/shared";
import {
  detectBackdropMediaType,
  parseByteRange,
} from "../core/appearance-media.js";
import { startHttpServer } from "../http/server.js";

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function makeFakePng(payloadLen = 32): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const body = Buffer.alloc(payloadLen, 0x41);
  return Buffer.concat([sig, body]);
}

function makeFakeMp4(payloadLen = 48): Buffer {
  const head = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // ftyp
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x00, 0x00, 0x02, 0x00,
  ]);
  const tail = Buffer.alloc(payloadLen);
  for (let i = 0; i < payloadLen; i++) tail[i] = i & 0xff;
  return Buffer.concat([head, tail]);
}

test("detectBackdropMediaType sniffs PNG/JPEG/WebP/GIF/AVIF/MP4/WebM and rejects disguised SVG/HTML", () => {
  assert.equal(detectBackdropMediaType(makeFakePng())?.mime, "image/png");
  assert.equal(
    detectBackdropMediaType(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(16)]))?.mime,
    "image/jpeg",
  );
  assert.equal(
    detectBackdropMediaType(Buffer.from("RIFF\x00\x00\x00\x00WEBPextra", "latin1"))?.mime,
    "image/webp",
  );
  assert.equal(
    detectBackdropMediaType(Buffer.from("GIF89a1234567890", "ascii"))?.mime,
    "image/gif",
  );
  assert.equal(
    detectBackdropMediaType(Buffer.from("\x00\x00\x00\x1cftypavif\x00\x00\x00\x00", "latin1"))?.mime,
    "image/avif",
  );
  assert.equal(detectBackdropMediaType(makeFakeMp4())?.mime, "video/mp4");
  assert.equal(
    detectBackdropMediaType(
      Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.from("\x42\x82\x84webm\x00\x00", "latin1")]),
      "video/webm",
    )?.mime,
    "video/webm",
  );

  // Disguised XSS / SVG / HTML must be rejected even if declared as image/png
  assert.equal(
    detectBackdropMediaType(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"), "image/png"),
    null,
  );
  assert.equal(detectBackdropMediaType(Buffer.from("<!doctype html><script>x</script>"), "video/mp4"), null);
});

test("parseByteRange parses RFC 7233 ranges and rejects unsatisfiable spans", () => {
  assert.equal(parseByteRange(undefined, 100), null);
  assert.deepEqual(parseByteRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=50-999", 100), { start: 50, end: 99 });
  assert.equal(parseByteRange("bytes=100-120", 100), "invalid");
  assert.equal(parseByteRange("bytes=20-10", 100), "invalid");
  assert.equal(parseByteRange("items=0-5", 100), "invalid");
});

test("HTTP /appearance/media uploads, lists, streams HTTP 206 Range slices, rejects SVG, and deletes", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-appearance-"));
  const port = await getFreePort();
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    // 1. Empty initial list
    const initial = (await fetch(`${baseUrl}/appearance/media`).then((r) => r.json())) as {
      items: BackdropMediaEntry[];
    };
    assert.deepEqual(initial.items, []);

    // 2. Reject disguised SVG upload with 415
    const badRes = await fetch(`${baseUrl}/appearance/media`, {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        "X-Conflux-Filename": encodeURIComponent("evil.svg"),
      },
      body: Buffer.from("<svg><script>alert(1)</script></svg>"),
    });
    assert.equal(badRes.status, 415);

    // 3. Upload PNG image & verify headers
    const pngBytes = makeFakePng(24);
    const upPng = await fetch(`${baseUrl}/appearance/media`, {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        "X-Conflux-Filename": encodeURIComponent("夜景壁纸.png"),
      },
      body: pngBytes,
    });
    assert.equal(upPng.status, 201);
    const { item: pngItem } = (await upPng.json()) as { item: BackdropMediaEntry };
    assert.equal(pngItem.kind, "image");
    assert.equal(pngItem.mime, "image/png");
    assert.equal(pngItem.name, "夜景壁纸.png");
    assert.equal(pngItem.size_bytes, pngBytes.length);

    const getPng = await fetch(`${baseUrl}${pngItem.url}`);
    assert.equal(getPng.status, 200);
    assert.equal(getPng.headers.get("accept-ranges"), "bytes");
    assert.equal(getPng.headers.get("x-content-type-options"), "nosniff");
    assert.deepEqual(Buffer.from(await getPng.arrayBuffer()), pngBytes);

    // 4. Upload MP4 video & verify HTTP 206 Partial Content streaming + 416 out-of-range
    const mp4Bytes = makeFakeMp4(40);
    const upMp4 = await fetch(`${baseUrl}/appearance/media`, {
      method: "POST",
      headers: {
        "Content-Type": "video/mp4",
        "X-Conflux-Filename": encodeURIComponent("rain-loop.mp4"),
      },
      body: mp4Bytes,
    });
    assert.equal(upMp4.status, 201);
    const { item: mp4Item } = (await upMp4.json()) as { item: BackdropMediaEntry };
    assert.equal(mp4Item.kind, "video");
    assert.equal(mp4Item.mime, "video/mp4");

    const partial = await fetch(`${baseUrl}${mp4Item.url}`, {
      headers: { Range: "bytes=4-15" },
    });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), `bytes 4-15/${mp4Bytes.length}`);
    assert.equal(partial.headers.get("content-length"), "12");
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), mp4Bytes.subarray(4, 16));

    const badRange = await fetch(`${baseUrl}${mp4Item.url}`, {
      headers: { Range: "bytes=9999-10000" },
    });
    assert.equal(badRange.status, 416);

    // 5. Reject path traversal IDs
    const traversal = await fetch(`${baseUrl}/appearance/media/${encodeURIComponent("../../secret.png")}`);
    assert.equal(traversal.status, 404);

    // 6. List returns both items, delete removes MP4 cleanly
    const listed = (await fetch(`${baseUrl}/appearance/media`).then((r) => r.json())) as {
      items: BackdropMediaEntry[];
    };
    assert.equal(listed.items.length, 2);

    const delRes = await fetch(`${baseUrl}/appearance/media/${encodeURIComponent(mp4Item.id)}`, {
      method: "DELETE",
    });
    assert.equal(delRes.status, 200);
    const afterDel = await fetch(`${baseUrl}${mp4Item.url}`);
    assert.equal(afterDel.status, 404);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
