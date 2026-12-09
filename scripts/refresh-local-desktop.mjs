#!/usr/bin/env node
/**
 * Clean up stale local Conflux processes/installs, rebuild the latest desktop
 * bundle, and atomically replace the local desktop installation & shortcuts.
 *
 * Designed to run both manually (`npm run refresh:desktop`) and automatically
 * from the Git `post-merge` hook installed by `npm run hooks:install`.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_HOOK_BRANCHES = ["dev", "main"];

function normalizePathForMatch(value) {
  return String(value ?? "")
    .replace(/\\/g, "/")
    .toLowerCase();
}

export function parseArgs(argv) {
  const opts = {
    fromHook: false,
    skipBuild: false,
    cleanOnly: false,
    launch: false,
    dryRun: false,
    installDir: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--from-hook") opts.fromHook = true;
    else if (arg === "--skip-build") opts.skipBuild = true;
    else if (arg === "--clean-only") opts.cleanOnly = true;
    else if (arg === "--launch") opts.launch = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--install-dir" && argv[i + 1]) {
      opts.installDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith("--install-dir=")) {
      opts.installDir = resolve(arg.slice("--install-dir=".length));
    }
  }
  return opts;
}

export function shouldRunForBranch(
  branch,
  { fromHook = false, env = process.env } = {},
) {
  if (env.CONFLUX_SKIP_POST_MERGE_REFRESH === "1") {
    return { run: false, reason: "skipped by CONFLUX_SKIP_POST_MERGE_REFRESH=1" };
  }
  if (!fromHook) {
    return { run: true, reason: "manual invocation" };
  }
  const rawAllowed = env.CONFLUX_REFRESH_BRANCHES;
  const allowed = rawAllowed
    ? rawAllowed
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : DEFAULT_HOOK_BRANCHES;
  const normalizedBranch = String(branch ?? "").trim();
  if (allowed.includes(normalizedBranch)) {
    return { run: true, reason: `branch '${normalizedBranch}' matched hook branches` };
  }
  return {
    run: false,
    reason: `branch '${normalizedBranch || "detached"}' is not in [${allowed.join(", ")}]`,
  };
}

/**
 * Identify local Conflux desktop/server processes safely without ever matching
 * unrelated Node applications (e.g. MCP servers, editors, build tools).
 */
