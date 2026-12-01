import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DEFAULT_OUT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../src-tauri/resources",
);

const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "test", "tests", "__tests__"]);

function readJson(filePath) {
  return JSON.parse(readFileSync(filePath, "utf8"));
}

function findInstalledPackage(pkgName, searchRoots) {
  const parts = pkgName.split("/");
  for (const root of searchRoots) {
    const candidate = join(root, "node_modules", ...parts);
    if (existsSync(join(candidate, "package.json"))) {
      return candidate;
    }
  }
  return null;
}

/**
 * Recursive directory copy avoiding Node's native `fs.cpSync(..., { dereference: true })`
 * crash on Windows junctions/symlinks, with realpath cycle detection.
 */
function copyTreeSync(srcDir, destDir, { skipDirs = null, activeRealPaths = new Set() } = {}) {
  const real = realpathSync(srcDir);
  if (activeRealPaths.has(real)) return;
  activeRealPaths.add(real);
  try {
    mkdirSync(destDir, { recursive: true });
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (skipDirs && skipDirs.has(entry.name)) continue;
      const srcPath = join(srcDir, entry.name);
      const destPath = join(destDir, entry.name);
      let isDir = entry.isDirectory();
      let isFile = entry.isFile();
      if (entry.isSymbolicLink()) {
        try {
          const st = statSync(srcPath);
          isDir = st.isDirectory();
          isFile = st.isFile();
        } catch {
          continue;
        }
      }
      if (isDir) {
        copyTreeSync(srcPath, destPath, { skipDirs, activeRealPaths });
      } else if (isFile) {
        copyFileSync(srcPath, destPath);
      }
    }
  } finally {
    activeRealPaths.delete(real);
  }
}

/**
 * Remove foreign-platform native `.node` prebuilds from staged packages so
 * Linux AppImage bundlers (`linuxdeploy`) do not inspect musl or cross-OS ELF
 * binaries and installers stay lean.
 */
function pruneForeignPrebuilds(
  targetDir,
  { platform = process.platform, arch = process.arch } = {},
) {
  const prebuildsDir = join(targetDir, "prebuilds");
  if (!existsSync(prebuildsDir)) return;
  const keepFile = `${platform}-${arch}.node`;
  for (const entry of readdirSync(prebuildsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".node")) continue;
    if (entry.name !== keepFile) {
      rmSync(join(prebuildsDir, entry.name), { force: true });
    }
  }
}

/**
 * Stage the compiled Conflux v2 server, its transitive runtime node_modules,
 * and the built Web UI into a self-contained directory that Tauri bundles into
 * `resource_dir()`. Uses real file copies (no workspace symlinks) so installers
 * remain portable across Windows, macOS, and Linux.
 */
export function stageServerBundle({
  repoRoot = DEFAULT_REPO_ROOT,
  outDir = DEFAULT_OUT_DIR,
  platform = process.platform,
  arch = process.arch,
} = {}) {
  const serverDir = join(repoRoot, "apps", "server");
  const serverDist = join(serverDir, "dist");
  const serverPkgPath = join(serverDir, "package.json");
  const webDist = join(repoRoot, "apps", "web", "dist");
  const sharedDir = join(repoRoot, "packages", "shared");

  if (!existsSync(join(serverDist, "index.js"))) {
    throw new Error(`Missing built server entry at ${join(serverDist, "index.js")}; run npm run build first.`);
  }
  if (!existsSync(join(webDist, "index.html"))) {
    throw new Error(`Missing built web UI at ${join(webDist, "index.html")}; run npm run build first.`);
  }

  rmSync(outDir, { recursive: true, force: true });
  const outServerDir = join(outDir, "server");
  const outWebDist = join(outDir, "web", "dist");
  const outNodeModules = join(outServerDir, "node_modules");

  mkdirSync(outServerDir, { recursive: true });
  mkdirSync(outWebDist, { recursive: true });
  mkdirSync(outNodeModules, { recursive: true });

  copyTreeSync(serverDist, join(outServerDir, "dist"));
  copyTreeSync(webDist, outWebDist);

  const serverPkg = readJson(serverPkgPath);
  const minimalServerPkg = {
    name: serverPkg.name,
    version: serverPkg.version,
    type: serverPkg.type ?? "commonjs",
    main: "dist/index.js",
  };
  writeFileSync(
    join(outServerDir, "package.json"),
    `${JSON.stringify(minimalServerPkg, null, 2)}\n`,
    "utf8",
  );

  const visited = new Set();
  const copiedPackages = [];
  const queue = Object.keys(serverPkg.dependencies ?? {}).map((name) => ({
    name,
    optional: false,
    fromDir: serverDir,
  }));

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item || visited.has(item.name)) continue;
    visited.add(item.name);

    if (item.name === "@conflux/shared") {
      const targetShared = join(outNodeModules, "@conflux", "shared");
      mkdirSync(targetShared, { recursive: true });
      copyTreeSync(join(sharedDir, "dist"), join(targetShared, "dist"));
      copyFileSync(join(sharedDir, "package.json"), join(targetShared, "package.json"));
      copiedPackages.push(item.name);
      continue;
    }

    const pkgSrc = findInstalledPackage(item.name, [item.fromDir, serverDir, repoRoot]);
    if (!pkgSrc) {
      if (item.optional) continue;
      throw new Error(`Required server runtime dependency not found: ${item.name}`);
    }

    const targetDir = join(outNodeModules, ...item.name.split("/"));
    mkdirSync(dirname(targetDir), { recursive: true });
    copyTreeSync(pkgSrc, targetDir, { skipDirs: SKIP_DIR_NAMES });
    pruneForeignPrebuilds(targetDir, { platform, arch });
    copiedPackages.push(item.name);

    const pkgJson = readJson(join(pkgSrc, "package.json"));
    for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
      if (!visited.has(dep)) queue.push({ name: dep, optional: false, fromDir: pkgSrc });
    }
    for (const dep of Object.keys(pkgJson.optionalDependencies ?? {})) {
      if (!visited.has(dep)) queue.push({ name: dep, optional: true, fromDir: pkgSrc });
    }
  }

  return {
    outDir,
    serverEntry: join(outServerDir, "dist", "index.js"),
    webIndex: join(outWebDist, "index.html"),
    packageCount: copiedPackages.length,
    copiedPackages,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = stageServerBundle();
  console.log(
    `[tauri-stage] staged server (${result.packageCount} runtime packages) and web dist -> ${result.outDir}`,
  );
}
