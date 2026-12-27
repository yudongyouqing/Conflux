import {
  chmodSync,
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
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const DEFAULT_OUT_DIR = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../src-tauri/resources",
);

const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "test", "tests", "__tests__"]);

/**
 * Optional packages intentionally excluded from desktop resource staging.
 * `@anthropic-ai/claude-agent-sdk-*` ship ~300 MB standalone Claude Code CLI
 * executables that Conflux never uses (it always passes `pathToClaudeCodeExecutable`
 * for the user's installed Claude CLI) and that cause `linuxdeploy`'s GTK plugin
 * (`ldd`) to abort during Linux AppImage bundling.
 */
const EXCLUDED_OPTIONAL_PACKAGE_PATTERNS = [/^@anthropic-ai\/claude-agent-sdk-/];

/**
 * Packages left external when bundling `apps/server/dist/index.js` with esbuild:
 * - `better-sqlite3`: native C++ addon loaded via `prebuilds/<platform>-<arch>.node`
 * - `@anthropic-ai/claude-agent-sdk`: dynamically imported ESM SDK (loaded only on Claude turns)
 * - `@conflux/plugin-sdk`: imported at runtime by builtin/user executable plugins
 * - `@fastify/swagger` / `@fastify/swagger-ui`: skipped in desktop mode (`CONFLUX_DESKTOP=1`)
 * - `tsx`: dev-only `.ts` launcher fallback (never invoked on compiled JS bundles)
 */
const BUNDLE_EXTERNAL_PACKAGES = [
  "better-sqlite3",
  "@anthropic-ai/claude-agent-sdk",
  "@conflux/plugin-sdk",
  "@fastify/swagger",
  "@fastify/swagger-ui",
  "tsx",
];

/** Subset of `BUNDLE_EXTERNAL_PACKAGES` that must exist in `resources/server/node_modules`. */
const BUNDLED_RUNTIME_NODE_MODULES = new Set([
  "better-sqlite3",
  "@anthropic-ai/claude-agent-sdk",
  "@conflux/plugin-sdk",
]);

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

function loadEsbuild(repoRoot) {
  const roots = [
    join(repoRoot, "package.json"),
    join(DEFAULT_REPO_ROOT, "package.json"),
    import.meta.url,
  ];
  for (const anchor of roots) {
    try {
      const req = createRequire(anchor);
      return req("esbuild");
    } catch {
      // try next resolution root
    }
  }
  throw new Error("Unable to resolve esbuild for desktop server bundling.");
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
 * Strip build-only / type-only files from staged external packages so desktop
 * bundles carry minimal files (avoiding Windows Defender scanning bloat).
 */
function pruneExternalPackageArtifacts(pkgName, targetDir) {
  if (pkgName === "better-sqlite3") {
    for (const removable of ["src", "deps", "binding.gyp", "README.md", "LICENSE"]) {
      rmSync(join(targetDir, removable), { recursive: true, force: true });
    }
    return;
  }
  if (pkgName === "@anthropic-ai/claude-agent-sdk") {
    for (const entry of readdirSync(targetDir, { withFileTypes: true })) {
      if (
        entry.name.endsWith(".d.ts") ||
        entry.name.startsWith("browser-sdk.") ||
        entry.name === "README.md"
      ) {
        rmSync(join(targetDir, entry.name), { recursive: true, force: true });
      }
    }
  }
}

function detectTargetLibc(platform) {
  if (platform !== "linux") return null;
  try {
    const report = process.report?.getReport?.();
    if (report && typeof report === "object") {
      const header = report.header;
      if (header && typeof header === "object" && "glibcVersionRuntime" in header) {
        return header.glibcVersionRuntime ? "glibc" : "musl";
      }
    }
  } catch {
    // Default to glibc on standard Linux build hosts.
  }
  return "glibc";
}

function matchesConstraintList(list, value) {
  if (!Array.isArray(list) || list.length === 0 || !value) return true;
  const blocked = list.filter((entry) => typeof entry === "string" && entry.startsWith("!")).map((e) => e.slice(1));
  if (blocked.includes(value)) return false;
  const allowed = list.filter((entry) => typeof entry === "string" && !entry.startsWith("!"));
  if (allowed.length === 0) return true;
  return allowed.includes(value);
}

/**
 * Decide whether an optional dependency should be staged for the target
 * platform/arch/libc. Guards against cross-OS and musl-on-glibc binaries
 * (e.g. `@anthropic-ai/claude-agent-sdk-linux-x64-musl`, which omits `libc` in
 * package.json) that break `linuxdeploy` during AppImage bundling.
 */
export function isCompatibleOptionalPackage(
  pkgName,
  pkgJson,
  { platform = process.platform, arch = process.arch, libc = detectTargetLibc(platform) } = {},
) {
  if (EXCLUDED_OPTIONAL_PACKAGE_PATTERNS.some((pattern) => pattern.test(pkgName))) {
    return false;
  }
  if (!matchesConstraintList(pkgJson?.os, platform)) return false;
  if (!matchesConstraintList(pkgJson?.cpu, arch)) return false;
  if (platform === "linux") {
    if (!matchesConstraintList(pkgJson?.libc, libc)) return false;
    if (libc === "glibc" && /(?:^|[/-])musl(?:$|[/-])/i.test(pkgName)) return false;
    if (libc === "musl" && /(?:^|[/-])gnu(?:$|[/-])/i.test(pkgName)) return false;
  }
  return true;
}

function stageWorkspacePackage(pkgDir, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  copyTreeSync(join(pkgDir, "dist"), join(targetDir, "dist"));
  copyFileSync(join(pkgDir, "package.json"), join(targetDir, "package.json"));
}

function countFilesRecursive(dir) {
  if (!existsSync(dir)) return 0;
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) total += countFilesRecursive(full);
    else if (entry.isFile()) total += 1;
  }
  return total;
}

