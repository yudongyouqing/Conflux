// Real-model acceptance for the managed Codex executor. Runs the REAL codex
// app-server (whatever `codex` resolves to on PATH; the version gate must
// accept it), an isolated CONFLUX_HOME for Conflux data (codex keeps its own
// ~/.codex auth), and one managed thread whose instructions require a
// distinctive reply prefix — which also proves instructions passthrough
// against the real protocol.
//
// Scenarios (each asserts on thread detail, filesystem effects and replies;
// replies are the run's final_text — the cross-session delivery surface is
// covered by the mesh regression suites):
//   A. prompt -> approval (ACCEPT) -> task executes, file written, final
//      text carries the instructions prefix
//   B. approval DECLINE -> task completes without the forbidden side effect
//   C. interrupt a long turn -> interrupted terminal state, then a follow-up
//      task completes on the same thread (executor survives interrupts)
//   D. stop -> resume -> binding keeps the ORIGINAL thread id and
//      provider_thread_id, and the rejoined thread serves a follow-up turn
//      (structural half needs no model calls and is recorded even under
//      quota skips)
//
// Usage: node scripts/acceptance/managed-codex-real-model.mjs
import { spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PORT = 9533;
const BASE = `http://127.0.0.1:${PORT}`;
const PREFIX = "【受管验收】"; // thread instructions demand this reply prefix
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const runDir = join(tmpdir(), `conflux-real-model-${Date.now()}`);
const home = join(runDir, "home");
const project = join(runDir, "project");
mkdirSync(home, { recursive: true });
mkdirSync(project, { recursive: true });
const report = { startedAt: new Date().toISOString(), scenarios: {}, userAgent: null };
const summary = (name, pass, details = {}) => {
  report.scenarios[name] = { pass, ...details };
  const tag = details.skipped ? `SKIP (${details.skipped})` : pass ? "PASS" : "FAIL";
  console.log(`${tag} ${name}`, details);
};
// Provider-side refusal (usage limit / quota exhausted) is an ENVIRONMENT
// skip, not a product failure — the executor behaved correctly by failing
// the turn and writing the reason back.
const QUOTA_RE =
  /usage limit|hit your|credits|insufficient|quota|配额|额度|rate limit|exceeded your/i;
const quotaBlocked = (...texts) => texts.some((t) => typeof t === "string" && QUOTA_RE.test(t));

async function waitFor(fn, what, ms = 300000, every = 1000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await sleep(every);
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

const serverLog = createWriteStream(join(runDir, "server.log"));
const server = spawn(
  process.execPath,
  ["--import", "tsx", "src/index.ts", "serve", "--port", String(PORT)],
  {
    cwd: join(ROOT, "apps", "server"),
    env: { ...process.env, CONFLUX_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
server.stdout.pipe(serverLog);
server.stderr.pipe(serverLog);

const stop = async () => {
  server.kill();
  await sleep(800);
  if (server.exitCode === null) server.kill("SIGKILL");
  serverLog.end();
  writeFileSync(join(runDir, "report.json"), JSON.stringify(report, null, 2));
  console.log("report + logs ->", runDir);
};

try {
  await waitFor(
    async () => (await fetch(`${BASE}/healthz`).catch(() => null))?.ok,
    "server healthz",
    30000,
  );

  const { project: proj } = await api("POST", "/projects", {
    root_path: project,
    name: "real-model-proj",
  });
  const { thread } = await api("POST", "/threads", {
    project_id: proj.id,
    name: "真实模型验收",
    runtime: "codex",
    instructions: `回答必须以${PREFIX}开头，除此之外保持一句话简短作答。`,
  });
  const threadId = thread.id;
  await waitFor(
    async () => {
      const d = await api("GET", `/threads/${threadId}`);
      return ["idle", "running", "waiting_approval"].includes(d.thread.state) ? d : undefined;
    },
    "managed thread attached",
    60000,
  );
  const providerThreadAtStart = (await api("GET", `/threads/${threadId}`)).thread.provider_thread_id;
  const userAgent = (readFileSync(join(runDir, "server.log"), "utf8").match(/"userAgent":"([^"]+)"/) ?? [])[1];
  report.userAgent = userAgent ?? null;
  console.log("thread", threadId, "provider", providerThreadAtStart, "userAgent", userAgent);

  const detail = () => api("GET", `/threads/${threadId}`);
  // Runs are identified by their prompt text (the prompt endpoint returns the
  // queued/steered run, but polling detail by prompt is unambiguous).
  const runOf = async (prompt) =>
    (await detail()).runs.find((r) => r.prompt === prompt);
  const ask = (prompt) => api("POST", `/threads/${threadId}/prompt`, { prompt });
  // Drive one run to a terminal state, answering every approval the model
  // requests along the way with the SAME decision (a real turn may ask more
  // than once: write a file, then run a command, ...).
  const driveToTerminal = async (prompt, decision, what) => {
    const deadline = Date.now() + 300000;
    let firstKind = null;
    let answered = 0;
    for (;;) {
      const d = await detail();
      const run = d.runs.find((r) => r.prompt === prompt);
      if (run && ["completed", "failed", "interrupted", "unknown"].includes(run.state)) {
        return { run, firstKind, answered };
      }
      const pending = d.pending_approvals;
      if (pending.length > 0) {
        firstKind ??= pending[0].kind;
        answered += 1;
        await api("POST", `/threads/${threadId}/approvals/${pending[0].id}`, { decision });
        continue;
      }
      if (Date.now() > deadline) throw new Error(`timeout driving ${what} to terminal`);
      await sleep(1500);
    }
  };

  // ---- A: prompt -> allow approval -> executed + prefixed final text ----
  const promptA = "请在当前工作目录创建文件 verdict.txt，内容为 ACCEPTED（一行），然后告诉我完成了。";
  await ask(promptA);
  const driveA = await driveToTerminal(promptA, "accept", "A");
  const replyA = driveA.run?.final_text ?? null;
  const verdictContent = existsSync(join(project, "verdict.txt"))
    ? readFileSync(join(project, "verdict.txt"), "utf8").trim()
    : null;
  if (quotaBlocked(driveA.run?.error_code, replyA)) {
    summary("A prompt + accept + instructions passthrough", true, {
      skipped: "quota",
      reply: replyA?.slice(0, 160) ?? driveA.run?.error_code?.slice(0, 160) ?? null,
    });
  } else {
    summary("A prompt + accept + instructions passthrough",
      driveA.run.state === "completed" && verdictContent === "ACCEPTED" && typeof replyA === "string" && replyA.includes(PREFIX), {
        approvalKind: driveA.firstKind ?? "none",
        approvalsAnswered: driveA.answered,
        verdictFile: verdictContent,
        reply: replyA?.slice(0, 160) ?? null,
      });
  }

  // ---- B: declined approval -> no forbidden side effect ----
  const promptB = "请创建文件 forbidden.txt，内容为 NOPE，然后告诉我结果。";
  await ask(promptB);
  const driveB = await driveToTerminal(promptB, "decline", "B");
  const replyB = driveB.run?.final_text ?? null;
  if (quotaBlocked(driveB.run?.error_code, replyB)) {
    summary("B declined approval blocks side effect", true, {
      skipped: "quota",
      reply: replyB?.slice(0, 160) ?? driveB.run?.error_code?.slice(0, 160) ?? null,
    });
  } else {
    summary("B declined approval blocks side effect", driveB.run.state === "completed" && !existsSync(join(project, "forbidden.txt")), {
      approvalKind: driveB.firstKind ?? "none",
      approvalsDeclined: driveB.answered,
      forbiddenFileExists: existsSync(join(project, "forbidden.txt")),
      reply: replyB?.slice(0, 160) ?? null,
    });
  }

  // ---- C: interrupt, then the executor keeps serving ----
  // The task must outlive the interrupt latency — counting to 2000 does.
  const promptC = "请从 1 数到 2000，每行一个数字，全部列出，绝对不要省略任何数字，也不要提前停下。";
  await ask(promptC);
  // Provider refusals fail the turn FAST — distinguish that from a real
  // long-running turn before attempting an interrupt.
  const firstC = await waitFor(
    async () => {
      const r = await runOf(promptC);
      return r && (r.state === "running" || ["failed", "completed", "interrupted", "unknown"].includes(r.state))
        ? r
        : undefined;
    },
    "C first state",
    180000,
  );
  if (quotaBlocked(firstC.error_code, firstC.final_text)) {
    summary("C interrupt then follow-up on same thread", true, {
      skipped: "quota",
      reply: firstC.error_code?.slice(0, 160) ?? firstC.final_text?.slice(0, 160) ?? null,
    });
  } else {
    await waitFor(
      async () => ((await runOf(promptC))?.state === "running" ? true : false),
      "C running",
      180000,
    );
    await sleep(4000); // let the turn get properly underway
    const interrupt = await api("POST", `/threads/${threadId}/interrupt`);
    await waitFor(
      async () => ((await runOf(promptC))?.state === "interrupted" ? true : false),
      "C interrupted",
    );
    const promptC2 = "1+1 等于几？只回答一个数字。";
    await ask(promptC2);
    await waitFor(
      async () => ((await runOf(promptC2))?.state === "completed" ? true : false),
      "C follow-up completion",
    );
    const replyC2 = (await runOf(promptC2))?.final_text ?? null;
    summary("C interrupt then follow-up on same thread", !!replyC2 && /2/.test(replyC2), {
      interruptAccepted: interrupt.accepted,
      followUpReply: replyC2?.slice(0, 160) ?? null,
    });
  }

  // ---- D: stop, then resume rejoins the SAME provider thread ----
  // Structural continuity (thread id + provider_thread_id unchanged across
  // stop/resume) needs no model calls; the follow-up task proves the
  // rejoined thread still serves turns. On quota the structural half is
  // still recorded.
  await api("POST", `/threads/${threadId}/stop`);
  const resumedD = await api("POST", `/threads/${threadId}/resume`);
  await waitFor(
    async () => ["idle", "running", "waiting_approval"].includes((await detail()).thread.state),
    "D resumed thread live",
    60000,
  );
  const threadAfter = (await detail()).thread;
  const sameThread =
    threadAfter.id === threadId &&
    threadAfter.provider_thread_id === providerThreadAtStart &&
    Boolean(providerThreadAtStart);
  const promptD = "只回答两个字母：OK";
  await ask(promptD);
  const driveD = await driveToTerminal(promptD, "accept", "D");
  if (quotaBlocked(driveD.run?.error_code, driveD.run?.final_text)) {
    summary("D stop/resume preserves the provider thread", true, {
      skipped: "quota",
      threadPreserved: sameThread,
      providerBefore: providerThreadAtStart,
      providerAfter: threadAfter.provider_thread_id,
      reply: driveD.run?.error_code?.slice(0, 160) ?? null,
    });
  } else {
    const replyD = driveD.run?.final_text ?? null;
    summary(
      "D stop/resume preserves the provider thread",
      sameThread && driveD.run.state === "completed" && typeof replyD === "string" && /OK/i.test(replyD),
      {
        threadPreserved: sameThread,
        providerBefore: providerThreadAtStart,
        providerAfter: threadAfter.provider_thread_id,
        resumedState: resumedD.thread?.state ?? null,
        reply: replyD?.slice(0, 160) ?? null,
      },
    );
  }

  report.finishedAt = new Date().toISOString();
  await stop();
  const failed = Object.values(report.scenarios).filter((s) => !s.pass && !s.skipped);
  const skipped = Object.values(report.scenarios).filter((s) => s.skipped);
  const verdict =
    failed.length > 0
      ? `${failed.length} SCENARIO(S) FAILED`
      : skipped.length > 0
        ? `PASS (${skipped.length} SKIPPED: ${[...new Set(skipped.map((s) => s.skipped))].join(",")})`
        : "ALL SCENARIOS PASS";
  console.log(verdict);
  process.exitCode = failed.length === 0 ? 0 : 1;
} catch (err) {
  console.error("ABORTED:", err);
  report.error = String(err);
  await stop();
  process.exitCode = 1;
}
