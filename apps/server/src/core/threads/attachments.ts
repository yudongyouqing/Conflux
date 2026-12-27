import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  PROMPT_ATTACHMENT_MAX_BYTES,
  PROMPT_ATTACHMENT_MAX_COUNT,
  type PromptAttachment,
  type PromptAttachmentMimeType,
} from "@conflux/shared";
import type { TurnAttachment } from "../managed/adapter.js";

export const ATTACHMENT_UPLOAD_BODY_LIMIT =
  Math.ceil(PROMPT_ATTACHMENT_MAX_BYTES / 3) * 4 + 64 * 1024;
export const ATTACHMENT_UNREFERENCED_TTL_MS = 24 * 3600 * 1000;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

const IMAGE_TYPES: ReadonlyArray<readonly [ext: string, mime: PromptAttachmentMimeType]> = [
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["webp", "image/webp"],
  ["gif", "image/gif"],
];
const EXT_BY_MIME = new Map(IMAGE_TYPES.map(([ext, mime]) => [mime, ext] as const));
const MIME_BY_EXT = new Map(IMAGE_TYPES);

const FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp|gif)$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const THREAD_ID_RE = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,128}$/;
const DATA_URL_RE = /^data:(image\/(?:png|jpeg|webp|gif));base64,/;
const MAX_NAME_LENGTH = 120;

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function isPromptAttachmentMimeType(v: unknown): v is PromptAttachmentMimeType {
  return typeof v === "string" && EXT_BY_MIME.has(v as PromptAttachmentMimeType);
}

// Display name only: control characters and path separators are dropped, never used on disk.
export function sanitizeAttachmentName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    // eslint-disable-next-line no-control-regex -- stripping control characters is the point of this sanitize
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff\\/]/g, "_")
    .replace(/\s+/g, " ")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, MAX_NAME_LENGTH);
  return cleaned;
}

// Identify an image by its magic bytes; anything else (HTML, SVG, polyglots) is rejected.
export function detectImageMime(buf: Buffer): PromptAttachmentMimeType | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return "image/jpeg";
  }
  if (buf.length >= 6 && buf.subarray(0, 3).toString("latin1") === "GIF" && buf[3] === 0x38 && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) {
    return "image/gif";
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
    return "image/webp";
  }
  return null;
}

// Strict base64 decode. Node's decoder silently skips invalid characters, so
export function decodeBase64Strict(raw: string): Buffer | null {
  if (raw.length === 0 || raw.length % 4 !== 0) return null;
  if (/[^A-Za-z0-9+/=]/.test(raw)) return null;
  const firstPad = raw.indexOf("=");
  if (firstPad !== -1) {
    const tail = raw.slice(firstPad);
    if (tail.length > 2 || /[^=]/.test(tail)) return null;
  }
  return Buffer.from(raw, "base64");
}

export interface StoredAttachment {
  type: "image";
  id: string;
  name: string;
  mime_type: PromptAttachmentMimeType;
  url: string;
  size_bytes: number;
}

function attachmentsRoot(dataDir: string): string {
  return resolve(dataDir, "attachments");
}

function assertThreadId(threadId: string): void {
  if (!THREAD_ID_RE.test(threadId)) {
    throw badRequest("该会话不支持附件（会话标识无效）");
  }
}

// True when `child` is a direct, real child of `parent` (both already resolved).
function isDirectChild(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return rel.length > 0 && !rel.startsWith("..") && !rel.includes("/") && !rel.includes("\\") && !/^[A-Za-z]:/.test(rel);
}

function threadDir(dataDir: string, threadId: string): string {
  assertThreadId(threadId);
  return join(attachmentsRoot(dataDir), threadId);
}

export function attachmentUrl(threadId: string, file: string): string {
  return `/threads/${encodeURIComponent(threadId)}/attachments/${file}`;
}

// Validate one inbound attachment and write it to disk. Throws an Error with
export function persistAttachment(
  dataDir: string,
  threadId: string,
  raw: PromptAttachment,
): StoredAttachment {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest("附件格式无效");
  }
  if (raw.type !== "image") throw badRequest("仅支持图片附件");
  if (!isPromptAttachmentMimeType(raw.mime_type)) {
    throw badRequest("不支持的图片类型（仅支持 PNG / JPEG / WebP / GIF）");
  }
  let data = raw.data_base64;
  if (typeof data !== "string" || !data) throw badRequest("附件缺少图片数据");
  const dataUrl = DATA_URL_RE.exec(data);
  if (dataUrl) {
    if (dataUrl[1] !== raw.mime_type) throw badRequest("图片数据与声明类型不一致");
    data = data.slice(dataUrl[0].length);
  }
  const maxEncoded = Math.ceil(PROMPT_ATTACHMENT_MAX_BYTES / 3) * 4;
  if (data.length > maxEncoded) {
    throw badRequest("单张图片不能超过 10MB");
  }
  const bytes = decodeBase64Strict(data);
  if (!bytes || bytes.length === 0) throw badRequest("图片数据不是有效的 base64");
  if (bytes.length > PROMPT_ATTACHMENT_MAX_BYTES) {
    throw badRequest("单张图片不能超过 10MB");
  }
  const detected = detectImageMime(bytes);
  if (detected !== raw.mime_type) throw badRequest("图片内容与声明类型不符");

  const dir = threadDir(dataDir, threadId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const rootReal = realpathSync(attachmentsRoot(dataDir));
  const dirReal = realpathSync(dir);
  if (!isDirectChild(rootReal, dirReal)) {
    throw badRequest("附件目录无效");
  }
  const id = randomUUID();
  const file = `${id}.${EXT_BY_MIME.get(raw.mime_type)!}`;
  writeFileSync(join(dirReal, file), bytes, { flag: "wx", mode: 0o600 });
  return {
    type: "image",
    id,
    name: sanitizeAttachmentName(raw.name) || `image.${EXT_BY_MIME.get(raw.mime_type)}`,
    mime_type: raw.mime_type,
    url: attachmentUrl(threadId, file),
    size_bytes: bytes.length,
  };
}

