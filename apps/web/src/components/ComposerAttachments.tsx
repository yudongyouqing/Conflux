import {
  PROMPT_ATTACHMENT_MAX_BYTES,
  PROMPT_ATTACHMENT_MAX_COUNT,
  type PromptAttachment,
  type PromptAttachmentMimeType,
} from "@conflux/shared";
import { X } from "lucide-react";
import { apiUrl } from "../api";

/**
 * Image attachments for the composer: client-side validation, preview chips
 * and the thumbnails shown on sent messages. File bytes only travel to the
 * server on upload; the timeline stores and renders the server's URL.
 */

export interface PendingAttachment {
  localId: string;
  file: File;
  name: string;
  mimeType: PromptAttachmentMimeType;
  sizeBytes: number;
  /** Object URL for the chip preview; empty when the platform has no Object URL support. */
  previewUrl: string;
}

const MIME_BY_EXTENSION: Record<string, PromptAttachmentMimeType> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const ACCEPTED_MIME_TYPES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

/** Image type of a picked file: the browser's MIME, else the extension (some pickers report an empty type). */
export function imageMimeForFile(file: File): PromptAttachmentMimeType | null {
  const declared = file.type.split(";")[0].trim().toLowerCase();
  if (ACCEPTED_MIME_TYPES.has(declared)) return declared as PromptAttachmentMimeType;
  const ext = file.name.includes(".") ? file.name.split(".").pop()!.toLowerCase() : "";
  return MIME_BY_EXTENSION[ext] ?? null;
}

/** Display name: the file name without its extension, path separators removed, bounded. */
export function attachmentDisplayName(fileName: string): string {
  const base = fileName.split(/[\\/]/).pop() ?? fileName;
  const withoutExt = base.replace(/\.[^.]+$/, "").trim();
  return (withoutExt || base || "图片").slice(0, 80);
}

function makePreviewUrl(file: File): string {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return "";
  try {
    return URL.createObjectURL(file);
  } catch {
    return "";
  }
}

export function revokePreviewUrl(url: string): void {
  if (!url || typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // already released
  }
}

let localAttachmentSeq = 0;

/**
 * Filter dropped / pasted / picked files down to the images the server will
 * accept. The limits mirror the server's checks so a user learns about a
 * problem before uploading megabytes that would be rejected.
 */
export function acceptAttachmentFiles(
  files: File[],
  existingCount: number,
): { accepted: PendingAttachment[]; errors: string[] } {
  const accepted: PendingAttachment[] = [];
  const errors: string[] = [];
  let room = Math.max(0, PROMPT_ATTACHMENT_MAX_COUNT - existingCount);
  for (const file of files) {
    if (room === 0) {
      errors.push(`每条消息最多附带 ${PROMPT_ATTACHMENT_MAX_COUNT} 张图片`);
      break;
    }
    const mimeType = imageMimeForFile(file);
    if (!mimeType) {
      errors.push(`「${file.name}」不是支持的图片（仅 PNG / JPEG / WebP / GIF）`);
      continue;
    }
    if (file.size <= 0 || file.size > PROMPT_ATTACHMENT_MAX_BYTES) {
      errors.push(`「${file.name}」${file.size === 0 ? "是空文件" : "超过 10MB"}`);
      continue;
    }
    room -= 1;
    localAttachmentSeq += 1;
    accepted.push({
      localId: `att-${localAttachmentSeq}`,
      file,
      name: attachmentDisplayName(file.name),
      mimeType,
      sizeBytes: file.size,
      previewUrl: makePreviewUrl(file),
    });
  }
  return { accepted, errors };
}

/** Read a file as the raw base64 payload the upload route expects. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const FileReaderCtor = typeof window !== "undefined" ? window.FileReader : undefined;
    if (!FileReaderCtor) {
      reject(new Error("当前环境不支持读取图片"));
      return;
    }
    const reader = new FileReaderCtor();
    reader.onerror = () => reject(new Error(`读取图片失败：${file.name || "未命名文件"}`));
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const comma = result.indexOf(",");
      if (!result.startsWith("data:") || comma < 0) {
        reject(new Error("图片编码失败，请重试"));
        return;
      }
      resolve(result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}

/** Only our own attachment route may be used as an image source from event data. */
const ATTACHMENT_URL_RE =
  /^\/threads\/[A-Za-z0-9._~-]+\/attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:png|jpg|webp|gif)$/i;

/** Generated file name of one of our own attachment URLs; null for anything else. */
export function attachmentFileName(url: unknown): string | null {
  const src = safeAttachmentSrc(url);
  return src ? (src.split("/").pop() ?? null) : null;
}

export function safeAttachmentSrc(url: unknown): string | null {
  return typeof url === "string" && ATTACHMENT_URL_RE.test(url) ? apiUrl(url) : null;
}

/** Image metadata recorded on a user timeline event. */
export interface SentAttachment {
  url?: string;
  name?: string;
}

export function sentAttachments(payload: Record<string, unknown>): SentAttachment[] {
  const raw = payload.attachments;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (att): att is Record<string, unknown> =>
        typeof att === "object" && att !== null && !Array.isArray(att) && (att as { type?: unknown }).type === "image",
    )
    .map((att) => ({ url: att.url as string | undefined, name: att.name as string | undefined }));
}

/** Removable thumbnail chips shown above the composer while images wait to be sent. */
export function AttachmentStrip({
  items,
  onRemove,
}: {
  items: PendingAttachment[];
  onRemove: (localId: string) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div data-testid="composer-attachment-strip" className="flex flex-wrap gap-2 px-3 pt-3">
      {items.map((item) => (
        <div
          key={item.localId}
          data-testid="composer-attachment-chip"
          className="group/chip relative h-16 w-16 overflow-hidden rounded-xl border border-line-strong bg-tile"
        >
          {item.previewUrl ? (
            <img
              src={item.previewUrl}
              alt={item.name}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center px-1 text-center text-2xs text-ink-muted">
              {item.name}
            </div>
          )}
          <button
            type="button"
            data-testid="composer-attachment-remove"
            aria-label={`移除图片 ${item.name}`}
            onClick={() => onRemove(item.localId)}
            className="absolute right-0.5 top-0.5 grid h-5 w-5 place-items-center rounded-full bg-elev text-ink shadow-raised transition-colors hover:text-danger"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
    </div>
  );
}

/** Thumbnails rendered inside a sent user message. */
export function UserAttachmentThumbs({ attachments }: { attachments: SentAttachment[] }) {
  const sources = attachments
    .map((att) => ({ src: safeAttachmentSrc(att.url), name: att.name ?? "图片" }))
    .filter((att): att is { src: string; name: string } => att.src !== null);
  if (sources.length === 0) return null;
  return (
    <div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
      {sources.map((att, idx) => (
        <img
          key={`${att.src}-${idx}`}
          src={att.src}
          alt={att.name}
          loading="lazy"
          className="max-h-48 max-w-[min(280px,100%)] rounded-xl border border-line object-cover"
        />
      ))}
    </div>
  );
}

export type { PromptAttachment };
