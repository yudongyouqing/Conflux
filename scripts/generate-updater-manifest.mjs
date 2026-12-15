#!/usr/bin/env node
/**
 * Deterministic Tauri v2 updater manifest generator (zero external deps).
 *
 * Recursively scans a directory of downloaded release artifacts for updater
 * bundles plus their minisign `.sig` sidecar files and emits the stable-channel
 * `latest.json` consumed by the desktop auto-updater:
 *
 *   - Windows NSIS `*.exe` (+ `.exe.sig`)          -> windows-x86_64 (NSIS wins over .msi)
 *   - macOS      `*.app.tar.gz` (+ `.app.tar.gz.sig`) -> darwin-aarch64 | darwin-x86_64
 *   - Linux      `*.AppImage` (+ `.AppImage.sig`)  -> linux-x86_64
 *
 * Usage:
 *   node scripts/generate-updater-manifest.mjs \
 *     --version 0.6.0 --repo owner/name --tag v0.6.0 \
 *     --dir release --out release/latest.json \
 *     [--notes "Release notes"] [--pub-date 2026-01-01T00:00:00Z] \
 *     [--require-platforms] [--allow-empty]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_PLATFORM_KEYS = ["windows-x86_64", "darwin", "linux-x86_64"];

export function parseArgs(argv) {
  const opts = {
    version: null,
    repo: null,
    tag: null,
    dir: null,
    out: null,
    notes: "",
    pubDate: null,
    requirePlatforms: false,
    allowEmpty: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "--version":
        opts.version = argv[++i];
        break;
      case "--repo":
        opts.repo = argv[++i];
        break;
      case "--tag":
        opts.tag = argv[++i];
        break;
      case "--dir":
        opts.dir = argv[++i];
        break;
      case "--out":
        opts.out = argv[++i];
        break;
      case "--notes":
        opts.notes = argv[++i] ?? "";
        break;
      case "--pub-date":
        opts.pubDate = argv[++i];
        break;
      case "--require-platforms":
        opts.requirePlatforms = true;
        break;
      case "--allow-empty":
        opts.allowEmpty = true;
        break;
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

export function normalizeVersion(raw) {
  return String(raw ?? "").trim().replace(/^v/, "");
}

export function normalizeRepo(raw) {
  const repo = String(raw ?? "").trim().replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  return repo.replace(/\/+$/, "");
}

export function releaseAssetUrl(repo, tag, filename) {
  return `https://github.com/${repo}/releases/download/${tag}/${encodeURIComponent(filename)}`;
}

/** Map a macOS updater archive filename to its Tauri platform key. */
export function detectDarwinPlatform(filename) {
  const lower = filename.toLowerCase();
  if (/(^|[^a-z0-9])(amd64|x86_64|x64)([^a-z0-9]|$)/.test(lower)) return "darwin-x86_64";
  // macos-latest runners are ARM64; unknown arch falls back to aarch64.
  return "darwin-aarch64";
}

function walkFiles(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkFiles(p, out);
    else if (st.isFile()) out.push(p);
  }
  return out;
}

/**
 * Scan `<dir>` recursively and classify signed updater artifacts into the
 * Tauri v2 platform keys. Returns a plain object keyed by platform with
 * `{ url, signature }`; deterministic (sorted walk, NSIS preferred over MSI).
 */
export function collectUpdaterArtifacts(dir, { repo, tag }) {
  if (!existsSync(dir)) {
    throw new Error(`artifacts directory does not exist: ${dir}`);
  }
  const files = walkFiles(dir);
  const platforms = {};
  const candidates = [];

  for (const file of files) {
    const basename = file.split(/[\\/]/).pop();
    const lower = basename.toLowerCase();
    if (lower.endsWith(".sig")) continue;

    let platform = null;
    let priority = 0;
    if (lower.endsWith(".exe")) {
      platform = "windows-x86_64";
      priority = lower.includes("setup") ? 3 : 2; // NSIS setup preferred
    } else if (lower.endsWith(".msi")) {
      platform = "windows-x86_64";
      priority = 1;
    } else if (lower.endsWith(".app.tar.gz")) {
      platform = detectDarwinPlatform(basename);
      priority = 2;
    } else if (lower.endsWith(".appimage")) {
      platform = "linux-x86_64";
      priority = 2;
    }
    if (!platform) continue;

    const sigPath = `${file}.sig`;
    if (!existsSync(sigPath)) continue;
    const signature = readFileSync(sigPath, "utf8").trim();
    if (!signature) continue;

    candidates.push({ platform, priority, basename, signature });
  }

  candidates.sort((a, b) => b.priority - a.priority || a.basename.localeCompare(b.basename));
  for (const candidate of candidates) {
    if (platforms[candidate.platform]) continue;
    platforms[candidate.platform] = {
      signature: candidate.signature,
      url: releaseAssetUrl(repo, tag, candidate.basename),
    };
  }
  return platforms;
}

export function missingRequiredPlatforms(platforms) {
  const keys = Object.keys(platforms);
  const missing = [];
  if (!keys.includes("windows-x86_64")) missing.push("windows-x86_64");
  if (!keys.some((k) => k.startsWith("darwin-"))) missing.push("darwin-*");
  if (!keys.includes("linux-x86_64")) missing.push("linux-x86_64");
  return missing;
}

export function buildManifest({ version, notes, pubDate, platforms }) {
  const manifest = {
    version: normalizeVersion(version),
    notes: String(notes ?? ""),
    pub_date: pubDate ?? new Date().toISOString(),
    platforms: {},
  };
  for (const key of Object.keys(platforms).sort()) {
    manifest.platforms[key] = platforms[key];
  }
  return manifest;
}

function fail(message) {
  throw new Error(`generate-updater-manifest: ${message}`);
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const a = fileURLToPath(import.meta.url);
  const b = process.argv[1];
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function main(argv) {
  const opts = parseArgs(argv);
  for (const [key, value] of [
    ["--version", opts.version],
    ["--repo", opts.repo],
    ["--tag", opts.tag],
    ["--dir", opts.dir],
    ["--out", opts.out],
  ]) {
    if (!value) fail(`missing required argument ${key}`);
  }

  const repo = normalizeRepo(opts.repo);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) fail(`invalid --repo (expected owner/name): ${repo}`);

  const platforms = collectUpdaterArtifacts(opts.dir, { repo, tag: opts.tag });
  const platformKeys = Object.keys(platforms);

  if (platformKeys.length === 0) {
    if (!opts.allowEmpty) {
      fail(
        `no signed updater artifacts (.sig) found under ${opts.dir}; pass --allow-empty for unsigned dev builds`,
      );
    }
    console.warn("generate-updater-manifest: warning — no signed artifacts, writing empty platforms");
  }

  if (opts.requirePlatforms) {
    const missing = missingRequiredPlatforms(platforms);
    if (missing.length > 0) {
      fail(`--require-platforms: missing signed artifacts for: ${missing.join(", ")}`);
    }
  }

  const manifest = buildManifest({
    version: opts.version,
    notes: opts.notes,
    pubDate: opts.pubDate,
    platforms,
  });

  const outDir = dirname(opts.out);
  if (outDir && outDir !== "." && !existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  writeFileSync(opts.out, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(
    `generate-updater-manifest: wrote ${opts.out} (v${manifest.version}, platforms: ${
      platformKeys.sort().join(", ") || "(none)"
    })`,
  );
  return manifest;
}

if (isMainModule()) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
