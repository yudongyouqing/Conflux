/**
 * Packaged desktop acceptance (P4 task 10): launches the CI-built
 * win-unpacked app FULLY ISOLATED and drives the real renderer over CDP,
 * then quits through an explicit quit path and verifies release.
 *
 * Isolation proof (all must hold before the app is driven):
 *  - ports 9527 (production API) and 9333 (CDP) are free BEFORE launch;
 *  - CONFLUX_HOME points at a fresh temp dir AND the app gets
 *    --user-data-dir at its own fresh temp dir (Electron userData/sessionData);
 *  - the real Electron userData tree's file count and total size are
 *    compared before/after (a coarse signal — same-length rewrites would
 *    pass; isolation itself rests on the effective paths and instance
 *    attribution above);
 *  - the healthy 9527 listener is attributed to THIS launch by walking the
 *    process tree up to the recorded app pid (a fresh dir alone does not
 *    prove which instance answered).
 *
 * Exit proof: an explicit quit path is invoked (CDP Browser.close) and the
 * app must exit and release 9527 within the grace window. taskkill /F is a
 * FAILURE fallback only — if used, the exit check is recorded as failed and
 * the script exits non-zero.
 *
 * Usage: node scripts/e2e/packaged-desktop-check.mjs <win-unpacked-dir>
 * (Never probe packaged Electron exes with --version: it LAUNCHES the app.)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";

const appDir = process.argv[2];
assert.ok(appDir, "usage: packaged-desktop-check.mjs <win-unpacked-dir>");
const exe = join(appDir, "Conflux.exe");

const DEBUG_PORT = 9333;
const PROD_PORT = 9527;
const HEALTH = `http://127.0.0.1:${PROD_PORT}/healthz`;
const REAL_USER_DATA = join(process.env.APPDATA ?? "", "conflux-monorepo");

// ---- helpers ---------------------------------------------------------------

function ps(command) {
  return spawnSync("powershell", ["-NoProfile", "-Command", command], {
    encoding: "utf8",
  }).stdout;
}

async function portOpen(port) {
  try {
    await fetch(`http://127.0.0.1:${port}/`);
    return true;
  } catch (error) {
    // undici wraps the socket error: the code lives on error.cause
    const code = error?.code ?? error?.cause?.code;
    return code !== "ECONNREFUSED";
  }
}

async function waitFor(fn, { timeoutMs = 30_000, label = "condition" }) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Count + total bytes of the REAL Electron userData tree — a coarse
 *  unchanged-signal, not a byte-level oracle. */
function snapshotUserData() {
  if (!existsSync(REAL_USER_DATA)) return "absent";
  const out = ps(
    `$items = Get-ChildItem -LiteralPath '${REAL_USER_DATA.replaceAll("'", "''")}' -Recurse -Force -ErrorAction SilentlyContinue; ` +
      `$summary = $items | Measure-Object -Property Length -Sum; ` +
      `$summary.Count.ToString() + ':' + [int64]$summary.Sum`,
  ).trim();
  return out;
}

