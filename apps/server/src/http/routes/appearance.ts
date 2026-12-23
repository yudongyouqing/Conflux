import { createReadStream } from "node:fs";
import type { FastifyInstance } from "fastify";
import {
  AppearanceMediaError,
  deleteBackdropMedia,
  listBackdropMedia,
  MAX_BACKDROP_VIDEO_BYTES,
  parseByteRange,
  resolveBackdropMediaFile,
  saveBackdropMedia,
} from "../../core/appearance-media.js";
import type { ServerContext } from "../context.js";
import { rejectNonLoopback } from "../loopback-guard.js";

const RAW_MEDIA_CONTENT_TYPES = [
  "application/octet-stream",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "video/mp4",
  "video/webm",
];

function decodeHeaderFilename(raw: string | string[] | undefined): string | null {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return null;
  try {
    return decodeURIComponent(val);
  } catch {
    return val;
  }
}

export function registerAppearanceRoutes(app: FastifyInstance, ctx: ServerContext): void {
  app.get("/appearance/media", async () => {
    return { items: listBackdropMedia(ctx.dataDir) };
  });

  app.get<{ Params: { id: string } }>("/appearance/media/:id", async (req, reply) => {
    const file = resolveBackdropMediaFile(ctx.dataDir, req.params.id ?? "");
    if (!file) {
      return ctx.sendHttpError(reply, 404, "背景媒体不存在");
    }

    const rangeHeader = typeof req.headers.range === "string" ? req.headers.range : undefined;
    const range = parseByteRange(rangeHeader, file.sizeBytes);
    if (range === "invalid") {
      reply.header("Content-Range", `bytes */${file.sizeBytes}`);
      return reply.code(416).send();
    }

    reply.header("Content-Type", file.mime);
    reply.header("Accept-Ranges", "bytes");
    reply.header("Content-Disposition", "inline");
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Cache-Control", "public, max-age=31536000, immutable");

    if (range) {
      const chunkSize = range.end - range.start + 1;
      reply.code(206);
      reply.header("Content-Range", `bytes ${range.start}-${range.end}/${file.sizeBytes}`);
      reply.header("Content-Length", String(chunkSize));
      return reply.send(createReadStream(file.filePath, { start: range.start, end: range.end }));
    }

    reply.header("Content-Length", String(file.sizeBytes));
    return reply.send(createReadStream(file.filePath));
  });

  app.delete<{ Params: { id: string } }>("/appearance/media/:id", async (req, reply) => {
    // Deleting the user's backdrop library is a local-console-only action;
    // reads above stay reachable so remote browser UIs keep rendering.
    const denied = rejectNonLoopback(req, reply, "背景媒体删除仅允许本机操作");
    if (denied) return denied;
    const id = req.params.id ?? "";
    const removed = deleteBackdropMedia(ctx.dataDir, id);
    if (!removed) {
      return ctx.sendHttpError(reply, 404, "背景媒体不存在");
    }
    return { deleted: id };
  });

  // Encapsulated upload scope so large binary media (up to 80 MB) never widens
  // the default JSON bodyLimit on any other API route.
  app.register(async (uploadScope) => {
    uploadScope.addContentTypeParser(
      RAW_MEDIA_CONTENT_TYPES,
      { parseAs: "buffer", bodyLimit: MAX_BACKDROP_VIDEO_BYTES },
      (_req, body, done) => {
        done(null, body);
      },
    );

    uploadScope.post(
      "/appearance/media",
      { bodyLimit: MAX_BACKDROP_VIDEO_BYTES },
      async (req, reply) => {
        // 80 MB binary writes to the user's dataDir: local console only.
        // Accepted trade-off: Fastify buffers the (bodyLimit-capped) body
        // before the handler runs, but rejected callers never touch disk.
        const denied = rejectNonLoopback(req, reply, "背景媒体上传仅允许本机操作");
        if (denied) return denied;
        const raw = req.body;
        if (!Buffer.isBuffer(raw)) {
          return ctx.sendHttpError(reply, 400, "请直接上传原始图片或视频二进制数据");
        }
        const filename = decodeHeaderFilename(req.headers["x-conflux-filename"]);
        const contentType =
          typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : null;
        try {
          const item = saveBackdropMedia(ctx.dataDir, {
            filename,
            contentType,
            bytes: raw,
          });
          return reply.code(201).send({ item });
        } catch (err) {
          if (err instanceof AppearanceMediaError) {
            return ctx.sendHttpError(reply, err.statusCode, err.message);
          }
          return ctx.sendError(reply, err);
        }
      },
    );
  });
}
