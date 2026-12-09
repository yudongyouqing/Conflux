import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  findLegacyArtifacts,
  isConfluxProcess,
  parseArgs,
  shouldRunForBranch,
  syncPortableDesktopInstall,
} from "./refresh-local-desktop.mjs";
import {
  HOOK_END_MARKER,
  HOOK_START_MARKER,
  installPostMergeHook,
  mergeHookContent,
} from "./install-git-hooks.mjs";

test("shouldRunForBranch gates hook runs to dev/main and honors skip env", () => {
  assert.equal(shouldRunForBranch("dev", { fromHook: true, env: {} }).run, true);
  assert.equal(shouldRunForBranch("main", { fromHook: true, env: {} }).run, true);
  assert.equal(shouldRunForBranch("feat/435-local-desktop-refresh", { fromHook: true, env: {} }).run, false);
  assert.equal(shouldRunForBranch("feat/435-local-desktop-refresh", { fromHook: false, env: {} }).run, true);
  assert.equal(
    shouldRunForBranch("dev", {
      fromHook: true,
      env: { CONFLUX_SKIP_POST_MERGE_REFRESH: "1" },
    }).run,
    false,
  );
  assert.equal(
    shouldRunForBranch("release", {
      fromHook: true,
      env: { CONFLUX_REFRESH_BRANCHES: "dev,release" },
    }).run,
    true,
  );
});

test("isConfluxProcess targets Conflux desktop/server processes without touching unrelated Node apps", () => {
  const ctx = {
    repoRoot: "C:\\Project folder\\muiltchat",
    installBaseDir: "C:\\Users\\alice\\AppData\\Local\\Programs",
    selfPid: 99999,
    parentPid: 99998,
  };

  assert.equal(
    isConfluxProcess(
      { pid: 1001, name: "conflux-tauri.exe", executablePath: "C:\\Project folder\\muiltchat\\apps\\desktop-tauri\\target\\debug\\conflux-tauri.exe", commandLine: "" },
      ctx,
    ),
    true,
  );
  assert.equal(
    isConfluxProcess(
      { pid: 1002, name: "Conflux.exe", executablePath: "C:\\Users\\alice\\AppData\\Local\\Programs\\Conflux-0.3.1\\Conflux.exe", commandLine: "" },
      ctx,
    ),
    true,
  );
  assert.equal(
    isConfluxProcess(
      { pid: 1003, name: "node.exe", executablePath: "C:\\nvm4w\\nodejs\\node.exe", commandLine: "\"C:\\nvm4w\\nodejs\\node.exe\" apps/server/dist/index.js --data-dir \"C:\\Users\\alice\\.muiltchat-dev-123\" serve -p 19527" },
      ctx,
    ),
    true,
  );
  assert.equal(
    isConfluxProcess(
      { pid: 1004, name: "node.exe", executablePath: "C:\\nvm4w\\nodejs\\node.exe", commandLine: "\"C:\\nvm4w\\nodejs\\node.exe\" \"C:\\Users\\alice\\AppData\\Local\\Programs\\Conflux\\resources\\server\\dist\\index.js\" serve --port 9527" },
      ctx,
    ),
    true,
  );
  // Must NOT match unrelated node processes such as chrome-devtools-mcp or self/parent.
  assert.equal(
    isConfluxProcess(
      { pid: 1005, name: "node.exe", executablePath: "C:\\nvm4w\\nodejs\\node.exe", commandLine: "node chrome-devtools-mcp.js" },
      ctx,
    ),
    false,
  );
  assert.equal(
    isConfluxProcess(
      { pid: 99999, name: "conflux-tauri.exe", executablePath: "conflux-tauri.exe", commandLine: "" },
      ctx,
    ),
    false,
  );
});

