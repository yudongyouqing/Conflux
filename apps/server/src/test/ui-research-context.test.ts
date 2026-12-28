import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  auditUiResearchGrounding,
  computeResearchOverlap,
  detectUiResearchIntent,
  synthesizeResearchOutputs,
  type UiRepoFacts,
} from "@conflux/shared";
import { WEB_CONSOLE_ID } from "@conflux/shared";
import { makeDb } from "./helpers.js";
import { createProject } from "../core/projects.js";
import { ThreadManager, setThreadManager } from "../core/threads/executor.js";
import { getThread, insertThread } from "../core/threads/store.js";
import { getMessage, listMessages } from "../core/messages.js";
import { createRoom, summonRoomAgent } from "../core/rooms.js";
import { createWorkflow, startWorkflowRun } from "../core/workflows.js";
import { delegateTask, type DelegateTaskWaitResult } from "../core/delegation.js";
import {
  buildUiResearchContext,
  buildUiRepoFacts,
} from "../core/ui-research-context.js";
import { startHttpServer } from "../http/server.js";

const CLAUDE_SHIM = fileURLToPath(new URL("./managed-claude-shim.cjs", import.meta.url));

function cleanupDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
}

/** Minimal frontend-shaped fixture repo: tokens css + UI rules + components. */
function makeUiFixtureRepo(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "conflux-ui-research-"));
  mkdirSync(join(dir, "apps/web/src/components"), { recursive: true });
  writeFileSync(
    join(dir, "apps/web/src/index.css"),
    [
      ":root {",
      "  --tk-ink: 18 18 22;",
      "  --tk-paper: 249 249 251;",
      "  --tk-surface: 255 255 255;",
      "  --tk-accent: 18 18 22;",
      "  --tk-line: 234 235 240;",
      "}",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(dir, "CLAUDE.md"),
    [
      "# 指南",
      "## 通用",
      "无关内容，不应进入上下文。",
      "## 产品设计与动效红线",
      "- 禁止无意义的装饰性小字。",
      "- 界面克制，二级功能收纳进弹窗。",
      "## 其他",
      "别的内容。",
    ].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(dir, "apps/web/src/components/Dashboard.tsx"),
    'export function Dashboard() {\n  return <div className="bg-paper text-ink">overview</div>;\n}\n',
    "utf8",
  );
  writeFileSync(
    join(dir, "apps/web/src/components/AgentCard.tsx"),
    'export function AgentCard() {\n  return <div className="border-line">card</div>;\n}\n',
    "utf8",
  );
  return { dir, cleanup: () => cleanupDir(dir) };
}

function makeTestManager(db: ReturnType<typeof makeDb>["db"]) {
  const manager = new ThreadManager(db, {
    resolveLaunch: (_runtime, spec, opts) => ({
      executable: CLAUDE_SHIM,
      args: opts?.resumeThreadId ? ["--resume", opts.resumeThreadId] : [],
      cwd: spec.workdir,
      env: { ...process.env },
    }),
    rpcOptions: { requestTimeoutMs: 8000 },
  });
  setThreadManager(manager);
  return manager;
}