// Validate the `attachments` array of a prompt and persist every inline image.
export function persistPromptAttachments(
  dataDir: string,
  threadId: string,
  input: unknown,
): PromptAttachment[] {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw badRequest("attachments 必须是数组");
  if (input.length > PROMPT_ATTACHMENT_MAX_COUNT) {
    throw badRequest(`每条消息最多附带 ${PROMPT_ATTACHMENT_MAX_COUNT} 张图片`);
  }
  const out: PromptAttachment[] = [];
  const writtenHere: string[] = [];
  try {
    for (const raw of input) {
      const att = raw as PromptAttachment;
      if (!att || typeof att !== "object" || Array.isArray(att) || att.type !== "image") {
        throw badRequest("附件格式无效");
      }
      if (typeof att.data_base64 === "string" && att.data_base64) {
        const stored = persistAttachment(dataDir, threadId, att);
        writtenHere.push(stored.url.split("/").pop() ?? "");
        out.push(stored);
        continue;
      }
      const stored = resolveStoredAttachment(dataDir, threadId, att);
      if (!stored) throw badRequest("附件不存在或已失效，请重新上传");
      out.push(stored);
    }
  } catch (err) {
    for (const file of writtenHere) deleteStoredFile(dataDir, threadId, file);
    throw err;
  }
  return out;
}

// Remove one stored image by its generated file name. Never follows or resolves anything else.
function deleteStoredFile(dataDir: string, threadId: string, file: string): boolean {
  if (!THREAD_ID_RE.test(threadId) || !FILE_RE.test(file)) return false;
  try {
    const dir = threadDir(dataDir, threadId);
    if (!existsSync(dir)) return false;
    const rootReal = realpathSync(attachmentsRoot(dataDir));
    const dirReal = realpathSync(dir);
    if (!isDirectChild(rootReal, dirReal)) return false;
    const full = join(dirReal, file);
    const stat = lstatSync(full);
    if (!stat.isFile() || !isDirectChild(dirReal, realpathSync(full))) return false;
    rmSync(full, { force: true });
    return true;
  } catch {
    return false;
  }
}

// Delete an upload that never became part of a message. `isReferenced` decides
export function deleteUnreferencedAttachment(
  dataDir: string,
  threadId: string,
  file: string,
  isReferenced: (file: string) => boolean,
): boolean {
  if (!FILE_RE.test(file) || isReferenced(file)) return false;
  return deleteStoredFile(dataDir, threadId, file);
}

// Garbage-collect uploads that never became part of a message once they are
export function pruneUnreferencedAttachments(
  dataDir: string,
  threadId: string,
  isReferenced: (file: string) => boolean,
  olderThanMs: number = ATTACHMENT_UNREFERENCED_TTL_MS,
  now: number = Date.now(),
): number {
  if (!THREAD_ID_RE.test(threadId)) return 0;
  let dirReal: string;
  let entries: string[];
  try {
    const dir = threadDir(dataDir, threadId);
    if (!existsSync(dir)) return 0;
    const rootReal = realpathSync(attachmentsRoot(dataDir));
    dirReal = realpathSync(dir);
    if (!isDirectChild(rootReal, dirReal)) return 0;
    entries = readdirSync(dirReal);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const entry of entries) {
    if (!FILE_RE.test(entry)) continue;
    try {
      const full = join(dirReal, entry);
      const stat = lstatSync(full);
      if (!stat.isFile() || now - stat.mtimeMs < olderThanMs) continue;
      if (!isDirectChild(dirReal, realpathSync(full))) continue;
      if (isReferenced(entry)) continue;
      rmSync(full, { force: true });
      removed += 1;
    } catch { /* ignore */ }
  }
  return removed;
}

