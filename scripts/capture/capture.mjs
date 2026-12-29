#!/usr/bin/env node
/** Seed an isolated database, capture the real v0.4.0 UI, and stop every owned process. */
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import services from "../e2e/dev-services.cjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PORT = String(19600 + Math.floor(Math.random() * 300));
const VITE_PORT = String(5200 + Math.floor(Math.random() * 200));
const OUT = process.env.CONFLUX_CAPTURE_OUT || join(ROOT, "docs/assets/screenshots");
const home = mkdtempSync(join(tmpdir(), "conflux-capture-"));
const children = [];
let browser;

try {
  console.log("fixture:", home);
  execFileSync(
    process.execPath,
    [join(ROOT, "scripts/capture/seed-fixture.mjs"), home, "--showcase"],
    { cwd: ROOT, stdio: "inherit" },
  );
  mkdirSync(OUT, { recursive: true });
  const launch = (args, cwd, env) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: "ignore",
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    children.push(child);
    return child;
  };
  // Start an isolated HTTP server with discovery & federation disabled so real CLI homes never leak into screenshots.
  const server = launch(
    ["--import", "tsx", join(ROOT, "scripts/capture/capture-server.ts")],
    ROOT,
    { CONFLUX_HOME: home, CONFLUX_PORT: PORT },
  );
  const vite = launch(
    [join(ROOT, "node_modules/vite/bin/vite.js"), "--port", VITE_PORT, "--strictPort", "--host", "127.0.0.1"],
    join(ROOT, "apps/web"),
    { VITE_API_TARGET: "http://127.0.0.1:" + PORT },
  );
  await Promise.all([
    services.waitForService({ name: "capture server", url: "http://127.0.0.1:" + PORT + "/healthz" }, server),
    services.waitForService({ name: "capture web", url: "http://127.0.0.1:" + VITE_PORT + "/" }, vite),
  ]);
  const graphResp = await fetch("http://127.0.0.1:" + PORT + "/graph").then((r) => r.json());
  console.log("graph nodes:", graphResp.nodes?.map((n) => `${n.id}(live=${n.live})`));

  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
  // Sanitize host/IP/temp paths in showcase screenshots so personal machine metadata never leaks.
  const projectsPrefix = join(home, "projects");
  const sanitizePath = (p) =>
    typeof p === "string" && p.startsWith(projectsPrefix)
      ? "/workspace" + p.slice(projectsPrefix.length).replace(/\\/g, "/")
      : p;
  await page.route("**/system/network*", async (route) => {
    const resp = await route.fetch();
    const json = await resp.json();
    await route.fulfill({
      response: resp,
      json: {
        ...json,
        hostname: "dev-box",
        port: 9527,
        preferred_ip: "127.0.0.1",
        recommended_host: "localhost",
        lan_ip: null,
        tailscale_ip: null,
        tailscale_dns: null,
        mcp_url: "http://127.0.0.1:9527/mcp",
        interfaces: [],
      },
    });
  });
  await page.route("**/workspace/tree*", async (route) => {
    const resp = await route.fetch();
    const json = await resp.json();
    if (Array.isArray(json.projects)) {
      json.projects = json.projects.map((p) => ({
        ...p,
        root_path: sanitizePath(p.root_path),
      }));
    }
    if (Array.isArray(json.threads)) {
      json.threads = json.threads.map((t) => ({
        ...t,
        host: t.host === "mac-studio" ? "mac-studio" : "dev-box",
        workdir: sanitizePath(t.workdir),
      }));
    }
    await route.fulfill({ response: resp, json });
  });
  await page.route("**/graph*", async (route) => {
    const resp = await route.fetch();
    const json = await resp.json();
    if (Array.isArray(json.nodes)) {
      json.nodes = json.nodes.map((n) => ({
        ...n,
        host: n.host === "mac-studio" ? "mac-studio" : "dev-box",
        workdir: sanitizePath(n.workdir),
      }));
    }
    await route.fulfill({ response: resp, json });
  });
  await page.route("**/threads", async (route) => {
    const resp = await route.fetch();
    const json = await resp.json();
    if (Array.isArray(json.threads)) {
      json.threads = json.threads.map((t) => ({
        ...t,
        host: t.host === "mac-studio" ? "mac-studio" : "dev-box",
        workdir: sanitizePath(t.workdir),
      }));
    }
    await route.fulfill({ response: resp, json });
  });
  await page.goto("http://127.0.0.1:" + VITE_PORT, { waitUntil: "domcontentloaded" });
  const settle = async () => {
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(350);
  };
  const shot = async (name) => {
    await settle();
    await page.screenshot({ path: join(OUT, name) });
  };
  const setTheme = async (testId) => {
    await page.getByTestId("rail-settings-btn").click();
    await page.getByTestId(testId).click();
    await settle();
  };
  const openGraph = async () => {
    await page.getByTestId("rail-graph-btn").click();
    await page.getByTestId("mesh-node-cap-claude-conflux").waitFor();
    await settle();
  };
  const openWorkbench = async () => {
    await openGraph();
    await page.getByTestId("node-enter-cap-claude-conflux").click();
    await page.getByTestId("agent-workbench").first().waitFor();
    // Open right split pane if not already visible so the full workspace layout is shown
    const splitRight = page.getByTestId("workspace-split-right");
    if ((await splitRight.count()) === 0) {
      const splitBtn = page.getByTestId("split-toggle-btn");
      if ((await splitBtn.count()) > 0) {
        await splitBtn.click();
      }
    }
    await settle();
  };

  // Dark theme (default charcoal monochrome)
  await setTheme("theme-preset-暗黑（默认）");
  await page.getByText("dev-box · 本机").first().waitFor();
  await openWorkbench();
  await shot("workbench-dark.png");
  await openGraph();
  await shot("graph-dark.png");
  await page.getByTestId("rail-history-btn").click();
  await page.getByTestId("call-history-modal").waitFor();
  await shot("messages-dark.png");

  // Light theme (crisp monochrome, preinstalled conflux.theme-pack)
  await page.reload({ waitUntil: "domcontentloaded" });
  await setTheme("plugin-theme-preset-light");
  await page.getByText("dev-box · 本机").first().waitFor();
  await openWorkbench();
  await shot("workbench-light.png");
  await openGraph();
  await shot("graph-light.png");
  await page.getByTestId("rail-history-btn").click();
  await page.getByTestId("call-history-modal").waitFor();
  await shot("messages-light.png");

  console.log("captured ->", OUT);
} finally {
  try {
    await browser?.close();
  } finally {
    await Promise.all(children.map((child) => services.stopChild(child)));
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Windows SQLite WAL handle may release asynchronously after child termination.
    }
  }
}
process.exit(0);
