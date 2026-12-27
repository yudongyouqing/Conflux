import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_TAURI_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../src-tauri");

// Build a platform-aware Tauri bundle overlay that targets NSIS on Windows (supporting
// calendar versions with minor > 255) and maps optional staged `resources/node`.
export function resolveTauriBundleConfig({
  baseConfigPath = join(DEFAULT_TAURI_DIR, "tauri.bundle.conf.json"),
  resourcesDir = join(DEFAULT_TAURI_DIR, "resources"),
  platform = process.platform,
} = {}) {
  const base = JSON.parse(readFileSync(baseConfigPath, "utf8"));
  const bundle = { ...(base.bundle ?? {}) };
  const resources = { ...(bundle.resources ?? {}) };

  if (existsSync(join(resourcesDir, "node"))) {
    resources["resources/node"] = "node";
  }

  bundle.resources = resources;
  if (platform === "win32") {
    bundle.targets = ["nsis"];
  }

  return {
    ...base,
    bundle,
  };
}

// Write the resolved bundle overlay JSON to disk for `@tauri-apps/cli build --config`.
export function writeResolvedTauriBundleConfig({
  baseConfigPath = join(DEFAULT_TAURI_DIR, "tauri.bundle.conf.json"),
  resourcesDir = join(DEFAULT_TAURI_DIR, "resources"),
  outPath = join(DEFAULT_TAURI_DIR, "tauri.bundle.resolved.json"),
  platform = process.platform,
} = {}) {
  const resolved = resolveTauriBundleConfig({ baseConfigPath, resourcesDir, platform });
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, `${JSON.stringify(resolved, null, 2)}\n`, "utf8");
  return { outPath, config: resolved };
}

function readArg(flag) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { outPath, config } = writeResolvedTauriBundleConfig({
    baseConfigPath: readArg("--base"),
    resourcesDir: readArg("--resources"),
    outPath: readArg("--out"),
  });
  const hasNode = Boolean(config.bundle?.resources?.["resources/node"]);
  const targets = Array.isArray(config.bundle?.targets) ? config.bundle.targets.join(",") : "default";
  console.log(`[tauri-bundle-config] wrote ${outPath} (targets=${targets}, bundledNode=${hasNode})`);
}