function insertExternalThread(
  db: ReturnType<typeof makeDb>["db"],
  id: string,
  workdir: string,
) {
  insertThread(db, {
    id,
    project_id: null,
    name: `thread-${id}`,
    kind: "external",
    runtime: "claude",
    host: "test-host",
    workdir,
  });
  return getThread(db, id)!;
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

const FIXTURE_FACTS: UiRepoFacts = {
  token_names: ["--tk-ink", "--tk-paper", "ink", "paper", "surface", "accent", "line"],
  component_names: ["Dashboard", "AgentCard"],
  component_paths: ["apps/web/src/components/Dashboard.tsx"],
  corpus: "bg-paper text-ink apps/web/src/components/dashboard.tsx parallelresearchcard",
};

test("detectUiResearchIntent: UI refinement research hits, backend tasks miss", () => {
  assert.equal(detectUiResearchIntent("研究仪表盘去 AI 味的视觉改进方案"), true);
  assert.equal(detectUiResearchIntent("audit the dashboard CSS and propose visual refinements"), true);
  assert.equal(detectUiResearchIntent("前端界面精修：把 AgentWorkbench 的布局打磨一下"), true);
  assert.equal(detectUiResearchIntent("review the tailwind theme and restyle the sidebar"), true);
  assert.equal(detectUiResearchIntent("audit the sql migrations under apps/server"), false);
  assert.equal(detectUiResearchIntent("研究数据库索引优化方案"), false);
  assert.equal(detectUiResearchIntent("refactor the delegation depth logic in core"), false);
  assert.equal(detectUiResearchIntent(""), false);
});

test("buildUiResearchContext extracts real tokens, UI rules, and matched component excerpts", () => {
  const { dir, cleanup } = makeUiFixtureRepo();
  try {
    const bundle = buildUiResearchContext(dir, "研究 Dashboard 仪表盘视觉精修方案")!;
    assert.ok(bundle, "bundle must be built for a frontend repo");
    assert.match(bundle.promptBlock ?? "", /<workspace_ui_context>/);
    assert.match(bundle.promptBlock ?? "", /--tk-ink/);
    assert.match(bundle.promptBlock ?? "", /Dashboard\.tsx/);
    assert.match(bundle.promptBlock ?? "", /禁止无意义的装饰性小字/);
    assert.ok(!bundle.promptBlock!.includes("无关内容"), "non-UI rule sections stay out");
    assert.match(bundle.promptBlock ?? "", /export function Dashboard/, "matched excerpt included");
    assert.ok(!bundle.promptBlock!.includes("export function AgentCard"), "unmatched files not excerpted");
    assert.equal(bundle.meta.injected, true);
    assert.ok(bundle.meta.token_count >= 5, "token names extracted");
    assert.ok(bundle.meta.component_count >= 2);
    assert.equal(bundle.meta.rule_count, 1);
    assert.ok(bundle.facts.token_names.includes("--tk-ink"));
    assert.ok(bundle.facts.token_names.includes("ink"));
    assert.ok(bundle.facts.component_names.includes("Dashboard"));
    assert.ok(bundle.facts.component_paths.includes("apps/web/src/components/Dashboard.tsx"));
  } finally {
    cleanup();
  }
});

test("buildUiResearchContext skips injection for repos without frontend signals", () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-ui-research-plain-"));
  try {
    writeFileSync(join(dir, "main.py"), "print('hi')\n", "utf8");
    const bundle = buildUiResearchContext(dir, "研究界面视觉精修方案");
    assert.ok(bundle, "bundle meta still returned");
    assert.equal(bundle!.promptBlock, null);
    assert.equal(bundle!.meta.injected, false);
    assert.equal(buildUiRepoFacts(dir).token_names.length, 0);
  } finally {
    cleanupDir(dir);
  }
});

test("repo context extraction respects strict byte budgets", () => {
  const { dir, cleanup } = makeUiFixtureRepo();
  try {
    const hugeVars = Array.from({ length: 6000 }, (_, i) => `  --tk-v${i}: ${i} ${i} ${i};`).join("\n");
    writeFileSync(join(dir, "apps/web/src/index.css"), `:root {\n${hugeVars}\n}`, "utf8");
    writeFileSync(
      join(dir, "apps/web/src/components/Dashboard.tsx"),
      'export function Dashboard() {\n  return <div className="bg-paper">x</div>;\n}\n'.repeat(3000),
      "utf8",
    );
    const bundle = buildUiResearchContext(dir, "研究 Dashboard 界面精修方案")!;
    assert.ok(bundle.promptBlock);
    assert.ok(
      Buffer.byteLength(bundle.promptBlock!, "utf8") <= 42_000,
      "prompt block stays bounded",
    );
    const tokenSrc = bundle.meta.sources.find((s) => s.kind === "tokens")!;
    assert.ok(tokenSrc.bytes <= 8 * 1024, "token excerpt capped");
    const compSrc = bundle.meta.sources.find((s) => s.kind === "component")!;
    assert.ok(compSrc.bytes <= 12 * 1024, "component excerpt capped");
    assert.ok(bundle.meta.total_bytes <= 40 * 1024 + 2 * 1024, "total budget respected");
  } finally {
    cleanup();
  }
});

