import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveTauriBundleConfig, writeResolvedTauriBundleConfig } from "./resolve-bundle-config.mjs";

function makeFixture(withBundledNode) {
  const dir = mkdtempSync(join(tmpdir(), "conflux-bundle-cfg-"));
  const baseConfigPath = join(dir, "tauri.bundle.conf.json");
  const resourcesDir = join(dir, "resources");
  mkdirSync(join(resourcesDir, "server"), { recursive: true });
  mkdirSync(join(resourcesDir, "web"), { recursive: true });
  if (withBundledNode) {
    mkdirSync(join(resourcesDir, "node"), { recursive: true });
  }
  writeFileSync(
    baseConfigPath,
    JSON.stringify({
      bundle: {
        createUpdaterArtifacts: true,
        resources: {
          "resources/server": "server",
          "resources/web": "web",
        },
      },
    }),
    "utf8",
  );
  return { dir, baseConfigPath, resourcesDir };
}

test("Windows overlay targets NSIS-only and omits resources/node when not staged", () => {
  const fx = makeFixture(false);
  try {
    const cfg = resolveTauriBundleConfig({
      baseConfigPath: fx.baseConfigPath,
      resourcesDir: fx.resourcesDir,
      platform: "win32",
    });
    assert.deepEqual(cfg.bundle.targets, ["nsis"]);
    assert.equal(cfg.bundle.createUpdaterArtifacts, true);
    assert.equal(cfg.bundle.resources["resources/server"], "server");
    assert.equal(cfg.bundle.resources["resources/web"], "web");
    assert.equal(cfg.bundle.resources["resources/node"], undefined);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});

test("overlay wires resources/node when staged and leaves non-Windows targets intact", () => {
  const fx = makeFixture(true);
  try {
    const outPath = join(fx.dir, "tauri.bundle.resolved.json");
    const { config } = writeResolvedTauriBundleConfig({
      baseConfigPath: fx.baseConfigPath,
      resourcesDir: fx.resourcesDir,
      outPath,
      platform: "darwin",
    });
    assert.equal(config.bundle.targets, undefined);
    assert.equal(config.bundle.resources["resources/node"], "node");
    const onDisk = JSON.parse(readFileSync(outPath, "utf8"));
    assert.deepEqual(onDisk, config);
  } finally {
    rmSync(fx.dir, { recursive: true, force: true });
  }
});
