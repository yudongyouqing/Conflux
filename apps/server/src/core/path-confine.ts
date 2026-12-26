import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, win32 } from "node:path";
import { logger } from "../log.js";

// True when `rel` — the result of `path.relative(root, target)` — escapes
export function isRelativeEscape(rel: string): boolean {
  return rel === ".." || rel.startsWith("..") || isAbsolute(rel) || win32.isAbsolute(rel);
}

// True when `target` (resolved against `root`) names a path outside `root`.
export function isPathOutsideRoot(root: string, target: string): boolean {
  const absRoot = resolve(root);
  return isRelativeEscape(relative(absRoot, resolve(absRoot, target)));
}

// True when a raw user-supplied path fragment can never name a file inside the
export function isUnsafePathFragment(raw: string): boolean {
  return (
    raw === ".." ||
    raw.startsWith("..") ||
    raw.startsWith(":") ||
    raw.includes("\u0000") ||
    win32.isAbsolute(raw) ||
    /^[A-Za-z]:/.test(raw)
  );
}

export type RealpathVerdict = "inside" | "escape" | "unknown";

// Classify whether the existing `target` resolves through symlinks to
export function classifyRealpath(root: string, target: string): RealpathVerdict {
  try {
    const realRoot = realpathSync(resolve(root));
    const realTarget = realpathSync(resolve(root, target));
    return isRelativeEscape(relative(realRoot, realTarget)) ? "escape" : "inside";
  } catch (err) {
    logger.debug({ err, root, target }, "realpath confinement check unresolved; failing closed");
    return "unknown";
  }
}