test("context extraction is path-confined and never reads secrets", () => {
  const { dir, cleanup } = makeUiFixtureRepo();
  const outside = mkdtempSync(join(tmpdir(), "conflux-ui-outside-"));
  try {
    writeFileSync(join(outside, "Escaped.tsx"), "export const SECRET_MARKER_LEAKED = true;\n", "utf8");
    writeFileSync(join(outside, ".env"), "TOKEN=leak\n", "utf8");
    // Windows-safe directory junction pointing outside the workdir.
    symlinkSync(outside, join(dir, "apps/web/src/components/escape"), "junction");
    writeFileSync(join(dir, "apps/web/src/components/.env"), "SECRET=1\n", "utf8");

    const bundle = buildUiResearchContext(dir, "研究 Dashboard 界面精修")!;
    assert.ok(bundle.promptBlock);
    assert.ok(!bundle.promptBlock!.includes("SECRET_MARKER_LEAKED"), "junction escape blocked");
    assert.ok(!bundle.promptBlock!.includes("TOKEN=leak"));
    assert.ok(!bundle.promptBlock!.includes("SECRET=1"));
    assert.ok(
      !bundle.facts.component_paths.some((p) => p.includes("escape")),
      "escaped directory not listed",
    );
    assert.ok(!bundle.facts.component_paths.some((p) => p.endsWith(".env")));
  } finally {
    cleanup();
    cleanupDir(outside);
  }
});

test("grounding audit catches the de-anchored template output from the issue", () => {
  const degradedText = [
    "## Financial overview 改进方案",
    "- TRANSACTIONS 卡片改用 `bg-neutral-100/80`",
    "- HOUSING 与 GROCERIES 分类用 `text-emerald-700` 高亮",
    "- 订单 TXN-041 状态徽章改为 Total Balance 样式",
  ].join("\n");
  const verdict = auditUiResearchGrounding(degradedText, FIXTURE_FACTS);
  assert.equal(verdict.verdict, "degraded");
  assert.ok(verdict.raw_classes.includes("bg-neutral-100/80"));
  assert.ok(verdict.raw_classes.includes("text-emerald-700"));
  for (const entity of ["TRANSACTIONS", "HOUSING", "GROCERIES", "TXN-041", "Financial overview"]) {
    assert.ok(
      verdict.placeholder_entities.some((e) => e.toLowerCase() === entity.toLowerCase()),
      `placeholder ${entity} flagged`,
    );
  }
  assert.ok(verdict.reasons.length > 0);
});

test("grounding audit passes genuinely anchored Conflux output", () => {
  const groundedText = [
    "Dashboard.tsx 精修结论：",
    "- 主容器改用 bg-paper，标题用 text-ink，分割线 border-line",
    "- AgentCard 的状态徽章沿用 accent 体系",
    "- 动效仅调整 opacity 与 transform",
  ].join("\n");
  const verdict = auditUiResearchGrounding(groundedText, FIXTURE_FACTS);
  assert.equal(verdict.verdict, "anchored");
  assert.equal(verdict.raw_classes.length, 0);
  assert.equal(verdict.placeholder_entities.length, 0);
  assert.ok(verdict.referenced_tokens.length > 0);
  assert.ok(verdict.referenced_components.includes("Dashboard"));

  // Classes that genuinely exist in the repo corpus are not flagged.
  const corpusIncludes = {
    ...FIXTURE_FACTS,
    corpus: `${FIXTURE_FACTS.corpus} bg-neutral-100/80`,
  };
  assert.equal(
    auditUiResearchGrounding("迁移建议：保持 bg-neutral-100/80 不动", corpusIncludes).verdict,
    "anchored",
  );
});