// Resolve a reference to an already-stored image. The UUID stem comes from the
export function resolveStoredAttachment(
  dataDir: string,
  threadId: string,
  ref: Pick<PromptAttachment, "id" | "url" | "name">,
): StoredAttachment | null {
  let stem: string | null = null;
  if (typeof ref.id === "string" && UUID_RE.test(ref.id)) {
    stem = ref.id.toLowerCase();
  } else if (typeof ref.url === "string") {
    const segment = ref.url.split("/").pop() ?? "";
    const base = segment.slice(0, 36);
    if (FILE_RE.test(segment) && UUID_RE.test(base)) stem = base.toLowerCase();
  }
  if (!stem) return null;
  const dir = threadDir(dataDir, threadId);
  if (!existsSync(dir)) return null;
  const rootReal = realpathSync(attachmentsRoot(dataDir));
  const dirReal = realpathSync(dir);
  if (!isDirectChild(rootReal, dirReal)) return null;
  for (const [ext, mime_type] of IMAGE_TYPES) {
    const file = `${stem}.${ext}`;
    const candidate = join(dirReal, file);
    try {
      const stat = lstatSync(candidate);
      if (!stat.isFile() || stat.size > PROMPT_ATTACHMENT_MAX_BYTES || stat.size === 0) continue;
      if (!isDirectChild(dirReal, realpathSync(candidate))) continue;
      return {
        type: "image",
        id: stem,
        name: sanitizeAttachmentName(ref.name) || `image.${ext}`,
        mime_type,
        url: attachmentUrl(threadId, file),
        size_bytes: stat.size,
      };
    } catch { /* ignore */ }
  }
  return null;
}

// Turn stored attachment metadata into runtime inputs with trusted absolute
export function toTurnAttachments(
  dataDir: string,
  threadId: string,
  attachments: Array<Pick<PromptAttachment, "id" | "url" | "name">>,
): TurnAttachment[] {
  return attachments.map((att) => {
    const stored = resolveStoredAttachment(dataDir, threadId, att);
    if (!stored) throw badRequest("附件不存在或已失效，请重新上传");
    const file = `${stored.id}.${EXT_BY_MIME.get(stored.mime_type)}`;
    const resolved = resolveAttachmentFile(dataDir, threadId, file);
    if (!resolved) throw badRequest("附件不存在或已失效，请重新上传");
    return {
      path: resolved.path,
      mime_type: stored.mime_type,
      name: stored.name,
    };
  });
}

// Read a validated attachment for delivery to a runtime (re-checking the size cap on the open fd, n...
export function readAttachmentBase64(att: TurnAttachment): string {
  let fd: number | null = null;
  try {
    const lstat = lstatSync(att.path);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw badRequest("附件不存在或已失效，请重新上传");
    }
    fd = openSync(att.path, fsConstants.O_RDONLY | O_NOFOLLOW);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size <= 0 || stat.size > PROMPT_ATTACHMENT_MAX_BYTES) {
      throw badRequest("附件不存在或已失效，请重新上传");
    }
    return readFileSync(fd, { encoding: "base64" });
  } catch (err) {
    if (err instanceof Error && (err as { statusCode?: number }).statusCode === 400) throw err;
    throw badRequest("附件不存在或已失效，请重新上传");
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch { /* ignore */ }
    }
  }
}

// Resolve a request's `:file` segment to a readable image inside the thread's
export function resolveAttachmentFile(
  dataDir: string,
  threadId: string,
  file: string,
): { path: string; mime_type: PromptAttachmentMimeType } | null {
  if (!THREAD_ID_RE.test(threadId) || !FILE_RE.test(file)) return null;
  const dir = threadDir(dataDir, threadId);
  if (!existsSync(dir)) return null;
  try {
    const rootReal = realpathSync(attachmentsRoot(dataDir));
    const dirReal = realpathSync(dir);
    if (!isDirectChild(rootReal, dirReal)) return null;
    const candidate = join(dirReal, file);
    const stat = lstatSync(candidate);
    if (!stat.isFile() || stat.size === 0 || stat.size > PROMPT_ATTACHMENT_MAX_BYTES) return null;
    const fileReal = realpathSync(candidate);
    if (!isDirectChild(dirReal, fileReal)) return null;
    const stat2 = statSync(fileReal);
    if (!stat2.isFile() || stat2.size === 0 || stat2.size > PROMPT_ATTACHMENT_MAX_BYTES) return null;
    return {
      path: fileReal,
      mime_type: MIME_BY_EXT.get(file.slice(file.lastIndexOf(".") + 1))!,
    };
  } catch {
    return null;
  }
}

// Remove every stored image of a thread. Unknown ids are ignored, never resolved.
export function deleteThreadAttachments(dataDir: string | null, threadId: string): void {
  if (!dataDir || !THREAD_ID_RE.test(threadId)) return;
  try {
    const dir = threadDir(dataDir, threadId);
    const rootReal = realpathSync(attachmentsRoot(dataDir));
    if (!isDirectChild(rootReal, realpathSync(dir))) return;
    rmSync(dir, { recursive: true, force: true });
  } catch { /* ignore */ }
}
