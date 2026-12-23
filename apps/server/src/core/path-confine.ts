import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, win32 } from "node:path";
import { logger } from "../log.js";

/**
 * True when `rel` — the result of `path.relative(root, target)` — escapes
 * `root`.
 *
 * Besides parent traversal (`..`), this rejects every absolute form on every
 * host. The absolute checks are load-bearing on Windows:
 * `path.relative("C:\\repo", "D:\\secret.txt")` returns `"D:\\secret.txt"` —
 * an absolute cross-drive path that does NOT start with `..`, so a bare
 * `startsWith("..")` check lets it slip through. The win32 flavor is also
 * checked so Windows-style paths (`D:\x`, `\\?\D:\x`) are rejected even on
 * POSIX hosts, where they would otherwise look like plain relative names.
 * Names merely starting with `..` (e.g. `..config`) are rejected too — the
 * conservative side of the pre-existing behavior of every call site.
 */
export function isRelativeEscape(rel: string): boolean {
  return rel === ".." || rel.startsWith("..") || isAbsolute(rel) || win32.isAbsolute(rel);
}

/** True when `target` (resolved against `root`) names a path outside `root`. */
export function isPathOutsideRoot(root: string, target: string): boolean {
  const absRoot = resolve(root);
  return isRelativeEscape(relative(absRoot, resolve(absRoot, target)));
}

/**
 * True when a raw user-supplied path fragment can never name a file inside the
 * workspace: absolute on either platform (`/x`, `\x`, `C:\x`, `\\?\D:\x`,
 * drive-relative `C:x`), parent traversal (`..`, `../x`), null bytes, or a
 * leading `:` — every consumer feeds these fragments to Git as pathspecs,
 * where a leading `:` is pathspec magic (e.g. `:(exclude)…`) rather than a
 * literal name. Checked before the fragment is ever resolved against a
 * workspace root, so Windows-style paths are refused even on POSIX hosts
 * where `resolve()` would fold them into innocent repo-relative filenames.
 */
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

/**
 * Classify whether the existing `target` resolves through symlinks to
 * somewhere outside the real `root`. `"escape"` means a verified out-of-root
 * symlink; `"unknown"` means the realpaths could not be resolved at all
 * (I/O error, delete race, network drive hiccup) — NOT a verified escape, so
 * callers choose how to fail closed for their context instead of silently
 * conflating the two. Note the intentional policy difference from
 * workspace-tools' `resolveInsideWorkspace`, which falls back to the lexical
 * root when the root itself cannot be realpath'd so workspace file reads keep
 * working; here, unverifiable means no file bytes are served.
 */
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
