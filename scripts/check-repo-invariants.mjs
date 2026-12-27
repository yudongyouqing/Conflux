#!/usr/bin/env node
/**
 * Repository architectural & hygiene invariants enforced automatically in CI:
 * 1. No GitHub issue or PR numbers (#123, PR #45, issue #12) inside source/config comments.
 * 2. No local `.superpowers/` prototypes or stray temp/test-loader/browser/crash artifacts in git.
 * 3. Root `AGENTS.md` and `CLAUDE.md` remain present in parallel.
 * 4. Tauri commands ↔ permissions ↔ capabilities stay bidirectionally aligned: every
 *    `#[tauri::command]` is registered in `generate_handler!`, permitted in
 *    `permissions/conflux-commands.json`, and granted to the local-server origins in
 *    `capabilities/default.json` (Tauri v2.13+ ACL) — with no dead entries in any direction.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_DIRS = [
  "apps/server/src",
  "apps/web/src",
  "packages/shared/src",
];
const EXTRA_CONFIG_FILES = [
  "apps/web/tailwind.config.js",
];
const TAURI_SRC_DIR = "apps/desktop-tauri/src-tauri/src";
const TAURI_PERMISSIONS_FILE = "apps/desktop-tauri/src-tauri/permissions/conflux-commands.json";
const TAURI_CAPABILITIES_FILE = "apps/desktop-tauri/src-tauri/capabilities/default.json";
const TAURI_LOCAL_REMOTE_URLS = ["http://127.0.0.1:*", "http://localhost:*"];

// Tokenize strings and comments so URLs or string literals (e.g. "https://.../#123") are ignored.
const TOKEN_RE =
  /"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;
// Matches `#123`, `PR #45`, `issue #12` in comments while ignoring CSS hex colors (#fff, #18181B).
const ISSUE_REF_RE = /(?:^|[\s(（,，:：])(?:(?:PR|pull|issue|issues|fixes|closes)\s*)?#(\d{2,5})\b/gi;

// Stray temp/build/browser/crash artifacts that must never be tracked or left unignored in the repo.
const STRAY_ARTIFACT_PATTERNS = [
  { re: /(?:^|\/)\.superpowers(?:\/|$)/i, reason: "local prototype directory must not be tracked" },
  { re: /(?:^|\/)\.[^/]*(?:test-loader|test-build)[^/]*(?:\/|$)/i, reason: "temporary test build/loader artifact must be removed" },
  { re: /(?:^|\/)\.[^/]*-browser(?:\/|$)/i, reason: "temporary browser profile directory must be removed" },
  { re: /\.(?:dmp|tmp)$/i, reason: "crash dump or temporary file must not be kept in the repository" },
];

export function findIssueRefsInComments(text, rel) {
  const violations = [];
  for (const tm of text.matchAll(TOKEN_RE)) {
    const token = tm[0];
    if (!token.startsWith("//") && !token.startsWith("/*")) continue;
    for (const ref of token.matchAll(ISSUE_REF_RE)) {
      const fullToken = `#${ref[1]}`;
      // Skip 3- or 6-digit hex color literals preceded by a color context (e.g. #000000, #333)
      if (/^#(?:[0-9]{3}|[0-9]{6})$/.test(fullToken) && /color|hex|bg|rgb|theme|palette/i.test(token)) {
        continue;
      }
      const line = text.slice(0, tm.index).split(/\r?\n/).length;
      violations.push(
        `${rel}:${line}: comment references GitHub issue/PR "${fullToken}" — explain why directly in prose; keep ticket numbers in commit/PR descriptions`,
      );
    }
  }
  return violations;
}

export function findStrayArtifacts(paths) {
  const violations = [];
  for (const raw of paths) {
    const normalized = raw.replace(/\\/g, "/").trim();
    if (!normalized) continue;
    for (const { re, reason } of STRAY_ARTIFACT_PATTERNS) {
      if (re.test(normalized)) {
        violations.push(`${normalized}: ${reason}`);
        break;
      }
    }
  }
  return violations;
}

// `#[tauri::command]` followed by optional pub/async modifiers and the fn name.
const TAURI_COMMAND_FN_RE = /#\[tauri::command\]\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/g;
// `tauri::generate_handler![a, path::b, ...]` — entries may carry module paths.
const GENERATE_HANDLER_RE = /generate_handler!\s*\[([^\]]*)\]/g;

export function extractTauriCommandFns(source) {
  const names = new Set();
  for (const match of source.matchAll(TAURI_COMMAND_FN_RE)) {
    names.add(match[1]);
  }
  return names;
}

export function extractGenerateHandlerEntries(source) {
  const names = new Set();
  for (const match of source.matchAll(GENERATE_HANDLER_RE)) {
    for (const raw of match[1].split(/[\s,]+/)) {
      const token = raw.trim();
      if (!token) continue;
      // `updater::updater_check` registers the last path segment.
      names.add(token.split("::").pop());
    }
  }
  return names;
}

/**
 * Enforce the bidirectional Tauri ACL invariant across the desktop shell:
 * `#[tauri::command]` fns ⇔ `generate_handler!` entries ⇔ permission allow
 * list, plus the capability grant for the local-server origins.
 */