test("overlap computation and deterministic synthesis with dedup + demotion", () => {
  const shared = [
    "- 主容器改用 bg-paper 降低底色对比",
    "- 标题统一 text-ink 并收紧字距",
    "- 分割线改用 border-line 并减少一层容器",
    "- 动效只保留 opacity 与 transform 的过渡",
    "- 空状态补一条简短说明文案",
    "- 次级操作收进弹出菜单",
    "- 数字统一等宽字体",
  ].join("\n");
  const a = `Agent A 结论\n${shared}\n- A 独有：把刷新按钮移到右上角`;
  const b = `Agent B 结论\n${shared}\n- B 独有：加载态改用骨架屏`;

  const overlap = computeResearchOverlap(a, b);
  assert.ok(overlap >= 0.55 && overlap <= 0.95, `overlap in expected band, got ${overlap}`);

  const synthesis = synthesizeResearchOutputs(
    [
      { id: "a", label: "A", text: a },
      { id: "b", label: "B", text: b },
      {
        id: "c",
        label: "C",
        text: "- TRANSACTIONS 改用 bg-neutral-100/80\n- HOUSING 用 text-emerald-700",
      },
    ],
    FIXTURE_FACTS,
  );
  assert.ok(synthesis.max_overlap >= 0.55, "pairwise overlap surfaced");
  assert.ok(synthesis.merged_items.some((i) => i.includes("右上角")), "A unique kept");
  assert.ok(synthesis.merged_items.some((i) => i.includes("骨架屏")), "B unique kept");
  assert.ok(synthesis.duplicates_collapsed >= 7, "shared items collapsed");
  assert.deepEqual(
    synthesis.demoted.map((d) => d.id),
    ["c"],
    "de-anchored output demoted",
  );
  assert.equal(synthesis.per_output.find((o) => o.id === "c")!.verdict.verdict, "degraded");
  assert.ok(!synthesis.merged_items.some((i) => i.includes("TRANSACTIONS")), "degraded items excluded");
});

test("delegateTask auto-injects repo UI context for UI research briefs and audits the echo result", async () => {
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupRepo } = makeUiFixtureRepo();
  const manager = makeTestManager(db);
  try {
    insertExternalThread(db, "orch-ui", dir);
    const res = (await delegateTask(db, manager, "orch-ui", {
      runtime: "claude",
      cwd: dir,
      brief: "研究 Dashboard 仪表盘去 AI 味的视觉精修方案",
      wait_seconds: 20,
    })) as DelegateTaskWaitResult;
    assert.equal(res.status, "completed");
    assert.equal(res.timed_out, false);

    const promptRow = db
      .prepare(`SELECT payload_json FROM thread_events WHERE run_id = ? AND type = 'user'`)
      .get(res.run_id) as { payload_json: string };
    const prompt = String(JSON.parse(promptRow.payload_json).text);
    assert.match(prompt, /<delegation_guardrails>/);
    assert.match(prompt, /<workspace_ui_context>/);
    assert.match(prompt, /--tk-ink/);
    assert.match(prompt, /export function Dashboard/);

    assert.ok(res.ui_context?.injected, "ui context meta surfaced");
    assert.ok(res.ui_context!.sources.some((s) => s.kind === "tokens"));
    assert.ok(res.ui_context!.sources.some((s) => s.kind === "component"));
    // The shim echoes the prompt back: quoting injected material stays anchored.
    assert.equal(res.ui_grounding?.verdict, "anchored");

    // Non-UI brief: no injection, no audit.
    const plain = (await delegateTask(db, manager, "orch-ui", {
      runtime: "claude",
      cwd: dir,
      mode: "read_only",
      brief: "审计目录结构，不改任何文件",
      wait_seconds: 20,
    })) as DelegateTaskWaitResult;
    assert.equal(plain.status, "completed");
    const plainRow = db
      .prepare(`SELECT payload_json FROM thread_events WHERE run_id = ? AND type = 'user'`)
      .get(plain.run_id) as { payload_json: string };
    const plainPrompt = String(JSON.parse(plainRow.payload_json).text);
    assert.ok(!plainPrompt.includes("<workspace_ui_context>"));
    assert.equal(plain.ui_context, null);
    assert.equal(plain.ui_grounding, null);

    // Explicit off suppresses even a UI brief; explicit on forces injection.
    const off = (await delegateTask(db, manager, "orch-ui", {
      runtime: "claude",
      cwd: dir,
      mode: "read_only",
      brief: "研究仪表盘去 AI 味方案",
      ui_context: "off",
      wait_seconds: 20,
    })) as DelegateTaskWaitResult;
    assert.equal(off.ui_context, null);
    const forced = (await delegateTask(db, manager, "orch-ui", {
      runtime: "claude",
      cwd: dir,
      mode: "read_only",
      brief: "梳理所有模块",
      ui_context: "on",
      wait_seconds: 20,
    })) as DelegateTaskWaitResult;
    assert.ok(forced.ui_context?.injected, "on forces injection for non-UI briefs");
  } finally {
    await manager.shutdown();
    setThreadManager(null);
    cleanup();
    cleanupRepo();
  }
});