/**
 * Stage the compiled Conflux v2 server, its runtime externals, and the built
 * Web UI into a self-contained directory that Tauri bundles into
 * `resource_dir()`.
 *
 * When `bundle: true` (default), `apps/server/dist/index.js` and
 * `apps/server/dist/core/extension-host-worker.js` are bundled into single
 * minified CJS files with esbuild and only native/dynamic runtime externals
 * (`better-sqlite3`, `@anthropic-ai/claude-agent-sdk`, `@conflux/plugin-sdk`)
 * are staged into `resources/server/node_modules`, collapsing thousands of
 * loose JS files down to a few dozen for fast Windows cold starts.
 */
export function stageServerBundle({
  repoRoot = DEFAULT_REPO_ROOT,
  outDir = DEFAULT_OUT_DIR,
  platform = process.platform,
  arch = process.arch,
  libc = detectTargetLibc(platform),
  bundle = true,
  bundleNode = false,
  nodeBinaryPath,
} = {}) {
  const serverDir = join(repoRoot, "apps", "server");
  const serverDist = join(serverDir, "dist");
  const serverPkgPath = join(serverDir, "package.json");
  const webDist = join(repoRoot, "apps", "web", "dist");
  const sharedDir = join(repoRoot, "packages", "shared");
  const pluginSdkDir = join(repoRoot, "packages", "plugin-sdk");

  if (!existsSync(join(serverDist, "index.js"))) {
    throw new Error(`Missing built server entry at ${join(serverDist, "index.js")}; run npm run build first.`);
  }
  if (!existsSync(join(webDist, "index.html"))) {
    throw new Error(`Missing built web UI at ${join(webDist, "index.html")}; run npm run build first.`);
  }

  rmSync(outDir, { recursive: true, force: true });
  const outServerDir = join(outDir, "server");
  const outServerDist = join(outServerDir, "dist");
  const outWebDist = join(outDir, "web", "dist");
  const outNodeModules = join(outServerDir, "node_modules");

  mkdirSync(outServerDist, { recursive: true });
  mkdirSync(outWebDist, { recursive: true });
  mkdirSync(outNodeModules, { recursive: true });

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

  const copiedPackages = [];

  if (bundle) {
    const esbuild = loadEsbuild(repoRoot);
    const nodePaths = [join(serverDir, "node_modules"), join(repoRoot, "node_modules")];

    esbuild.buildSync({
      entryPoints: [join(serverDist, "index.js")],
      outfile: join(outServerDist, "index.js"),
      bundle: true,
      platform: "node",
      target: "node22",
      format: "cjs",
      minify: true,
      external: BUNDLE_EXTERNAL_PACKAGES,
      nodePaths,
      logLevel: "error",
    });

    const workerEntry = join(serverDist, "core", "extension-host-worker.js");
    if (existsSync(workerEntry)) {
      esbuild.buildSync({
        entryPoints: [workerEntry],
        outfile: join(outServerDist, "extension-host-worker.js"),
        bundle: true,
        platform: "node",
        target: "node22",
        format: "cjs",
        minify: true,
        external: BUNDLE_EXTERNAL_PACKAGES,
        nodePaths,
        logLevel: "error",
      });
    }

    const builtinPluginsSrc = join(serverDist, "core", "builtin-plugins");
    if (existsSync(builtinPluginsSrc)) {
      copyTreeSync(builtinPluginsSrc, join(outServerDist, "builtin-plugins"));
    }

    for (const depName of Object.keys(serverPkg.dependencies ?? {})) {
      if (!BUNDLED_RUNTIME_NODE_MODULES.has(depName)) continue;

      if (depName === "@conflux/plugin-sdk") {
        if (existsSync(join(pluginSdkDir, "dist"))) {
          stageWorkspacePackage(pluginSdkDir, join(outNodeModules, "@conflux", "plugin-sdk"));
          copiedPackages.push(depName);
        }
        continue;
      }

      const pkgSrc = findInstalledPackage(depName, [serverDir, repoRoot]);
      if (!pkgSrc) {
        throw new Error(`Required external runtime dependency not found: ${depName}`);
      }
      const targetDir = join(outNodeModules, ...depName.split("/"));
      mkdirSync(dirname(targetDir), { recursive: true });
      copyTreeSync(pkgSrc, targetDir, { skipDirs: SKIP_DIR_NAMES });
      pruneForeignPrebuilds(targetDir, { platform, arch });
      pruneExternalPackageArtifacts(depName, targetDir);
      copiedPackages.push(depName);
    }
  } else {
    copyTreeSync(serverDist, outServerDist);

    const visited = new Set();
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
        stageWorkspacePackage(sharedDir, join(outNodeModules, "@conflux", "shared"));
        copiedPackages.push(item.name);
        continue;
      }

      if (item.name === "@conflux/plugin-sdk" && existsSync(join(pluginSdkDir, "dist"))) {
        stageWorkspacePackage(pluginSdkDir, join(outNodeModules, "@conflux", "plugin-sdk"));
        copiedPackages.push(item.name);
        continue;
      }

      const pkgSrc = findInstalledPackage(item.name, [item.fromDir, serverDir, repoRoot]);
      if (!pkgSrc) {
        if (item.optional) continue;
        throw new Error(`Required server runtime dependency not found: ${item.name}`);
      }

      const pkgJson = readJson(join(pkgSrc, "package.json"));
      if (item.optional && !isCompatibleOptionalPackage(item.name, pkgJson, { platform, arch, libc })) {
        continue;
      }

      const targetDir = join(outNodeModules, ...item.name.split("/"));
      mkdirSync(dirname(targetDir), { recursive: true });
      copyTreeSync(pkgSrc, targetDir, { skipDirs: SKIP_DIR_NAMES });
      pruneForeignPrebuilds(targetDir, { platform, arch });
      copiedPackages.push(item.name);

      for (const dep of Object.keys(pkgJson.dependencies ?? {})) {
        if (!visited.has(dep)) queue.push({ name: dep, optional: false, fromDir: pkgSrc });
      }
      for (const dep of Object.keys(pkgJson.optionalDependencies ?? {})) {
        if (!visited.has(dep)) queue.push({ name: dep, optional: true, fromDir: pkgSrc });
      }
    }
  }

  let bundledNodePath = null;
  if (bundleNode) {
    const nodeSource = realpathSync(nodeBinaryPath ?? process.execPath);
    const outNodeDir = join(outDir, "node");
    mkdirSync(outNodeDir, { recursive: true });
    bundledNodePath = join(outNodeDir, platform === "win32" ? "node.exe" : "node");
    copyFileSync(nodeSource, bundledNodePath);
    if (platform !== "win32") {
      chmodSync(bundledNodePath, 0o755);
    }
  }

  return {
    outDir,
    serverEntry: join(outServerDist, "index.js"),
    webIndex: join(outWebDist, "index.html"),
    packageCount: copiedPackages.length,
    fileCount: countFilesRecursive(outServerDir),
    bundled: bundle,
    bundledNodePath,
    copiedPackages,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bundleNode = process.argv.includes("--bundle-node") || process.env.CONFLUX_BUNDLE_NODE === "1";
  const result = stageServerBundle({ bundleNode });
  console.log(
    `[tauri-stage] staged server (${result.bundled ? "bundled, " : ""}${result.packageCount} external packages, ${result.fileCount} files) and web dist -> ${result.outDir}` +
      (result.bundledNodePath ? ` (node -> ${result.bundledNodePath})` : ""),
  );
}