export function checkTauriCommandAcl({ rustSources, permissions, capabilities }) {
  const violations = [];
  const commandFns = new Set();
  const handlerEntries = new Set();
  for (const source of rustSources) {
    for (const name of extractTauriCommandFns(source)) commandFns.add(name);
    for (const name of extractGenerateHandlerEntries(source)) handlerEntries.add(name);
  }

  const permissionBlocks = Array.isArray(permissions?.permission) ? permissions.permission : [];
  const allowedCommands = new Set(
    permissionBlocks.flatMap((block) =>
      Array.isArray(block?.commands?.allow) ? block.commands.allow.map(String) : [],
    ),
  );

  for (const name of commandFns) {
    if (!handlerEntries.has(name)) {
      violations.push(
        `apps/desktop-tauri/src-tauri/src: #[tauri::command] fn ${name} is not registered in tauri::generate_handler! — the command would be unreachable`,
      );
    }
    if (!allowedCommands.has(name)) {
      violations.push(
        `apps/desktop-tauri/src-tauri/src: #[tauri::command] fn ${name} is missing from permissions/conflux-commands.json allow-conflux-commands (Tauri v2.13+ rejects it from local-server origins in release builds)`,
      );
    }
  }
  for (const name of handlerEntries) {
    if (!commandFns.has(name)) {
      violations.push(
        `apps/desktop-tauri/src-tauri/src: generate_handler! entry ${name} has no matching #[tauri::command] fn`,
      );
    }
    if (!allowedCommands.has(name)) {
      violations.push(
        `apps/desktop-tauri/src-tauri/src: generate_handler! entry ${name} is missing from permissions/conflux-commands.json allow-conflux-commands`,
      );
    }
  }
  for (const name of allowedCommands) {
    if (!commandFns.has(name)) {
      violations.push(
        `apps/desktop-tauri/src-tauri/permissions/conflux-commands.json: allowed command ${name} matches no #[tauri::command] fn (dead ACL entry)`,
      );
    }
  }

  const grantedPermissions = capabilities?.permissions;
  if (!Array.isArray(grantedPermissions) || !grantedPermissions.includes("allow-conflux-commands")) {
    violations.push(
      "apps/desktop-tauri/src-tauri/capabilities/default.json: must grant allow-conflux-commands so the local-server WebView may invoke the bridge commands",
    );
  }
  const remoteUrls = Array.isArray(capabilities?.remote?.urls) ? capabilities.remote.urls : [];
  for (const required of TAURI_LOCAL_REMOTE_URLS) {
    if (!remoteUrls.includes(required)) {
      violations.push(
        `apps/desktop-tauri/src-tauri/capabilities/default.json: remote.urls must include ${required} for the local Conflux server origin`,
      );
    }
  }
  return violations;
}

function walkFiles(dir, { skipDirs, extension }, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (skipDirs.includes(name)) continue;
      walkFiles(p, { skipDirs, extension }, out);
    } else if (extension.test(name)) {
      out.push(p);
    }
  }
  return out;
}

function walkSourceFiles(dir, out = []) {
  return walkFiles(
    dir,
    { skipDirs: ["test", "dist", "node_modules"], extension: /\.(tsx?)$/ },
    out,
  );
}

function runCli() {
  const violations = [];
  for (const sub of SOURCE_DIRS) {
    for (const file of walkSourceFiles(join(ROOT, sub))) {
      const rel = file.slice(ROOT.length).replace(/\\/g, "/");
      violations.push(...findIssueRefsInComments(readFileSync(file, "utf8"), rel));
    }
  }
  for (const rel of EXTRA_CONFIG_FILES) {
    const full = join(ROOT, rel);
    if (existsSync(full)) {
      violations.push(...findIssueRefsInComments(readFileSync(full, "utf8"), rel));
    }
  }

  if (existsSync(join(ROOT, "AGENTS.md")) !== existsSync(join(ROOT, "CLAUDE.md"))) {
    violations.push("AGENTS.md and CLAUDE.md must be maintained in parallel (English/Chinese)");
  }

  // Tauri command ↔ permission ↔ capability alignment (skipped gracefully
  // when the desktop shell is absent, e.g. partial checkouts).
  const tauriSrcRoot = join(ROOT, TAURI_SRC_DIR);
  const permissionsFile = join(ROOT, TAURI_PERMISSIONS_FILE);
  const capabilitiesFile = join(ROOT, TAURI_CAPABILITIES_FILE);
  if (existsSync(tauriSrcRoot) || existsSync(permissionsFile) || existsSync(capabilitiesFile)) {
    const rustFiles = walkFiles(tauriSrcRoot, { skipDirs: ["target", "gen"], extension: /\.rs$/ });
    violations.push(
      ...checkTauriCommandAcl({
        rustSources: rustFiles.map((file) => readFileSync(file, "utf8")),
        permissions: existsSync(permissionsFile)
          ? JSON.parse(readFileSync(permissionsFile, "utf8"))
          : undefined,
        capabilities: existsSync(capabilitiesFile)
          ? JSON.parse(readFileSync(capabilitiesFile, "utf8"))
          : undefined,
      }),
    );
  }

  try {
    const trackedAndUntracked = execFileSync(
      "git",
      ["-C", ROOT, "ls-files", "--cached", "--others", "--exclude-standard"],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    ).split(/\r?\n/);
    violations.push(...findStrayArtifacts(trackedAndUntracked));
  } catch {
    // Non-git environment (e.g. tarball build): skip git ls-files check.
  }

  if (violations.length) {
    console.error(`check-repo-invariants: ${violations.length} violation(s)`);
    for (const v of violations) console.error("  " + v);
    process.exit(1);
  }
  console.log("check-repo-invariants: clean");
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const a = resolve(fileURLToPath(import.meta.url));
  const b = resolve(process.argv[1]);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMainModule()) {
  runCli();
}
