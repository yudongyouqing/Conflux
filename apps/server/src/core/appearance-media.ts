import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import type { BackdropMediaEntry, BackdropMediaKind } from "@conflux/shared";

export const APPEARANCE_MEDIA_DIRNAME = "appearance-media";
export const MAX_BACKDROP_IMAGE_BYTES = 20 * 1024 * 1024;
export const MAX_BACKDROP_VIDEO_BYTES = 80 * 1024 * 1024;

const MEDIA_ID_RE = /^[a-f0-9-]{8,64}\.(png|jpg|webp|gif|avif|mp4|webm)$/;
const INDEX_FILENAME = "index.json";

export interface DetectedBackdropMedia {
  kind: BackdropMediaKind;
  mime: string;
  ext: "png" | "jpg" | "webp" | "gif" | "avif" | "mp4" | "webm";
}

export class AppearanceMediaError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "AppearanceMediaError";
    this.statusCode = statusCode;
  }
}

/**
 * Sniff binary magic bytes so uploads cannot disguise SVG/HTML/JS as media.
 */
export function detectBackdropMediaType(
  bytes: Buffer,
  declaredMime?: string | null,
): DetectedBackdropMedia | null {
  if (bytes.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { kind: "image", mime: "image/png", ext: "png" };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { kind: "image", mime: "image/jpeg", ext: "jpg" };
  }

  // GIF87a / GIF89a
  const head6 = bytes.subarray(0, 6).toString("ascii");
  if (head6 === "GIF87a" || head6 === "GIF89a") {
    return { kind: "image", mime: "image/gif", ext: "gif" };
  }

  // WebP: RIFF....WEBP
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { kind: "image", mime: "image/webp", ext: "webp" };
  }

  // ISO BMFF (AVIF or MP4): ....ftyp
  if (bytes.subarray(4, 8).toString("ascii") === "ftyp") {
    const brandWindow = bytes.subarray(8, Math.min(bytes.length, 32)).toString("ascii");
    const majorBrand = brandWindow.slice(0, 4);
    if (
      majorBrand === "avif" ||
      majorBrand === "avis" ||
      (majorBrand === "mif1" && brandWindow.includes("avif"))
    ) {
      return { kind: "image", mime: "image/avif", ext: "avif" };
    }
    return { kind: "video", mime: "video/mp4", ext: "mp4" };
  }

  // WebM / EBML: 1A 45 DF A3
  if (
    bytes[0] === 0x1a &&
    bytes[1] === 0x45 &&
    bytes[2] === 0xdf &&
    bytes[3] === 0xa3
  ) {
    const headerAscii = bytes.subarray(0, Math.min(bytes.length, 64)).toString("ascii").toLowerCase();
    const mimeLower = (declaredMime ?? "").toLowerCase();
    if (headerAscii.includes("webm") || mimeLower.includes("webm")) {
      return { kind: "video", mime: "video/webm", ext: "webm" };
    }
  }

  return null;
}

function mediaRootDir(dataDir: string): string {
  return resolve(dataDir, APPEARANCE_MEDIA_DIRNAME);
}

function ensureMediaRoot(dataDir: string): string {
  const dir = mediaRootDir(dataDir);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function writeAtomic(filePath: string, payload: Buffer | string): void {
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, payload);
  renameSync(tmp, filePath);
}

