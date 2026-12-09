#!/usr/bin/env node
/**
 * Idempotently install or uninstall the local Git `post-merge` hook that
 * refreshes the local Conflux desktop installation whenever `dev` or `main`
 * is merged/pulled.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const HOOK_START_MARKER = "# >>> conflux-post-merge-refresh >>>";
export const HOOK_END_MARKER = "# <<< conflux-post-merge-refresh <<<";

export function buildPostMergeBlock() {
  return [
    HOOK_START_MARKER,
    'if [ "${CONFLUX_SKIP_POST_MERGE_REFRESH:-0}" != "1" ]; then',
    '  CONFLUX_REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"',
    '  if [ -f "$CONFLUX_REPO_ROOT/scripts/refresh-local-desktop.mjs" ]; then',
    '    node "$CONFLUX_REPO_ROOT/scripts/refresh-local-desktop.mjs" --from-hook || {',
    '      echo "[conflux post-merge] warning: local desktop refresh failed; run npm run refresh:desktop manually." >&2',
    "    }",
    "  fi",
    "fi",
    HOOK_END_MARKER,
  ].join("\n");
}

export function mergeHookContent(existingContent, { uninstall = false } = {}) {
  const normalized = String(existingContent ?? "").replace(/\r\n/g, "\n");
  const startIdx = normalized.indexOf(HOOK_START_MARKER);
  const endIdx = normalized.indexOf(HOOK_END_MARKER);

  let stripped = normalized;
  if (startIdx !== -1 && endIdx !== -1 && endIdx >= startIdx) {
    const before = normalized.slice(0, startIdx).replace(/\n+$/, "");
    const after = normalized.slice(endIdx + HOOK_END_MARKER.length).replace(/^\n+/, "");
    stripped = [before, after].filter(Boolean).join("\n\n");
  }

  if (uninstall) {
    return stripped ? `${stripped.trimEnd()}\n` : "";
  }

  const block = buildPostMergeBlock();
  if (!stripped.trim()) {
    return `#!/bin/sh\n\n${block}\n`;
  }
  const hasShebang = stripped.startsWith("#!");
  const base = hasShebang ? stripped.trimEnd() : `#!/bin/sh\n\n${stripped.trimEnd()}`;
  return `${base}\n\n${block}\n`;
}

function resolveGitHooksDir(repoRoot) {
  const gitCommonDir = execFileSync("git", ["-C", repoRoot, "rev-parse", "--git-common-dir"], {
    encoding: "utf8",
  }).trim();
  const absGitDir = resolve(repoRoot, gitCommonDir);
  return join(absGitDir, "hooks");
}

export function installPostMergeHook({
  repoRoot = DEFAULT_REPO_ROOT,
  hooksDir = null,
  uninstall = false,
} = {}) {
  const targetHooksDir = hooksDir ?? resolveGitHooksDir(repoRoot);
  mkdirSync(targetHooksDir, { recursive: true });
  const hookPath = join(targetHooksDir, "post-merge");
  const existing = existsSync(hookPath) ? readFileSync(hookPath, "utf8") : "";
  const next = mergeHookContent(existing, { uninstall });

  writeFileSync(hookPath, next, "utf8");
  try {
    chmodSync(hookPath, 0o755);
  } catch {
    // chmod is best-effort on Windows filesystems.
  }
  return { hookPath, uninstalled: uninstall };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const uninstall = process.argv.includes("--uninstall");
  const result = installPostMergeHook({ uninstall });
  console.log(
    uninstall
      ? `[hooks] removed Conflux post-merge block from ${result.hookPath}`
      : `[hooks] installed Conflux post-merge refresh hook -> ${result.hookPath}`,
  );
}
