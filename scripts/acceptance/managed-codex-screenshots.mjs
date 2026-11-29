// Browser acceptance harness for the managed Codex thread panel — REAL layout
// in chromium (jsdom cannot validate it), shim-backed app-server (no real
// model). Boots an isolated server (own CONFLUX_HOME, CODEX_PATH pointed at
// the test shim), creates one project + managed Codex thread through the v2
// HTTP API, drives it through three states, and screenshots the agent
// workbench on desktop + narrow viewports:
//
//   waiting-approval  (prompt text carries @approval)
//   running           (@hold keeps the turn in flight)
//   stopped           (official stop while the workbench stays open — the
//                      persisted-view path: history readable, sidebar dot
//                      goes neutral)
//
// Usage: node scripts/acceptance/managed-codex-screenshots.mjs [outDir]
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { chromium } from "playwright";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PORT = 9531;
const BASE = `http://127.0.0.1:${PORT}`;
const SHIM = join(ROOT, "apps", "server", "src", "test", "managed-codex-shim.cjs");
const OUT = resolve(process.cwd(), process.argv[2] ?? "managed-panel-shots");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, what, ms = 20000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(250);
  }
}

async function api(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: { "content-type": "application/json" },
    // Fastify rejects an empty body when content-type is JSON — send {} for
    // body-less POSTs (stop/resume/interrupt) instead of dropping the header.
    body: body === undefined && method === "GET" ? undefined : JSON.stringify(body ?? {}),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : undefined;
}

const detailOf = (threadId) => api("GET", `/threads/${threadId}`);

if (!existsSync(join(ROOT, "apps/web/dist/index.html"))) {
  throw new Error("Build the web application before capturing: npm run build -w apps/web");
}

let browser;
const home = mkdtempSync(join(tmpdir(), "conflux-shots-home-"));
const project = mkdtempSync(join(tmpdir(), "conflux-shots-proj-"));
mkdirSync(OUT, { recursive: true });
const serverLog = createWriteStream(join(OUT, "server.log"));

const server = spawn(process.execPath, ["--import", "tsx", "src/index.ts", "serve", "--port", String(PORT)], {
  cwd: join(ROOT, "apps", "server"),
  env: {
    ...process.env,
    CONFLUX_HOME: home,
    CODEX_PATH: SHIM,
  },
  stdio: ["ignore", "pipe", "pipe"],
});
server.stdout.pipe(serverLog);
server.stderr.pipe(serverLog);