function sanitizeDisplayName(rawName: string | undefined | null, fallbackExt: string): string {
  const withoutControls = Array.from(basename(String(rawName ?? "").trim()))
    .map((ch) => (ch.charCodeAt(0) < 32 ? "_" : ch))
    .join("");
  const cleaned = withoutControls
    .replace(/[<>:"/\\|?*]+/g, "_")
    .trim()
    .slice(0, 80);
  return cleaned || `backdrop.${fallbackExt}`;
}

function readIndex(dataDir: string): BackdropMediaEntry[] {
  const idxPath = join(mediaRootDir(dataDir), INDEX_FILENAME);
  if (!existsSync(idxPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(idxPath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const root = mediaRootDir(dataDir);
    return parsed.filter((item): item is BackdropMediaEntry => {
      if (!item || typeof item !== "object") return false;
      const rec = item as Partial<BackdropMediaEntry>;
      if (typeof rec.id !== "string" || !MEDIA_ID_RE.test(rec.id)) return false;
      return existsSync(join(root, rec.id));
    });
  } catch {
    return [];
  }
}

function writeIndex(dataDir: string, entries: BackdropMediaEntry[]): void {
  const root = ensureMediaRoot(dataDir);
  writeAtomic(join(root, INDEX_FILENAME), JSON.stringify(entries, null, 2));
}

export function listBackdropMedia(dataDir: string): BackdropMediaEntry[] {
  return readIndex(dataDir).sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function saveBackdropMedia(
  dataDir: string,
  input: { filename?: string | null; contentType?: string | null; bytes: Buffer },
): BackdropMediaEntry {
  const { bytes } = input;
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw new AppearanceMediaError(400, "背景文件不能为空");
  }
  const detected = detectBackdropMediaType(bytes, input.contentType);
  if (!detected) {
    throw new AppearanceMediaError(
      415,
      "仅支持 PNG、JPEG、WebP、GIF、AVIF 图片或 MP4、WebM 视频",
    );
  }
  const maxBytes = detected.kind === "video" ? MAX_BACKDROP_VIDEO_BYTES : MAX_BACKDROP_IMAGE_BYTES;
  if (bytes.length > maxBytes) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    throw new AppearanceMediaError(
      413,
      `${detected.kind === "video" ? "视频" : "图片"}大小超出上限（最大 ${mb} MB）`,
    );
  }

  const root = ensureMediaRoot(dataDir);
  const id = `${randomUUID()}.${detected.ext}`;
  const targetPath = join(root, id);
  writeAtomic(targetPath, bytes);

  const entry: BackdropMediaEntry = {
    id,
    name: sanitizeDisplayName(input.filename, detected.ext),
    kind: detected.kind,
    mime: detected.mime,
    size_bytes: bytes.length,
    url: `/appearance/media/${id}`,
    created_at: new Date().toISOString(),
  };

  const current = readIndex(dataDir);
  writeIndex(dataDir, [entry, ...current]);
  return entry;
}

export interface ResolvedBackdropMediaFile {
  id: string;
  filePath: string;
  mime: string;
  sizeBytes: number;
}

const EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  mp4: "video/mp4",
  webm: "video/webm",
};

export function resolveBackdropMediaFile(
  dataDir: string,
  id: string,
): ResolvedBackdropMediaFile | null {
  const trimmed = String(id ?? "").trim();
  if (!MEDIA_ID_RE.test(trimmed)) return null;
  const root = mediaRootDir(dataDir);
  const candidate = resolve(root, trimmed);
  if (!candidate.startsWith(root)) return null;
  if (!existsSync(candidate)) return null;
  const st = statSync(candidate);
  if (!st.isFile()) return null;
  const ext = trimmed.slice(trimmed.lastIndexOf(".") + 1);
  return {
    id: trimmed,
    filePath: candidate,
    mime: EXT_TO_MIME[ext] ?? "application/octet-stream",
    sizeBytes: st.size,
  };
}

export function deleteBackdropMedia(dataDir: string, id: string): boolean {
  const trimmed = String(id ?? "").trim();
  if (!MEDIA_ID_RE.test(trimmed)) return false;
  const root = mediaRootDir(dataDir);
  const candidate = resolve(root, trimmed);
  if (!candidate.startsWith(root)) return false;

  let removed = false;
  if (existsSync(candidate)) {
    unlinkSync(candidate);
    removed = true;
  }
  const existing = readIndex(dataDir);
  const next = existing.filter((item) => item.id !== trimmed);
  if (next.length !== existing.length || removed) {
    writeIndex(dataDir, next);
    removed = true;
  }
  return removed;
}

export interface ParsedByteRange {
  start: number;
  end: number;
}

/**
 * Parse a single RFC 7233 `bytes=start-end` header.
 * Returns null if no Range header was provided, `"invalid"` when unsatisfiable.
 */
export function parseByteRange(
  rangeHeader: string | undefined,
  totalSize: number,
): ParsedByteRange | "invalid" | null {
  if (!rangeHeader) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || totalSize <= 0) return "invalid";
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return "invalid";

  let start: number;
  let end: number;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return "invalid";
    if (start >= totalSize || start < 0) return "invalid";
    end = Math.min(end, totalSize - 1);
    if (end < start) return "invalid";
  }
  return { start, end };
}
