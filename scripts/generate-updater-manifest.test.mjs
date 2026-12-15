import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildManifest,
  collectUpdaterArtifacts,
  detectDarwinPlatform,
  main,
  missingRequiredPlatforms,
  normalizeRepo,
  normalizeVersion,
  parseArgs,
  releaseAssetUrl,
} from "./generate-updater-manifest.mjs";

const SIG = "dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZQo=";

function makeArtifactDir(structure) {
  const dir = mkdtempSync(join(tmpdir(), "conflux-updater-manifest-"));
  for (const [rel, content] of Object.entries(structure)) {
    const file = join(dir, rel);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  }
  return dir;
}

test("parseArgs reads manifest options and flags", () => {
  const opts = parseArgs([
    "--version", "0.6.0",
    "--repo", "yudongyouqing/Conflux",
    "--tag", "v0.6.0",
    "--dir", "release",
    "--out", "release/latest.json",
    "--notes", "修复若干问题",
    "--pub-date", "2026-01-02T03:04:05Z",
    "--require-platforms",
  ]);
  assert.equal(opts.version, "0.6.0");
  assert.equal(opts.repo, "yudongyouqing/Conflux");
  assert.equal(opts.tag, "v0.6.0");
  assert.equal(opts.requirePlatforms, true);
  assert.equal(opts.allowEmpty, false);
  assert.throws(() => parseArgs(["--bogus"]), /unknown argument/);
});

test("versions and repos are normalized", () => {
  assert.equal(normalizeVersion("v1.2.3"), "1.2.3");
  assert.equal(normalizeVersion("1.2.3"), "1.2.3");
  assert.equal(normalizeRepo("https://github.com/a/b.git"), "a/b");
  assert.equal(normalizeRepo("a/b/"), "a/b");
});

test("darwin platform detection prefers filename arch and falls back to aarch64", () => {
  assert.equal(detectDarwinPlatform("Conflux_aarch64.app.tar.gz"), "darwin-aarch64");
  assert.equal(detectDarwinPlatform("Conflux_arm64.app.tar.gz"), "darwin-aarch64");
  assert.equal(detectDarwinPlatform("Conflux_x64.app.tar.gz"), "darwin-x86_64");
  assert.equal(detectDarwinPlatform("Conflux.app.tar.gz"), "darwin-aarch64");
});

test("collectUpdaterArtifacts maps signed installers to Tauri platform keys", () => {
  const dir = makeArtifactDir({
    "nsis/Conflux_0.6.0_x64-setup.exe": "bin",
    "nsis/Conflux_0.6.0_x64-setup.exe.sig": `${SIG}\n`,
    "msi/Conflux_0.6.0_x64_en-US.msi": "bin",
    "msi/Conflux_0.6.0_x64_en-US.msi.sig": `${SIG}\n`,
    "macos/Conflux_aarch64.app.tar.gz": "bin",
    "macos/Conflux_aarch64.app.tar.gz.sig": `${SIG}\n`,
    "appimage/conflux_0.6.0_amd64.AppImage": "bin",
    "appimage/conflux_0.6.0_amd64.AppImage.sig": `${SIG}\n`,
    "dmg/Conflux_0.6.0_aarch64.dmg": "bin",
  });
  const platforms = collectUpdaterArtifacts(dir, {
    repo: "yudongyouqing/Conflux",
    tag: "v0.6.0",
  });

  // NSIS setup wins over MSI for windows-x86_64.
  assert.deepEqual(Object.keys(platforms).sort(), [
    "darwin-aarch64",
    "linux-x86_64",
    "windows-x86_64",
  ]);
  assert.equal(
    platforms["windows-x86_64"].url,
    "https://github.com/yudongyouqing/Conflux/releases/download/v0.6.0/Conflux_0.6.0_x64-setup.exe",
  );
  // Signatures are trimmed before embedding.
  assert.equal(platforms["windows-x86_64"].signature, SIG.trim());
  assert.match(platforms["darwin-aarch64"].url, /\.app\.tar\.gz$/);
  assert.match(platforms["linux-x86_64"].url, /\.AppImage$/);

  rmSync(dir, { recursive: true, force: true });
});

test("artifacts without a non-empty .sig sidecar are skipped", () => {
  const dir = makeArtifactDir({
    "nsis/Conflux_0.6.0_x64-setup.exe": "bin",
    "nsis/Conflux_0.6.0_x64-setup.exe.sig": "   \n",
    "appimage/conflux_0.6.0_amd64.AppImage": "bin",
    "dmg/Conflux_0.6.0_aarch64.dmg": "bin",
  });
  const platforms = collectUpdaterArtifacts(dir, {
    repo: "a/b",
    tag: "v0.6.0",
  });
  assert.deepEqual(platforms, {});
  assert.deepEqual(missingRequiredPlatforms(platforms), [
    "windows-x86_64",
    "darwin-*",
    "linux-x86_64",
  ]);
  rmSync(dir, { recursive: true, force: true });
});