/** The pid currently LISTENING on the production port. */
function listenerPid(port) {
  const out = ps(
    `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue).OwningProcess`,
  ).trim();
  const pid = Number(out);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/** True when `childPid`'s ancestor chain reaches `rootPid`. */
function pidDescendsFrom(childPid, rootPid) {
  assert.ok(Number.isInteger(childPid) && childPid > 0);
  assert.ok(Number.isInteger(rootPid) && rootPid > 0);
  return ps(
    `$current = ${childPid}; for ($hop = 0; $hop -lt 12 -and $current -gt 0; $hop++) { ` +
      `if ($current -eq ${rootPid}) { 'true'; return }; ` +
      `$current = (Get-CimInstance Win32_Process -Filter "ProcessId=$current").ParentProcessId }; 'false'`,
  ).trim() === "true";
}

function pidAlive(pid) {
  return ps(`@(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Count`).trim() === "1";
}

// ---- pre-flight: the ports must be free BEFORE we can attribute them -------

assert.equal(
  await portOpen(PROD_PORT),
  false,
  `port ${PROD_PORT} is occupied — refusing to run against an instance we did not launch`,
);
assert.equal(
  await portOpen(DEBUG_PORT),
  false,
  `port ${DEBUG_PORT} is occupied — refusing to run`,
);

const home = mkdtempSync(join(tmpdir(), "conflux-packaged-home-"));
const userDataDir = mkdtempSync(join(tmpdir(), "conflux-packaged-userdata-"));
const userDataBefore = snapshotUserData();
console.log("isolated CONFLUX_HOME:", home);
console.log("isolated --user-data-dir:", userDataDir);
console.log("real userData count:size (before):", userDataBefore);

// ---- launch ----------------------------------------------------------------

// PowerShell 5.1 Start-Process has no -Environment; isolation flows through
// the session environment. CONFLUX_QUIT_ON_LAST_WINDOW_CLOSED is the E2E
// exit affordance: CDP Browser.close then reaches the real before-quit
// teardown instead of dying in the tray. --version would LAUNCH the app.
const psQuote = (value) => value.replaceAll("'", "''");
const launched = ps(
  `$env:CONFLUX_HOME='${psQuote(home)}'; $env:CONFLUX_QUIT_ON_LAST_WINDOW_CLOSED='1'; ` +
    `$p = Start-Process -FilePath '${psQuote(exe)}' ` +
    `-ArgumentList '--remote-debugging-port=${DEBUG_PORT}','--user-data-dir=${psQuote(userDataDir)}' ` +
    `-PassThru; $p.Id`,
).trim();
const appPid = Number(launched.split(/\s+/).pop());
assert.ok(Number.isFinite(appPid) && appPid > 0, "failed to capture the app pid");
console.log("app pid:", appPid);

let exitCheckPassed = false;
let exitPath = "none";
let browser;
try {
  await waitFor(async () => {
    try {
      return (await fetch(HEALTH)).ok;
    } catch {
      return false;
    }
  }, { timeoutMs: 60_000, label: "packaged server health" });
  console.log("healthz ok");

  // attribution: the healthy listener must be OUR process tree
  const serverPid = listenerPid(PROD_PORT);
  assert.ok(serverPid, "nobody is listening on 9527 after healthz?");
  assert.ok(
    pidDescendsFrom(serverPid, appPid),
    `9527 listener pid ${serverPid} does not descend from app pid ${appPid} — wrong instance`,
  );
  console.log(`✓ 9527 owned by pid ${serverPid}, descended from the launched app`);

  // data isolation: files exist ONLY under the fresh homes
  const homeFiles = readdirSync(home);
  assert.ok(
    homeFiles.includes("conflux-v2.db"),
    `isolated home missing conflux-v2.db: ${homeFiles}`,
  );
  assert.ok(
    existsSync(join(userDataDir, "GPUCache")) || readdirSync(userDataDir).length > 0,
    "isolated --user-data-dir was not used — Electron fell back to the real profile",
  );
  console.log("✓ data and profile live under the isolated dirs");

  browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
  const ctx = browser.contexts()[0];
  const page = ctx.pages()[0] ?? (await ctx.newPage());

  // v2 workbench contract: the workspace tree API answers from the app origin,
  // the sidebar mounts, and the new-workspace entry is reachable.
  await waitFor(
    async () =>
      (await page.evaluate(async () => (await fetch("/workspace/tree").catch(() => null))?.ok)) ===
      true,
    { timeoutMs: 15_000, label: "workspace tree api from the renderer" },
  );
  await page.getByTestId("workspace-sidebar").waitFor({ timeout: 15_000 });
  await page.getByTestId("sidebar-new-workspace-btn").waitFor({ timeout: 10_000 });
  console.log("✓ packaged app opens the v2 workspace by default");

  await page.getByTestId("rail-graph-btn").click();
  await page.getByTestId("live-mesh-graph").waitFor({ timeout: 20_000 });
  console.log("✓ mesh graph view reachable");

  await page.getByTestId("rail-settings-btn").click();
  await page.getByTestId("settings-view").waitFor({ timeout: 20_000 });
  console.log("✓ settings view reachable");

  const fileVersion = ps(`(Get-Item '${psQuote(exe)}').VersionInfo.ProductVersion`).trim();
  console.log("running exe ProductVersion:", fileVersion);
  const expectedVersion = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
  assert.ok(fileVersion === expectedVersion || fileVersion === expectedVersion + ".0", "running version matches the package");

  // ---- explicit quit path, then wait -------------------------------------
  // Closing every PAGE target (Target.closeTarget) closes the real
  // BrowserWindows; with the E2E env set, the last window closing runs the
  // app's actual before-quit teardown. CDP Browser.close alone does NOT
  // close Electron windows — verified empirically on this very build.
  exitPath = "cdp-window-close";
  const pages = browser.contexts().flatMap((ctx) => ctx.pages());
  await Promise.all(pages.map((pg) => pg.close()));
  await browser.close().catch(() => {});
  browser = undefined;
  exitCheckPassed = await waitFor(
    async () => !pidAlive(appPid) && !(await portOpen(PROD_PORT)),
    { timeoutMs: 20_000, label: "graceful exit after Browser.close" },
  ).then(
    () => true,
    () => false,
  );
} finally {
  try {
    await browser?.close();
  } catch {}
  if (!exitCheckPassed && pidAlive(appPid)) {
    // FAILURE fallback — if this runs, the exit check above is recorded failed
    spawnSync("taskkill", ["/PID", String(appPid), "/T", "/F"], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 2000));
  }
}

// ---- post-exit proofs -------------------------------------------------------

if (!exitCheckPassed) {
  console.error(
    `✗ EXIT CHECK FAILED: graceful quit via ${exitPath} did not release the app; ` +
      "taskkill /F fallback was used — this run does NOT verify normal exit",
  );
}
assert.ok(!pidAlive(appPid), "app process must be gone");
assert.equal(await portOpen(PROD_PORT), false, "9527 must be released after exit");

const userDataAfter = snapshotUserData();
assert.equal(
  userDataAfter,
  userDataBefore,
  "real userData count/size changed during the run (coarse signal — investigate)",
);
console.log("✓ real userData count/size unchanged (coarse signal; isolation rests on paths + attribution)");

console.log(`exit: ${exitPath} (${exitCheckPassed ? "graceful, verified" : "FAILED, forced"})`);
console.log("ALL PACKAGED CHECKS " + (exitCheckPassed ? "PASSED" : "FAILED (exit)"));

rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
if (!exitCheckPassed) process.exitCode = 1;
