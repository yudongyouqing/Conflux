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
  assert.match(release, /@tauri-apps\/cli/);
  assert.match(release, /tauri\.bundle\.conf\.json/);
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
});

test("main gate requires same-repository dev and never interpolates the branch into shell code", () => {
  const source = read(".github/workflows/main-gate.yml");
  assert.match(source, /head\.repo\.full_name/);
  assert.doesNotMatch(source, /echo.*\$\{\{ github\.head_ref \}\}/);
});
