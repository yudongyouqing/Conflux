#!/usr/bin/env node
/**
 * Repository architectural & hygiene invariants enforced automatically in CI:
 * 1. No GitHub issue or PR numbers (#123, PR #45, issue #12) inside source/config comments.
 * 2. No local `.superpowers/` prototypes or stray temp/test-loader/browser/crash artifacts in git.
 * 3. Root `AGENTS.md` and `CLAUDE.md` remain present in parallel.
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

function walkSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === "test" || name === "dist" || name === "node_modules") continue;
      walkSourceFiles(p, out);
    } else if (/\.(tsx?)$/.test(name)) {
      out.push(p);
    }
  }
  return out;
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
