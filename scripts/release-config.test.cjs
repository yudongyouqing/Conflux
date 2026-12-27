const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");

const ROOT = path.resolve(__dirname, "..");

function read(relativePath) {
  return fs.readFileSync(path.join(ROOT, relativePath), "utf8");
}

test("all workspace versions, lockfile entries, and Tauri manifests match the release version", () => {
  const expected = JSON.parse(read("package.json")).version;
  const lock = JSON.parse(read("package-lock.json"));
  assert.equal(lock.version, expected);
  for (const workspace of ["", "apps/server", "apps/web", "apps/desktop-tauri", "packages/shared"]) {
    const manifest = JSON.parse(read(workspace ? `${workspace}/package.json` : "package.json"));
    assert.equal(manifest.version, expected, `${workspace || "root"} manifest version`);
    assert.equal(lock.packages[workspace].version, expected, `${workspace || "root"} lockfile version`);
  }
  const tauriConf = JSON.parse(read("apps/desktop-tauri/src-tauri/tauri.conf.json"));
  assert.equal(tauriConf.version, expected, "tauri.conf.json version");
  const cargoToml = read("apps/desktop-tauri/src-tauri/Cargo.toml");
  assert.match(cargoToml, new RegExp(`^version\\s*=\\s*"${expected.replaceAll(".", "\\.")}"`, "m"));
});

test("CI runs server tests, builds, Tauri desktop tests, and secret scan", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /npm test -w apps\/server/);
  assert.match(ci, /npm run build/);
  assert.match(ci, /desktop-tests:/);
  assert.match(ci, /dtolnay\/rust-toolchain@stable/);
  assert.match(ci, /npm run test:desktop/);
  assert.match(ci, /npm run lint/);
  assert.match(ci, /node --test scripts\/release-config\.test\.cjs/);
  assert.match(ci, /npm run check:tokens/);
  assert.match(ci, /check:secrets/);
  assert.match(ci, /npm run test:perf:server/);
  assert.match(ci, /node scripts\/performance\/server-database\.cjs/);
  assert.match(ci, /server-database-performance/);
  assert.match(ci, /ubuntu-latest/);
  assert.match(ci, /windows-latest/);
  assert.match(ci, /macos-latest/);
});

