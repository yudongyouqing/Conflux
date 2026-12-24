import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ParsedSdkModels } from "../core/cli-probe.js";
import {
  buildCliSpawnPlan,
  buildComspecCommandLine,
  comspecExecutable,
  killWindowsProcessTree,
} from "../core/cli-launch.js";
import {
  clearCliProbeCache,
  getDiscoveredDefaultEffort,
  getDiscoveredDefaultModel,
  getDiscoveredModelOptions,
  getRuntimeDefaultMode,
  getRuntimeModes,
  getSameSeriesModels,
  probeJsonRpcStdout,
  probeLocalClis,
  probeLocalClisAsync,
  recordDiscoveredRuntimeModels,
  resolveExecutableOnPath,
  sdkModelProbeTestHooks,
} from "../core/cli-probe.js";

function makeTempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }),
  };
}

// Point every runtime at a nonexistent path so probeLocalClis() runs no real
// `--version` subprocess from whatever happens to be installed on the machine
// — the assertions below only care about discovered-model state.
function withHermeticRuntimePaths<T>(fn: () => T): T {
  const keys = ["ANTIGRAVITY_PATH", "CLAUDE_PATH", "CODEX_PATH", "ACP_AGENT_PATH"] as const;
  const saved = keys.map((key) => [key, process.env[key]] as const);
  for (const key of keys) {
    process.env[key] = join(tmpdir(), `conflux-hermetic-${key.toLowerCase()}-absent`);
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("buildCliSpawnPlan resolves npm cmd shims back to node <script>", () => {
  const { dir, cleanup } = makeTempDir("conflux-cli-plan-");
  try {
    writeFileSync(join(dir, "cli.js"), "process.exit(0);\n");
    writeFileSync(
      join(dir, "tool.cmd"),
      '@ECHO off\r\nIF EXIST "%~dp0\\node.exe" (\r\n  SET "_prog=%~dp0\\node.exe"\r\n)\r\n"%_prog%" "%~dp0\\cli.js" %*\r\n',
    );
    const plan = buildCliSpawnPlan(join(dir, "tool.cmd"), ["app-server"], "win32");
    assert.ok(plan, "npm cmd shim should resolve to a launch plan");
    assert.equal(plan.command, process.execPath);
    assert.deepEqual(plan.args, [join(dir, "cli.js"), "app-server"]);
    assert.equal(plan.killTree, false);
    assert.equal(plan.verbatimArgs, false);
  } finally {
    cleanup();
  }
});

test("buildCliSpawnPlan spawns real executables directly and refuses .ps1 on Windows", () => {
  const exe = buildCliSpawnPlan("C:\\Tools\\codex.exe", ["app-server"], "win32");
  assert.ok(exe);
  assert.equal(exe.command, "C:\\Tools\\codex.exe");
  assert.deepEqual(exe.args, ["app-server"]);
  assert.equal(exe.killTree, false);
  assert.equal(exe.verbatimArgs, false);

  const com = buildCliSpawnPlan("C:\\Tools\\legacy.com", [], "win32");
  assert.ok(com);
  assert.equal(com.command, "C:\\Tools\\legacy.com");

  assert.equal(buildCliSpawnPlan("C:\\Tools\\agent.ps1", [], "win32"), null);
  assert.equal(buildCliSpawnPlan("", [], "win32"), null);
});

test("buildCliSpawnPlan passes POSIX executables through and routes .js through node", () => {
  const exe = buildCliSpawnPlan("/usr/local/bin/claude", ["--version"], "linux");
  assert.ok(exe);
  assert.equal(exe.command, "/usr/local/bin/claude");
  assert.deepEqual(exe.args, ["--version"]);
  assert.equal(exe.killTree, false);
  assert.equal(exe.verbatimArgs, false);

  const js = buildCliSpawnPlan("/opt/agent/bin.js", ["acp"], "darwin");
  assert.ok(js);
  assert.equal(js.command, process.execPath);
  assert.deepEqual(js.args, ["/opt/agent/bin.js", "acp"]);
});

test("buildCliSpawnPlan wraps unparseable batch files via comspec with strict quoting", () => {
  const { dir, cleanup } = makeTempDir("conflux-cli-wrap-");
  try {
    writeFileSync(join(dir, "legacy.bat"), "@echo off\r\n");
    const shim = join(dir, "legacy.bat");
    const plan = buildCliSpawnPlan(shim, ["--version"], "win32");
    assert.ok(plan, "unparseable batch file should fall back to a comspec wrapper");
    assert.equal(plan.command, comspecExecutable());
    assert.deepEqual(plan.args, ["/d", "/s", "/c", `""${shim}" "--version""`]);
    assert.equal(plan.killTree, true);
    assert.equal(plan.verbatimArgs, true);
  } finally {
    cleanup();
  }
});

test("buildComspecCommandLine rejects cmd metacharacters instead of risking injection", () => {
  assert.equal(buildComspecCommandLine("C:\\x\\codex.cmd", []), '""C:\\x\\codex.cmd""');
  assert.equal(
    buildComspecCommandLine("C:\\x y\\codex.cmd", ["--version"]),
    '""C:\\x y\\codex.cmd" "--version""',
  );
  // A quote would terminate the argument quoting...
  assert.equal(buildComspecCommandLine('C:\\a"b\\codex.cmd', ["--version"]), null);
  // ...and % expands environment variables even inside quotes.
  assert.equal(buildComspecCommandLine("C:\\a%PATH%\\codex.cmd", []), null);
  assert.equal(buildComspecCommandLine("C:\\a%b\\codex.cmd", []), null);
  // Control characters (newlines) break the single-line /c invocation.
  assert.equal(buildComspecCommandLine("C:\\a\nb\\codex.cmd", []), null);
  assert.equal(buildComspecCommandLine("C:\\a\tb\\codex.cmd", []), null);
  assert.equal(buildComspecCommandLine("", []), null);
  assert.equal(buildComspecCommandLine("C:\\x\\codex.cmd", [""]), null);

  // The plan builder surfaces the rejection instead of spawning.
  assert.equal(buildCliSpawnPlan("C:\\a%b\\tool.cmd", ["--version"], "win32"), null);
  assert.equal(buildCliSpawnPlan('C:\\a"b\\tool.bat', [], "win32"), null);
});

test(
  "probeJsonRpcStdout succeeds on a real Windows npm cmd shim instead of EINVAL (#588 F3-01)",
  { skip: process.platform !== "win32" },
  async () => {
    const { dir, cleanup } = makeTempDir("conflux-cli-shim-");
    try {
      writeFileSync(
        join(dir, "cli.js"),
        [
          "const readline = require('node:readline');",
          "const rl = readline.createInterface({ input: process.stdin });",
          "rl.on('line', (line) => {",
          "  try {",
          "    const req = JSON.parse(line.trim());",
          "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { models: ['fixture-model'] } }) + '\\n');",
          "  } catch {}",
          "});",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "tool.cmd"),
        '@ECHO off\r\n"%~dp0\\node.exe" "%~dp0\\cli.js" %*\r\n',
      );
      const resp = await probeJsonRpcStdout(
        join(dir, "tool.cmd"),
        [],
        [
          { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
          { jsonrpc: "2.0", id: 2, method: "model/list", params: {} },
        ],
        2,
      );
      assert.ok(resp, "expected a JSON-RPC response through the cmd shim probe");
      assert.equal(resp.id, 2);
      assert.deepEqual((resp.result as { models?: string[] }).models, ["fixture-model"]);
    } finally {
      cleanup();
    }
  },
);

test(
  "probeJsonRpcStdout succeeds through the comspec wrapper for plain batch files (#588 F3-01)",
  { skip: process.platform !== "win32" },
  async () => {
    const { dir, cleanup } = makeTempDir("conflux-cli-cmdwrap-");
    try {
      writeFileSync(
        join(dir, "echo.cmd"),
        '@echo off\r\necho {"jsonrpc":"2.0","id":7,"result":{"via":"comspec"}}\r\n',
      );
      const resp = await probeJsonRpcStdout(
        join(dir, "echo.cmd"),
        [],
        [{ jsonrpc: "2.0", id: 7, method: "ping", params: {} }],
        7,
      );
      assert.ok(resp, "expected a JSON-RPC response through the comspec wrapper probe");
      assert.deepEqual(resp.result, { via: "comspec" });
    } finally {
      cleanup();
    }
  },
);

test("probeJsonRpcStdout resolves an answer that arrives without a trailing newline before exit", async () => {
  const { dir, cleanup } = makeTempDir("conflux-cli-tail-");
  try {
    // .js fixtures route through process.execPath on every platform, so this
    // exercises the close-tail branch on Linux/macOS CI too. Only that
    // branch can satisfy it: the data handler's split("\n") never yields an
    // unterminated line.
    const fixture = join(dir, "tail.js");
    writeFileSync(
      fixture,
      "process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 5, result: { models: ['tail-model'] } }), () => process.exit(0));\n",
    );
    const resp = await probeJsonRpcStdout(
      fixture,
      [],
      [{ jsonrpc: "2.0", id: 5, method: "ping", params: {} }],
      5,
    );
    assert.ok(resp, "the unterminated tail must be parsed on close");
    assert.equal(resp.id, 5);
    assert.deepEqual((resp.result as { models?: string[] }).models, ["tail-model"]);
  } finally {
    cleanup();
  }
});

test("probeJsonRpcStdout settles null when the CLI never answers (timeout)", async () => {
  const { dir, cleanup } = makeTempDir("conflux-cli-timeout-");
  try {
    const fixture = join(dir, "mute.js");
    writeFileSync(fixture, "process.stdin.resume();\nsetInterval(() => {}, 60000);\n");
    const started = Date.now();
    const resp = await probeJsonRpcStdout(
      fixture,
      [],
      [{ jsonrpc: "2.0", id: 1, method: "ping", params: {} }],
      1,
      200,
    );
    assert.equal(resp, null);
    assert.ok(Date.now() - started >= 150, "the probe must wait out the timeout window");
  } finally {
    cleanup();
  }
});

test("killWindowsProcessTree never throws on dead or foreign PIDs", async () => {
  // On Windows the PID belongs to an already-exited child; on POSIX the
  // taskkill.exe path does not exist at all. Both must stay swallowed.
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  await new Promise<void>((res) => child.on("close", () => res()));
  killWindowsProcessTree(child.pid ?? -1);
});

test(
  "resolveExecutableOnPath no longer reports unlaunchable .ps1 shims as hits",
  { skip: process.platform !== "win32" },
  () => {
    const { dir, cleanup } = makeTempDir("conflux-cli-ps1-");
    try {
      writeFileSync(join(dir, "agenttool.ps1"), "Write-Output 'hi'\n");
      writeFileSync(join(dir, "cmdtool.cmd"), "@echo off\r\n");
      assert.equal(resolveExecutableOnPath(join(dir, "agenttool")), null);
      assert.equal(resolveExecutableOnPath(join(dir, "cmdtool")), join(dir, "cmdtool.cmd"));
    } finally {
      cleanup();
    }
  },
);

test("clearCliProbeCache wipes discovered SDK models/modes and probe timestamps (#588 F3-03)", () => {
  clearCliProbeCache();
  recordDiscoveredRuntimeModels(
    "codex",
    ["stale-gpt"],
    "stale-gpt",
    [{ id: "stale-gpt", context_window: 1000 }],
    "high",
    [{ id: "stale-mode", name: "Stale Mode" }],
    "stale-mode",
  );
  assert.deepEqual(getSameSeriesModels("codex"), ["stale-gpt"]);
  assert.deepEqual(getDiscoveredModelOptions("codex"), [{ id: "stale-gpt", context_window: 1000 }]);
  assert.equal(getDiscoveredDefaultModel("codex"), "stale-gpt");
  assert.equal(getDiscoveredDefaultEffort("codex"), "high");
  assert.equal(getRuntimeDefaultMode("codex"), "stale-mode");
  assert.equal(getRuntimeModes("codex")[0]?.id, "stale-mode");
  sdkModelProbeTestHooks.markProbed("codex");
  assert.ok(sdkModelProbeTestHooks.probeAt("codex"));
  const staleEntry = withHermeticRuntimePaths(() =>
    probeLocalClis().find((entry) => entry.runtime === "codex"),
  );
  assert.equal(staleEntry?.models[0], "stale-gpt");

  clearCliProbeCache();

  const clearedModels = getSameSeriesModels("codex");
  assert.ok(clearedModels.length > 0, "the static catalog fallback must engage");
  assert.ok(!clearedModels.includes("stale-gpt"), "stale model must not survive the clear");
  assert.equal(getDiscoveredModelOptions("codex"), undefined);
  assert.equal(getDiscoveredDefaultModel("codex"), null);
  assert.equal(getDiscoveredDefaultEffort("codex"), null);
  assert.notEqual(getRuntimeDefaultMode("codex"), "stale-mode");
  assert.ok(getRuntimeModes("codex").every((mode) => mode.id !== "stale-mode"));
  assert.equal(sdkModelProbeTestHooks.probeAt("codex"), null);
  const freshEntry = withHermeticRuntimePaths(() =>
    probeLocalClis().find((entry) => entry.runtime === "codex"),
  );
  assert.equal(freshEntry?.models.includes("stale-gpt"), false);
});

test("clearCliProbeCache({ clearModels: false }) keeps discovered models but re-arms probes", () => {
  clearCliProbeCache();
  recordDiscoveredRuntimeModels("codex", ["kept-model"], "kept-model");
  sdkModelProbeTestHooks.markProbed("codex");

  clearCliProbeCache({ clearModels: false });

  assert.deepEqual(getSameSeriesModels("codex"), ["kept-model"]);
  assert.equal(getDiscoveredDefaultModel("codex"), "kept-model");
  assert.equal(sdkModelProbeTestHooks.probeAt("codex"), null);
});

test("a stale in-flight SDK probe cannot repopulate cleared state (generation fence)", () => {
  // Covers the epoch fence on result commit. The sibling guard — the
  // epoch-matched `inFlightSdkModelProbes.delete` in the probe task's
  // finally — only executes inside live background probes, which the test
  // runner disables, so it stays verified by code review alone.
  clearCliProbeCache();
  const epochBefore = sdkModelProbeTestHooks.epoch();
  const staleResult: ParsedSdkModels = {
    models: ["stale-inflight"],
    modelOptions: [{ id: "stale-inflight" }],
    defaultModel: "stale-inflight",
    defaultEffort: null,
    modes: [{ id: "stale-mode", name: "Stale Mode" }],
    defaultMode: "stale-mode",
  };

  clearCliProbeCache();

  // The probe started before the clear and resolves after it — its result
  // must be dropped, not recorded over the wiped state.
  sdkModelProbeTestHooks.commitSdkProbeResult("codex", epochBefore, staleResult);
  const fencedModels = getSameSeriesModels("codex");
  assert.ok(fencedModels.length > 0, "the static catalog fallback must engage");
  assert.ok(!fencedModels.includes("stale-inflight"), "stale in-flight model must be dropped");
  assert.equal(getDiscoveredDefaultModel("codex"), null);
  assert.equal(sdkModelProbeTestHooks.probeAt("codex"), null);

  // A probe started after the clear commits normally.
  const freshResult: ParsedSdkModels = {
    models: ["fresh-model"],
    modelOptions: [{ id: "fresh-model" }],
    defaultModel: "fresh-model",
    defaultEffort: null,
  };
  sdkModelProbeTestHooks.commitSdkProbeResult("codex", sdkModelProbeTestHooks.epoch(), freshResult);
  assert.deepEqual(getSameSeriesModels("codex"), ["fresh-model"]);
  assert.ok(sdkModelProbeTestHooks.probeAt("codex"));
});

test("clearing mid-probe keeps a stale probeLocalClisAsync run from re-caching", async () => {
  clearCliProbeCache();
  const { dir, cleanup } = makeTempDir("conflux-cli-interleave-");
  const envKeys = ["ANTIGRAVITY_PATH", "CLAUDE_PATH", "CODEX_PATH"] as const;
  const saved = envKeys.map((key) => [key, process.env[key]] as const);
  try {
    // A slow `--version` answer keeps the run's version-reading await
    // pending, giving the clear a deterministic interleaving point.
    const fixture = join(dir, "slowcli.js");
    writeFileSync(fixture, "setTimeout(() => console.log('9.9.9-test'), 400);\n");
    for (const key of envKeys) process.env[key] = fixture;

    const probePromise = probeLocalClisAsync(undefined, { force: true });
    clearCliProbeCache();
    const entries = await probePromise;

    assert.equal(entries.find((entry) => entry.runtime === "codex")?.version, "9.9.9-test");
    assert.equal(sdkModelProbeTestHooks.cachedProbeAt(), null, "stale run must not re-cache");

    // Without an intervening clear the same probe does land in the cache.
    await probeLocalClisAsync(undefined, { force: true });
    assert.ok(sdkModelProbeTestHooks.cachedProbeAt(), "fresh run must cache its entries");
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearCliProbeCache();
    cleanup();
  }
});