export function isConfluxProcess(
  proc,
  {
    repoRoot = DEFAULT_REPO_ROOT,
    installBaseDir = null,
    selfPid = process.pid,
    parentPid = process.ppid,
  } = {},
) {
  const pid = Number(proc?.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === selfPid || pid === parentPid) {
    return false;
  }

  const name = String(proc?.name ?? "").toLowerCase();
  const cmd = normalizePathForMatch(proc?.commandLine);
  const exe = normalizePathForMatch(proc?.executablePath);
  const target = `${exe} ${cmd}`;
  const normRepo = normalizePathForMatch(repoRoot);
  const normInstallBase = installBaseDir ? normalizePathForMatch(installBaseDir) : "";

  if (name === "conflux-tauri.exe" || name === "conflux-tauri") {
    return true;
  }

  if (name === "conflux.exe" || name === "conflux") {
    if (normInstallBase && target.includes(`${normInstallBase}/conflux`)) {
      return true;
    }
    if (normRepo && target.includes(normRepo)) {
      return true;
    }
    return target.includes("/programs/conflux");
  }

  if (name === "node.exe" || name === "node") {
    const looksLikeConfluxServer =
      /(?:^|[\s"'/])(?:apps\/server\/dist\/index\.js|resources\/server\/dist\/index\.js|server\/dist\/index\.js)(?:$|[\s"'])/.test(
        cmd,
      ) && /\bserve\b/.test(cmd);
    if (!looksLikeConfluxServer) {
      return false;
    }
    if (normRepo && cmd.includes(normRepo)) return true;
    if (normInstallBase && cmd.includes(`${normInstallBase}/conflux`)) return true;
    if (cmd.includes(".muiltchat-dev-") || /\bapps\/server\/dist\/index\.js\b/.test(cmd)) {
      return true;
    }
  }

  return false;
}

/**
 * Find stale legacy Conflux installations, old updater caches, and temporary
 * dev data directories while never touching the user's real `~/.muiltchat` DB.
 */
export function findLegacyArtifacts({
  homeDir = homedir(),
  localAppData = process.env.LOCALAPPDATA ?? "",
  installDir = null,
} = {}) {
  const candidates = [];
  const normInstallDir = installDir ? normalizePathForMatch(resolve(installDir)) : "";

  if (homeDir && existsSync(homeDir)) {
    for (const entry of readdirSync(homeDir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith(".muiltchat-dev-")) {
        candidates.push(join(homeDir, entry.name));
      }
    }
  }

  if (localAppData && existsSync(localAppData)) {
    const programsDir = join(localAppData, "Programs");
    if (existsSync(programsDir)) {
      for (const entry of readdirSync(programsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (/^conflux-/i.test(entry.name)) {
          const full = join(programsDir, entry.name);
          if (normalizePathForMatch(resolve(full)) !== normInstallDir) {
            candidates.push(full);
          }
        }
      }
    }

    const legacyUpdater = join(localAppData, "conflux-monorepo-updater");
    if (existsSync(legacyUpdater)) {
      candidates.push(legacyUpdater);
    }
  }

  return candidates;
}

function copyTreeSync(srcDir, destDir) {
  mkdirSync(destDir, { recursive: true });
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = join(srcDir, entry.name);
    const destPath = join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeSync(srcPath, destPath);
    } else if (entry.isFile()) {
      copyFileSync(srcPath, destPath);
    } else if (entry.isSymbolicLink()) {
      const st = statSync(srcPath);
      if (st.isDirectory()) copyTreeSync(srcPath, destPath);
      else if (st.isFile()) copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * Replace `installDir` atomically with a self-contained portable Tauri desktop
 * layout (`Conflux.exe` + `resources/server` + `resources/web/dist` + `build-meta.json`).
 */
export function syncPortableDesktopInstall({
  exePath,
  resourcesDir,
  installDir,
  meta = {},
  platform = process.platform,
} = {}) {
  if (!existsSync(exePath)) {
    throw new Error(`Missing built desktop executable at ${exePath}`);
  }
  if (!existsSync(join(resourcesDir, "server", "dist", "index.js"))) {
    throw new Error(`Missing staged server bundle under ${resourcesDir}`);
  }
  if (!existsSync(join(resourcesDir, "web", "dist", "index.html"))) {
    throw new Error(`Missing staged web dist under ${resourcesDir}`);
  }

  const targetDir = resolve(installDir);
  const parentDir = dirname(targetDir);
  mkdirSync(parentDir, { recursive: true });

  const stagingDir = `${targetDir}.staging-${process.pid}`;
  const backupDir = `${targetDir}.backup-${process.pid}`;
  rmSync(stagingDir, { recursive: true, force: true });
  rmSync(backupDir, { recursive: true, force: true });

  const exeName = platform === "win32" ? "Conflux.exe" : basename(exePath);
  try {
    mkdirSync(stagingDir, { recursive: true });
    copyFileSync(exePath, join(stagingDir, exeName));
    copyTreeSync(resourcesDir, join(stagingDir, "resources"));
    writeFileSync(
      join(stagingDir, "build-meta.json"),
      `${JSON.stringify(
        {
          ...meta,
          exeName,
          installedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const hadExisting = existsSync(targetDir);
    if (hadExisting) {
      renameSync(targetDir, backupDir);
    }
    try {
      renameSync(stagingDir, targetDir);
    } catch (swapErr) {
      if (hadExisting && existsSync(backupDir) && !existsSync(targetDir)) {
        renameSync(backupDir, targetDir);
      }
      throw swapErr;
    }

    if (existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true });
    }
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }

  return {
    installDir: targetDir,
    exePath: join(targetDir, exeName),
    metaPath: join(targetDir, "build-meta.json"),
  };
}

function listRunningProcesses(platform = process.platform) {
  if (platform === "win32") {
    const psScript = [
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='conflux-tauri.exe' OR Name='Conflux.exe'\" |",
      "ForEach-Object { [PSCustomObject]@{ pid = $_.ProcessId; name = $_.Name; executablePath = $_.ExecutablePath; commandLine = $_.CommandLine } } |",
      "ConvertTo-Json -Compress",
    ].join(" ");
    const res = spawnSync("powershell", ["-NoProfile", "-Command", psScript], {
      encoding: "utf8",
    });
    if (res.status !== 0 || !res.stdout.trim()) return [];
    const parsed = JSON.parse(res.stdout.trim());
    return Array.isArray(parsed) ? parsed : [parsed];
  }

  const res = spawnSync("ps", ["-eo", "pid=,comm=,args="], { encoding: "utf8" });
  if (res.status !== 0 || !res.stdout) return [];
  const rows = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      name: basename(m[2]),
      executablePath: m[2],
      commandLine: m[3],
    });
  }
  return rows;
}

function stopProcesses(processes, { dryRun = false, platform = process.platform } = {}) {
  const stopped = [];
  for (const proc of processes) {
    stopped.push(proc);
    if (dryRun) {
      console.log(`[refresh-desktop] (dry-run) would stop PID ${proc.pid} (${proc.name})`);
      continue;
    }
    try {
      if (platform === "win32") {
        spawnSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
          stdio: "ignore",
        });
      } else {
        process.kill(proc.pid, "SIGTERM");
      }
      console.log(`[refresh-desktop] stopped stale process PID ${proc.pid} (${proc.name})`);
    } catch {
      // Process already exited.
    }
  }
  return stopped;
}

function updateWindowsShortcuts({ exePath, installDir, dryRun = false }) {
  const userProfile = process.env.USERPROFILE;
  const appData = process.env.APPDATA;
  if (!userProfile || !appData) return [];

  const shortcuts = [
    join(userProfile, "Desktop", "Conflux.lnk"),
    join(appData, "Microsoft", "Windows", "Start Menu", "Programs", "Conflux.lnk"),
  ];

  if (dryRun) {
    for (const s of shortcuts) {
      console.log(`[refresh-desktop] (dry-run) would update shortcut ${s} -> ${exePath}`);
    }
    return shortcuts;
  }

  const psScript = [
    "$sh = New-Object -ComObject WScript.Shell;",
    "foreach ($lnk in @($env:CONFLUX_DESKTOP_LNK, $env:CONFLUX_STARTMENU_LNK)) {",
    "  if (-not $lnk) { continue }",
    "  $dir = Split-Path -Parent $lnk;",
    "  if (Test-Path $dir) {",
    "    $sc = $sh.CreateShortcut($lnk);",
    "    $sc.TargetPath = $env:CONFLUX_EXE_PATH;",
    "    $sc.WorkingDirectory = $env:CONFLUX_INSTALL_DIR;",
    "    $sc.IconLocation = ($env:CONFLUX_EXE_PATH + ',0');",
    "    $sc.Description = 'Conflux Desktop (Tauri)';",
    "    $sc.Save();",
    "  }",
    "}",
  ].join(" ");

  const res = spawnSync("powershell", ["-NoProfile", "-Command", psScript], {
    stdio: "inherit",
    env: {
      ...process.env,
      CONFLUX_DESKTOP_LNK: shortcuts[0],
      CONFLUX_STARTMENU_LNK: shortcuts[1],
      CONFLUX_EXE_PATH: exePath,
      CONFLUX_INSTALL_DIR: installDir,
    },
  });
  if (res.status !== 0) {
    throw new Error(`Failed to refresh Windows shortcuts (exit ${res.status})`);
  }
  return shortcuts;
}

function runCommandOrThrow(cmd, args, { cwd, label }) {
  console.log(`[refresh-desktop] ${label}...`);
  const res = spawnSync(cmd, args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32" && cmd === "npm",
  });
  if (res.status !== 0) {
    throw new Error(`${label} failed with exit code ${res.status ?? 1}`);
  }
}

function readGitInfo(repoRoot) {
  const safeGit = (args) => {
    try {
      return execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" }).trim();
    } catch {
      return "";
    }
  };
  return {
    branch: safeGit(["rev-parse", "--abbrev-ref", "HEAD"]),
    commit: safeGit(["rev-parse", "--short", "HEAD"]),
    fullCommit: safeGit(["rev-parse", "HEAD"]),
  };
}

function resolveDefaultInstallDir(platform = process.platform) {
  if (platform === "win32" && process.env.LOCALAPPDATA) {
    return join(process.env.LOCALAPPDATA, "Programs", "Conflux");
  }
  return null;
}

export function refreshLocalDesktop(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const repoRoot = DEFAULT_REPO_ROOT;
  const git = readGitInfo(repoRoot);
  const gate = shouldRunForBranch(git.branch, { fromHook: opts.fromHook, env: process.env });

  if (!gate.run) {
    console.log(`[refresh-desktop] skipped (${gate.reason}).`);
    return { skipped: true, reason: gate.reason };
  }

  const installDir = opts.installDir ?? resolveDefaultInstallDir();
  const installBaseDir = installDir ? dirname(installDir) : null;

  console.log(
    `[refresh-desktop] branch=${git.branch || "unknown"} commit=${git.commit || "unknown"} mode=${opts.cleanOnly ? "clean-only" : "full"}`,
  );

  // 1. Stop stale Conflux desktop & server processes.
  const allProcs = listRunningProcesses();
  const staleProcs = allProcs.filter((p) =>
    isConfluxProcess(p, { repoRoot, installBaseDir }),
  );
  stopProcesses(staleProcs, { dryRun: opts.dryRun });

  // 2. Remove legacy versioned installs, old updater cache, and temp dev dirs.
  const legacyPaths = findLegacyArtifacts({
    homeDir: homedir(),
    localAppData: process.env.LOCALAPPDATA ?? "",
    installDir,
  });
  for (const target of legacyPaths) {
    if (opts.dryRun) {
      console.log(`[refresh-desktop] (dry-run) would remove legacy artifact ${target}`);
    } else {
      rmSync(target, { recursive: true, force: true });
      console.log(`[refresh-desktop] removed legacy artifact ${target}`);
    }
  }

  if (opts.cleanOnly) {
    console.log("[refresh-desktop] cleanup complete.");
    return { skipped: false, cleanedOnly: true, stoppedCount: staleProcs.length, removed: legacyPaths };
  }

  // 3. Rebuild shared, server, web, staged server bundle, and release Tauri shell.
  if (!opts.skipBuild) {
    if (opts.dryRun) {
      console.log("[refresh-desktop] (dry-run) would run npm run build:desktop");
    } else {
      runCommandOrThrow("npm", ["run", "build:desktop"], {
        cwd: repoRoot,
        label: "building latest Conflux workspace & Tauri release desktop",
      });
    }
  }

  const releaseExe = join(
    repoRoot,
    "apps",
    "desktop-tauri",
    "src-tauri",
    "target",
    "release",
    process.platform === "win32" ? "conflux-tauri.exe" : "conflux-tauri",
  );
  const resourcesDir = join(repoRoot, "apps", "desktop-tauri", "src-tauri", "resources");
  const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));

  let installed = null;
  if (installDir) {
    if (opts.dryRun) {
      console.log(`[refresh-desktop] (dry-run) would sync ${releaseExe} -> ${installDir}`);
    } else {
      installed = syncPortableDesktopInstall({
        exePath: releaseExe,
        resourcesDir,
        installDir,
        meta: {
          version: rootPkg.version,
          branch: git.branch,
          commit: git.commit,
          fullCommit: git.fullCommit,
        },
      });
      console.log(`[refresh-desktop] installed latest desktop bundle -> ${installed.installDir}`);
      if (process.platform === "win32") {
        const shortcuts = updateWindowsShortcuts({
          exePath: installed.exePath,
          installDir: installed.installDir,
          dryRun: opts.dryRun,
        });
        console.log(`[refresh-desktop] updated shortcuts: ${shortcuts.join(", ")}`);
      }
    }
  }

  const shouldLaunch = opts.launch || process.env.CONFLUX_LAUNCH_AFTER_REFRESH === "1";
  if (shouldLaunch && !opts.dryRun) {
    const launchExe = installed?.exePath ?? releaseExe;
    const launchCwd = installed?.installDir ?? repoRoot;
    const child = spawn(launchExe, [], {
      cwd: launchCwd,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    console.log(`[refresh-desktop] launched ${launchExe}`);
  }

  return {
    skipped: false,
    stoppedCount: staleProcs.length,
    removed: legacyPaths,
    installed,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    refreshLocalDesktop();
  } catch (err) {
    console.error(`[refresh-desktop] error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