test("release workflow stages server resources, builds Tauri bundles, and publishes from version tags", () => {
  const release = read(".github/workflows/release.yml");
  assert.match(release, /tags:\s*[\r\n]+\s+- ['"]?v\*/);
  assert.match(release, /windows-latest/);
  assert.match(release, /macos-latest/);
  assert.match(release, /ubuntu-22\.04/);
  assert.match(release, /npm run stage:server -w apps\/desktop-tauri/);
  assert.match(release, /resolve-bundle-config\.mjs/);
  assert.match(release, /@tauri-apps\/cli/);
  assert.match(release, /tauri\.bundle\.conf\.json/);
  assert.doesNotMatch(release, /bundle\/msi\/\*\.msi/, "Windows calendar versions skip WiX MSI (minor > 255)");
  assert.ok(
    release.indexOf("npm run build") < release.indexOf("npm test -w apps/server"),
    "release workflow must build resources before server tests",
  );
  assert.match(release, /upload-artifact/);
  assert.match(release, /gh release create/);
  assert.match(release, /find release -type f/);
  assert.doesNotMatch(
    release,
    /gh release create[^\r\n]*release\/\*/,
    "publish must pass recursive files rather than top-level artifact subdirectories",
  );
  assert.match(
    release,
    /publish:[\s\S]*?uses: actions\/checkout@v\d+[\s\S]*?gh release create/,
    "publish job must provide repository context for gh",
  );
  assert.match(release, /GH_TOKEN/);
});

test("root scripts expose reproducible CI and Tauri desktop packaging commands", () => {
  const packageJson = JSON.parse(read("package.json"));
  assert.match(packageJson.scripts["ci:test"], /npm test -w apps\/server/);
  assert.match(packageJson.scripts["ci:build"], /npm run build/);
  assert.match(packageJson.scripts["test:desktop"], /apps\/desktop-tauri/);
  assert.match(packageJson.scripts["package:desktop"], /tauri\.bundle\.conf\.json/);
  assert.match(
    packageJson.scripts["ci:test"],
    /scripts\/generate-updater-manifest\.test\.mjs/,
    "ci:test must run the updater manifest generator tests",
  );
});

test("desktop updater plugin is configured with pubkey, endpoint, and passive Windows install", () => {
  const conf = JSON.parse(read("apps/desktop-tauri/src-tauri/tauri.conf.json"));
  const updater = conf.plugins.updater;
  assert.ok(updater, "plugins.updater must exist");
  assert.match(updater.pubkey, /^dW50cnVzdGVkIGNvbW1lbnQ6/, "minisign public key");
  assert.deepEqual(updater.endpoints, [
    "https://github.com/yudongyouqing/Conflux/releases/latest/download/latest.json",
  ]);
  assert.equal(updater.windows.installMode, "passive");
  // The strict Webview CSP must stay localhost-only: Rust owns updater HTTP.
  assert.doesNotMatch(conf.app.security.csp, /github\.com/);
  assert.match(conf.app.security.csp, /connect-src 'self' http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
  assert.match(conf.app.security.csp, /media-src 'self' blob: http:\/\/127\.0\.0\.1:\* http:\/\/localhost:\*/);
});

test("updater artifacts are signed at bundle time and capabilities stay minimal", () => {
  const bundle = JSON.parse(read("apps/desktop-tauri/src-tauri/tauri.bundle.conf.json"));
  assert.equal(bundle.bundle.createUpdaterArtifacts, true);
  const caps = JSON.parse(read("apps/desktop-tauri/src-tauri/capabilities/default.json"));
  // The webview never imports @tauri-apps/plugin-process / plugin-updater
  // (everything goes through the Rust-mediated confluxDesktop commands), so
  // their default permissions must NOT be granted to remote origins.
  assert.ok(!caps.permissions.includes("updater:default"), "updater:default must stay ungranted");
  assert.ok(!caps.permissions.includes("process:default"), "process:default must stay ungranted");
  assert.ok(caps.permissions.includes("allow-conflux-commands"), "allow-conflux-commands app ACL permission");
  const appPerms = JSON.parse(read("apps/desktop-tauri/src-tauri/permissions/conflux-commands.json"));
  const allowed = appPerms.permission?.find((p) => p.identifier === "allow-conflux-commands")?.commands?.allow ?? [];
  for (const cmd of [
    "pick_directory",
    "show_window",
    "set_native_theme",
    "updater_get_status",
    "updater_check",
    "updater_download_and_install",
  ]) {
    assert.ok(allowed.includes(cmd), `allow-conflux-commands must include ${cmd}`);
  }
  const cargo = read("apps/desktop-tauri/src-tauri/Cargo.toml");
  assert.match(cargo, /tauri-plugin-updater\s*=\s*"2"/);
  assert.match(cargo, /tauri-plugin-process\s*=\s*"2"/);
  const libRs = read("apps/desktop-tauri/src-tauri/src/lib.rs");
  assert.match(libRs, /tauri_plugin_updater::Builder::new\(\)\.build\(\)/);
  assert.match(libRs, /tauri_plugin_process::init\(\)/);
  assert.match(libRs, /updater_get_status/);
  assert.match(libRs, /updater_check/);
  assert.match(libRs, /updater_download_and_install/);
});

test("release workflow signs updater artifacts and publishes latest.json", () => {
  const release = read(".github/workflows/release.yml");
  assert.match(release, /TAURI_SIGNING_PRIVATE_KEY: \$\{\{ secrets\.TAURI_SIGNING_PRIVATE_KEY \}\}/);
  assert.match(
    release,
    /TAURI_SIGNING_PRIVATE_KEY_PASSWORD: \$\{\{ secrets\.TAURI_SIGNING_PRIVATE_KEY_PASSWORD \}\}/,
  );
  assert.match(release, /nsis\/\*\.exe\.sig/);
  assert.match(release, /macos\/\*\.tar\.gz\.sig/);
  assert.match(release, /appimage\/\*\.AppImage\.sig/);
  // The publish job generates latest.json from the staged artifacts + sigs
  // before gh release create uploads them.
  assert.match(release, /node scripts\/generate-updater-manifest\.mjs/);
  assert.match(release, /--require-platforms/);
  assert.match(release, /--out release\/latest\.json/);
  assert.ok(
    release.indexOf("generate-updater-manifest.mjs") < release.indexOf("gh release create"),
    "manifest must be generated before the release assets are uploaded",
  );
});

test("main gate requires same-repository dev and never interpolates the branch into shell code", () => {
  const source = read(".github/workflows/main-gate.yml");
  assert.match(source, /head\.repo\.full_name/);
  assert.doesNotMatch(source, /echo.*\$\{\{ github\.head_ref \}\}/);
});