try {
  await waitFor(
    async () => (await fetch(`${BASE}/healthz`).catch(() => null))?.ok,
    "server healthz",
  );
  console.log("server up on", BASE);

  // ---- one project + one managed Codex thread ----
  const { project: proj } = await api("POST", "/projects", {
    root_path: project,
    name: "shots-proj",
  });
  const { thread } = await api("POST", "/threads", {
    project_id: proj.id,
    name: "截图验收助手",
    runtime: "codex",
    instructions: "截图验收：简短作答。",
  });
  const threadId = thread.id;
  await waitFor(async () => {
    const d = await detailOf(threadId);
    return ["idle", "running", "waiting_approval"].includes(d.thread.state) ? d : undefined;
  }, "managed thread attached");
  console.log("managed thread", threadId);

  // ---- browser ----
  browser = await chromium.launch();
  const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const narrow = await browser.newContext({ viewport: { width: 390, height: 844 } });

  // The v2 shell keeps the sidebar in-flow and the workbench opens in split
  // mode by default. Narrow viewports fold the sidebar down to the icon rail
  // and turn the split off — the real one-handed posture — so the chat
  // timeline dominates the shot instead of the companion tool pane.
  async function openWorkbench(p) {
    await p.goto(BASE);
    await p.getByTestId(`sidebar-thread-${threadId}`).click();
    await p.getByTestId("agent-workbench").waitFor({ timeout: 20000 });
    await p.getByTestId("workbench-timeline").waitFor({ timeout: 20000 });
    if ((p.viewportSize()?.width ?? 0) < 700) {
      await p.getByTestId("rail-sidebar-toggle-btn").click();
      await p.getByTestId("split-toggle-btn").click();
      await sleep(400);
    }
  }

  const page = await desktop.newPage();
  await openWorkbench(page);
  console.log("workbench open");

  const shoot = async (state, p) => {
    const file = join(OUT, `${state}.png`);
    await p.screenshot({ path: file });
    console.log("shot", file);
  };

  // ---- state 1: waiting-approval ----
  await api("POST", `/threads/${threadId}/prompt`, {
    prompt: "@approval 运行示例命令 node shim-tool.cjs run",
  });
  await waitFor(
    async () => (await detailOf(threadId)).pending_approvals.length > 0,
    "pending approval",
  );
  await waitFor(async () => (await page.getByText("等待审批").count()) > 0, "approval badge");
  await sleep(500);
  await shoot("waiting-approval-desktop", page);
  const phone = await narrow.newPage();
  await openWorkbench(phone);
  await waitFor(async () => (await phone.getByText("等待审批").count()) > 0, "approval badge (narrow)");
  await shoot("waiting-approval-narrow", phone);

  const approval = (await detailOf(threadId)).pending_approvals[0];
  await api("POST", `/threads/${threadId}/approvals/${approval.id}`, { decision: "accept" });
  await waitFor(
    async () =>
      (await detailOf(threadId)).runs.some((r) => r.state === "completed"),
    "approved turn completed",
  );

  // ---- state 2: running (held turn) ----
  // The waiting-approval state ALSO shows 执行中 (the turn is held across
  // approvals), so "badge says 执行中" alone is ambiguous — wait until the
  // approval card is gone AND the API reports a fresh in-flight run.
  await api("POST", `/threads/${threadId}/prompt`, { prompt: "@hold 长任务进行中" });
  await waitFor(
    async () => {
      const d = await detailOf(threadId);
      return (
        d.pending_approvals.length === 0 &&
        d.runs.some((r) => ["submitting", "running", "waiting_approval"].includes(r.state))
      );
    },
    "approval card gone + active turn",
  );
  await waitFor(async () => (await page.getByText("执行中").count()) > 0, "running badge");
  await sleep(500);
  await shoot("running-desktop", page);
  // narrow page keeps polling the same thread — its badge flips too (same
  // disambiguation: the approval card must be gone there as well)
  await waitFor(
    async () =>
      (await phone.getByText("等待审批").count()) === 0 && (await phone.getByText("执行中").count()) > 0,
    "running badge (narrow)",
  );
  await shoot("running-narrow", phone);

  // ---- state 3: stopped while the workbench stays open ----
  await api("POST", `/threads/${threadId}/stop`);
  await waitFor(
    async () => (await detailOf(threadId)).thread.state === "stopped",
    "thread stopped",
  );
  await sleep(600);
  await shoot("stopped-desktop", page);
  await shoot("stopped-narrow", phone);

  writeFileSync(
    join(OUT, "README.txt"),
    [
      "managed Codex thread workbench acceptance shots (shim-backed, isolated CONFLUX_HOME)",
      `thread ${threadId} / project ${proj.id}`,
      "states: waiting-approval / running (@hold) / stopped (workbench left open)",
      "viewports: desktop 1280x800, narrow 390x844",
    ].join("\n"),
  );
  console.log("DONE ->", OUT);
} finally {
  try {
    await browser?.close();
  } finally {
    server.kill();
    await new Promise((r) => setTimeout(r, 800));
    if (server.exitCode === null) server.kill("SIGKILL");
    serverLog.close();
    try {
      rmSync(home, { recursive: true, force: true });
      rmSync(project, { recursive: true, force: true });
    } catch {
      // Windows may hold handles briefly; leftovers stay in %TEMP%
    }
  }
}