test("findLegacyArtifacts cleans old versioned installs and temp dev dirs without touching real user data", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-refresh-legacy-"));
  try {
    const homeDir = join(root, "home");
    const localAppData = join(root, "local");
    const programs = join(localAppData, "Programs");
    mkdirSync(join(homeDir, ".muiltchat"), { recursive: true });
    mkdirSync(join(homeDir, ".muiltchat-dev-7899574"), { recursive: true });
    mkdirSync(join(programs, "Conflux"), { recursive: true });
    mkdirSync(join(programs, "Conflux-0.3.1"), { recursive: true });
    mkdirSync(join(programs, "OtherApp"), { recursive: true });
    mkdirSync(join(localAppData, "conflux-monorepo-updater"), { recursive: true });

    const found = findLegacyArtifacts({
      homeDir,
      localAppData,
      installDir: join(programs, "Conflux"),
    }).sort();

    assert.deepEqual(
      found,
      [
        join(homeDir, ".muiltchat-dev-7899574"),
        join(programs, "Conflux-0.3.1"),
        join(localAppData, "conflux-monorepo-updater"),
      ].sort(),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("syncPortableDesktopInstall atomically replaces existing install directory with fresh bundle and metadata", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-refresh-sync-"));
  try {
    const exePath = join(root, "conflux-tauri.exe");
    const resourcesDir = join(root, "resources");
    const installDir = join(root, "Programs", "Conflux");
    mkdirSync(join(resourcesDir, "server", "dist"), { recursive: true });
    mkdirSync(join(resourcesDir, "web", "dist"), { recursive: true });
    writeFileSync(exePath, "new-binary", "utf8");
    writeFileSync(join(resourcesDir, "server", "dist", "index.js"), "// new server", "utf8");
    writeFileSync(join(resourcesDir, "web", "dist", "index.html"), "<!doctype html>", "utf8");

    // Pre-populate stale install dir to confirm atomic replacement removes old files.
    mkdirSync(installDir, { recursive: true });
    writeFileSync(join(installDir, "stale-old-file.txt"), "stale", "utf8");

    const res = syncPortableDesktopInstall({
      exePath,
      resourcesDir,
      installDir,
      meta: { version: "0.4.0", branch: "dev", commit: "9280595" },
      platform: "win32",
    });

    assert.equal(existsSync(join(installDir, "stale-old-file.txt")), false);
    assert.equal(readFileSync(res.exePath, "utf8"), "new-binary");
    assert.equal(
      readFileSync(join(installDir, "resources", "server", "dist", "index.js"), "utf8"),
      "// new server",
    );
    const meta = JSON.parse(readFileSync(res.metaPath, "utf8"));
    assert.equal(meta.commit, "9280595");
    assert.equal(meta.exeName, "Conflux.exe");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("installPostMergeHook is idempotent and preserves existing user hook lines", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-refresh-hook-"));
  try {
    const hookPath = join(root, "post-merge");
    writeFileSync(hookPath, "#!/bin/sh\necho custom-hook\n", "utf8");

    installPostMergeHook({ hooksDir: root });
    const first = readFileSync(hookPath, "utf8");
    assert.match(first, /echo custom-hook/);
    assert.ok(first.includes(HOOK_START_MARKER));
    assert.ok(first.includes(HOOK_END_MARKER));

    // Second install must not duplicate the block.
    installPostMergeHook({ hooksDir: root });
    const second = readFileSync(hookPath, "utf8");
    assert.equal(second, first);

    // Uninstall removes only the Conflux block.
    installPostMergeHook({ hooksDir: root, uninstall: true });
    const afterUninstall = readFileSync(hookPath, "utf8");
    assert.match(afterUninstall, /echo custom-hook/);
    assert.equal(afterUninstall.includes(HOOK_START_MARKER), false);

    // Pure mergeHookContent on empty hook produces a valid shell script.
    const fresh = mergeHookContent("");
    assert.ok(fresh.startsWith("#!/bin/sh\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("parseArgs supports all flags including --install-dir", () => {
  const opts = parseArgs(["--from-hook", "--skip-build", "--dry-run", "--install-dir", "/tmp/conflux"]);
  assert.equal(opts.fromHook, true);
  assert.equal(opts.skipBuild, true);
  assert.equal(opts.dryRun, true);
  assert.ok(opts.installDir.endsWith("conflux"));
});