test("buildManifest emits sorted deterministic Tauri v2 latest.json", () => {
  const manifest = buildManifest({
    version: "v0.6.0",
    notes: "hello",
    pubDate: "2026-01-02T03:04:05Z",
    platforms: {
      "linux-x86_64": { signature: "s", url: releaseAssetUrl("a/b", "v0.6.0", "c.AppImage") },
      "windows-x86_64": { signature: "s", url: releaseAssetUrl("a/b", "v0.6.0", "c-setup.exe") },
    },
  });
  assert.equal(manifest.version, "0.6.0");
  assert.equal(manifest.notes, "hello");
  assert.equal(manifest.pub_date, "2026-01-02T03:04:05Z");
  assert.deepEqual(Object.keys(manifest.platforms), ["linux-x86_64", "windows-x86_64"]);
});

test("main writes latest.json and fails fast on missing required platforms", () => {
  const dir = makeArtifactDir({
    "nsis/Conflux_0.6.0_x64-setup.exe": "bin",
    "nsis/Conflux_0.6.0_x64-setup.exe.sig": `${SIG}\n`,
  });
  const out = join(dir, "latest.json");

  // Missing darwin + linux platforms trip --require-platforms.
  assert.throws(
    () =>
      main([
        "--version", "0.6.0",
        "--repo", "yudongyouqing/Conflux",
        "--tag", "v0.6.0",
        "--dir", dir,
        "--out", out,
        "--require-platforms",
      ]),
    /missing signed artifacts for: darwin-\*, linux-x86_64/,
  );
  assert.equal(existsSync(out), false, "failed run must not write partial output");

  // Without --require-platforms the manifest includes whatever is signed.
  main([
    "--version", "0.6.0",
    "--repo", "yudongyouqing/Conflux",
    "--tag", "v0.6.0",
    "--dir", dir,
    "--out", out,
    "--pub-date", "2026-01-02T03:04:05Z",
  ]);
  const manifest = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(Object.keys(manifest.platforms), ["windows-x86_64"]);
  assert.equal(manifest.pub_date, "2026-01-02T03:04:05Z");

  rmSync(dir, { recursive: true, force: true });
});

test("main allows empty platforms only with --allow-empty", () => {
  const dir = makeArtifactDir({ "dmg/Conflux_0.6.0.dmg": "bin" });
  const out = join(dir, "latest.json");

  assert.throws(
    () =>
      main([
        "--version", "0.6.0", "--repo", "a/b", "--tag", "v0.6.0",
        "--dir", dir, "--out", out,
      ]),
    /no signed updater artifacts/,
  );

  main([
    "--version", "0.6.0", "--repo", "a/b", "--tag", "v0.6.0",
    "--dir", dir, "--out", out, "--allow-empty",
  ]);
  const manifest = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(manifest.platforms, {});

  rmSync(dir, { recursive: true, force: true });
});

test("CLI entry writes a manifest from a full three-platform artifact tree", () => {
  const dir = makeArtifactDir({
    "nsis/Conflux_0.7.0_x64-setup.exe": "bin",
    "nsis/Conflux_0.7.0_x64-setup.exe.sig": `${SIG}\n`,
    "macos/Conflux.app.tar.gz": "bin",
    "macos/Conflux.app.tar.gz.sig": `${SIG}\n`,
    "appimage/conflux_0.7.0_amd64.AppImage": "bin",
    "appimage/conflux_0.7.0_amd64.AppImage.sig": `${SIG}\n`,
  });
  const out = join(dir, "latest.json");
  execFileSync(
    process.execPath,
    [
      "scripts/generate-updater-manifest.mjs",
      "--version", "0.7.0",
      "--repo", "yudongyouqing/Conflux",
      "--tag", "v0.7.0",
      "--dir", dir,
      "--out", out,
      "--notes", "stable",
      "--pub-date", "2026-02-03T00:00:00Z",
      "--require-platforms",
    ],
    { cwd: join(import.meta.dirname, ".."), encoding: "utf8" },
  );
  const manifest = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(manifest.version, "0.7.0");
  assert.deepEqual(Object.keys(manifest.platforms), [
    "darwin-aarch64",
    "linux-x86_64",
    "windows-x86_64",
  ]);

  rmSync(dir, { recursive: true, force: true });
});