test("room summon injects UI context for UI research prompts into the framed question", async () => {
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupRepo } = makeUiFixtureRepo();
  try {
    const room = createRoom(db, { name: "UI Room", members: [] });
    const executor = insertExternalThread(db, "ui-worker", dir);
    const summoned = await summonRoomAgent(db, {
      room_id: room.id,
      executor_thread_id: executor.id,
      prompt: "研究仪表盘视觉精修方案",
    });
    const msg = getMessage(db, summoned.message_id)!;
    assert.match(msg.question, /\[房间「UI Room」任务 #\d+\]/);
    assert.match(msg.question, /<workspace_ui_context>/);
    assert.match(msg.question, /--tk-ink/);

    const plain = await summonRoomAgent(db, {
      room_id: room.id,
      executor_thread_id: executor.id,
      prompt: "梳理数据库表结构",
    });
    const plainMsg = getMessage(db, plain.message_id)!;
    assert.ok(!plainMsg.question.includes("<workspace_ui_context>"));
  } finally {
    cleanup();
    cleanupRepo();
  }
});

test("workflow agent steps receive UI context for UI research prompts", async () => {
  const { db, cleanup } = makeDb();
  const { dir, cleanup: cleanupRepo } = makeUiFixtureRepo();
  try {
    const proj = await createProject(db, { root_path: dir, name: "UI Proj" });
    const worker = insertExternalThread(db, "wf-worker", dir);
    const wf = createWorkflow(db, {
      name: "UI Research WF",
      project_id: proj.id,
      steps: [
        {
          key: "research",
          title: "界面研究",
          kind: "agent",
          target_thread_id: worker.id,
          prompt_template: "研究仪表盘去 AI 味方案：{{input}}",
          depends_on: [],
        },
      ],
    });
    await startWorkflowRun(db, wf.id, { input: "给出精修建议", initiated_by: WEB_CONSOLE_ID });
    const msgs = listMessages(db, { to: worker.id, limit: 5 });
    assert.ok(
      msgs.some((m) => m.question.includes("<workspace_ui_context>") && m.question.includes("--tk-ink")),
      "workflow step prompt carries repo context",
    );
  } finally {
    cleanup();
    cleanupRepo();
  }
});

test("POST /ui-research/audit returns verdicts, overlap, synthesis and context preview", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "conflux-ui-audit-http-"));
  const { dir, cleanup: cleanupRepo } = makeUiFixtureRepo();
  try {
    const port = await getFreePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const app = await startHttpServer({
      host: "127.0.0.1",
      port,
      overrideDataDir: dataDir,
      discoveryOptions: { enabled: false },
      threadManagerOptions: {
        resolveLaunch: (_runtime, spec) => ({
          executable: CLAUDE_SHIM,
          args: [],
          cwd: spec.workdir,
          env: { ...process.env },
        }),
      },
    });
    try {
      const projRes = await fetch(`${baseUrl}/projects`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID },
        body: JSON.stringify({ root_path: dir, name: "AuditProj" }),
      });
      assert.equal(projRes.status, 201);
      const { project } = (await projRes.json()) as { project: { id: number } };
      const thRes = await fetch(`${baseUrl}/threads`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID },
        body: JSON.stringify({ project_id: project.id, name: "ui-audit", runtime: "claude" }),
      });
      assert.equal(thRes.status, 201);
      const { thread } = (await thRes.json()) as { thread: { id: string } };

      const auditRes = await fetch(`${baseUrl}/ui-research/audit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID },
        body: JSON.stringify({
          thread_id: thread.id,
          prompt: "研究仪表盘去 AI 味的视觉精修方案",
          outputs: [
            {
              id: "a",
              label: "Worker A",
              text: "- 主容器改用 bg-paper，标题 text-ink\n- 分割线 border-line",
            },
            {
              id: "b",
              label: "Worker B",
              text: "- TRANSACTIONS 卡片用 bg-neutral-100/80\n- HOUSING 用 text-emerald-700",
            },
            {
              id: "c",
              label: "Worker C (raw classes only)",
              text: "- Dashboard 卡片改用 bg-neutral-100/80 和 text-emerald-700，弹窗背景 bg-white",
            },
          ],
        }),
      });
      assert.equal(auditRes.status, 200);
      const body = (await auditRes.json()) as {
        ui_task: boolean;
        workdir: string;
        context: { injected: boolean; token_count: number } | null;
        audit: {
          per_output: Array<{
            id: string;
            verdict: { verdict: string; raw_classes: string[] };
          }>;
          demoted: Array<{ id: string }>;
          max_overlap: number;
          merged_items: string[];
        };
      };
      assert.equal(body.ui_task, true);
      assert.equal(body.context?.injected, true);
      assert.ok((body.context?.token_count ?? 0) >= 5);
      assert.equal(body.audit.per_output.find((o) => o.id === "a")!.verdict.verdict, "anchored");
      assert.equal(body.audit.per_output.find((o) => o.id === "b")!.verdict.verdict, "degraded");
      const rawOnly = body.audit.per_output.find((o) => o.id === "c")!;
      assert.equal(
        rawOnly.verdict.verdict,
        "degraded",
        "raw-class-only output must be caught even when buildUiResearchContext ran",
      );
      assert.ok(rawOnly.verdict.raw_classes.includes("bg-neutral-100/80"));
      assert.ok(rawOnly.verdict.raw_classes.includes("text-emerald-700"));
      assert.ok(rawOnly.verdict.raw_classes.includes("bg-white"));
      assert.deepEqual(
        body.audit.demoted.map((d) => d.id),
        ["b", "c"],
      );
      assert.ok(body.audit.merged_items.some((i) => i.includes("bg-paper")));

      // Non-UI prompt short-circuits with ui_task=false and no file reads needed.
      const nonUi = await fetch(`${baseUrl}/ui-research/audit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID },
        body: JSON.stringify({ thread_id: thread.id, prompt: "梳理数据库表结构", outputs: [] }),
      });
      assert.equal(nonUi.status, 200);
      assert.equal(((await nonUi.json()) as { ui_task: boolean }).ui_task, false);

      const missing = await fetch(`${baseUrl}/ui-research/audit`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID },
        body: JSON.stringify({ thread_id: "no-such-thread", prompt: "研究仪表盘", outputs: [] }),
      });
      assert.equal(missing.status, 404);
    } finally {
      await app.close();
    }
  } finally {
    cleanupDir(dataDir);
    cleanupRepo();
  }
});
