import { execFile } from "node:child_process";
import { isAbsolute, relative, resolve } from "node:path";
import { splitModelEffort, type AgentThread, type ThreadSideQuestionResponse } from "@conflux/shared";
import type { DB } from "./db.js";
import { isRelativeEscape } from "./path-confine.js";
import { cleanSpawnEnv, resolveRuntimeExecutable } from "./runtime-env.js";
import { listThreadEvents } from "./threads/store.js";
import { readTranscript } from "./discovery/transcript-reader.js";

const SIDE_QUESTION_TIMEOUT_MS = 60_000;
const MAX_CONTEXT_CHARS = 6_000;
const MAX_QUESTION_CHARS = 4_000;

export interface SideQuestionRunnerInput {
  thread: AgentThread;
  question: string;
  prompt: string;
  executable: string | null;
  model: string | null;
}

export interface SideQuestionRunnerOutput {
  answer: string;
  model?: string | null;
}

export type SideQuestionRunner = (
  input: SideQuestionRunnerInput,
) => Promise<SideQuestionRunnerOutput>;

let testRunnerOverride: SideQuestionRunner | null = null;

/** Test seam: replace the ephemeral CLI invocation with a deterministic stub. */
export function setSideQuestionRunnerForTest(runner: SideQuestionRunner | null): void {
  testRunnerOverride = runner;
}

/**
 * Extract relative file paths edited by the agent in this thread's event log,
 * powering the `Agent Edits` Git Review scope.
 */
export function collectThreadAgentEditedFiles(db: DB, thread: AgentThread): string[] {
  const events = listThreadEvents(db, thread.id, 0, 400);
  const root = resolve(thread.workdir);
  const found = new Set<string>();

  const recordPath = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    let rel: string;
    if (isAbsolute(trimmed)) {
      rel = relative(root, trimmed);
    } else {
      rel = trimmed.replace(/^\.\//, "");
    }
    rel = rel.replace(/\\/g, "/");
    // Win32-style absolute paths (e.g. D:/secret.txt after separator
    // normalization) must be dropped on every host, not only on Windows.
    if (!rel || isRelativeEscape(rel)) return;
    found.add(rel);
  };

  const EDIT_TOOL_RE = /^(edit|write|multiedit|notebookedit|apply_patch|create_file|patch|file_change|str_replace)/i;

  for (const ev of events) {
    if (ev.type !== "tool") continue;
    const p = ev.payload ?? {};
    if (Array.isArray(p.tools)) {
      for (const item of p.tools) {
        if (!item || typeof item !== "object") continue;
        const t = item as Record<string, unknown>;
        const name = typeof t.name === "string" ? t.name : "";
        const hasDiff = Boolean(t.diff && typeof t.diff === "object");
        if (hasDiff || EDIT_TOOL_RE.test(name)) {
          recordPath(t.filePath ?? t.path);
          if (hasDiff) {
            recordPath((t.diff as Record<string, unknown>).filePath ?? (t.diff as Record<string, unknown>).path);
          }
        }
      }
    }
    const toolName = typeof p.name === "string" ? p.name : typeof p.toolName === "string" ? p.toolName : "";
    const kind = typeof p.kind === "string" ? p.kind : "";
    if (p.diff || EDIT_TOOL_RE.test(toolName) || kind === "fileChange" || kind === "edit") {
      recordPath(p.filePath ?? p.path);
      if (p.diff && typeof p.diff === "object") {
        recordPath((p.diff as Record<string, unknown>).filePath ?? (p.diff as Record<string, unknown>).path);
      }
    }
    if (Array.isArray(p.changes)) {
      for (const ch of p.changes) {
        if (ch && typeof ch === "object") {
          recordPath((ch as Record<string, unknown>).path ?? (ch as Record<string, unknown>).filePath);
        }
      }
    }
  }
  return [...found];
}

function buildRecentContextSummary(db: DB, thread: AgentThread): string {
  const lines: string[] = [];
  if (thread.kind === "external" && thread.transcript_path) {
    const res = readTranscript(
      { thread_id: thread.id, runtime: thread.runtime, transcript_path: thread.transcript_path },
      { cursor: 0, limit: 40 },
    );
    const tail = res.items.slice(-10);
    for (const item of tail) {
      if (item.role !== "user" && item.role !== "assistant") continue;
      const text = (item.text ?? "").trim();
      if (!text) continue;
      lines.push(`[${item.role}] ${text.slice(0, 600)}`);
    }
  } else {
    const events = listThreadEvents(db, thread.id, 0, 200);
    const relevant = events.filter((e) => e.type === "user" || e.type === "text").slice(-10);
    for (const ev of relevant) {
      const text = typeof ev.payload?.text === "string" ? ev.payload.text.trim() : "";
      if (!text) continue;
      lines.push(`[${ev.type === "user" ? "user" : "assistant"}] ${text.slice(0, 600)}`);
    }
  }
  const joined = lines.join("\n\n");
  return joined.length > MAX_CONTEXT_CHARS ? joined.slice(-MAX_CONTEXT_CHARS) : joined;
}

function buildSideQuestionPrompt(db: DB, thread: AgentThread, question: string): string {
  const recent = buildRecentContextSummary(db, thread);
  return [
    "You are answering a quick, read-only Side Question (/btw) alongside an active coding session.",
    "Rules: Answer concisely in the user's language. Never edit files or run mutating commands.",
    `Workspace: ${thread.workdir}`,
    thread.worktree_branch || thread.base_branch
      ? `Branch: ${thread.worktree_branch || thread.base_branch}`
      : null,
    recent ? `\nRecent conversation context:\n${recent}` : null,
    `\nSide Question:\n${question}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function execOneShot(
  command: string,
  args: string[],
  cwd: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      command,
      args,
      {
        cwd,
        env: cleanSpawnEnv(),
        timeout: SIDE_QUESTION_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message || "command failed").trim().slice(0, 400);
          rejectPromise(new Error(detail));
          return;
        }
        resolvePromise({ stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
    child.stdin?.end();
  });
}

function extractClaudeJsonResult(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as { result?: unknown; text?: unknown };
    if (typeof parsed.result === "string" && parsed.result.trim()) return parsed.result.trim();
    if (typeof parsed.text === "string" && parsed.text.trim()) return parsed.text.trim();
  } catch {
    // Fallback to raw stdout if CLI emitted plain text
  }
  return trimmed;
}

async function runSideQuestionWithCli(input: SideQuestionRunnerInput): Promise<SideQuestionRunnerOutput> {
  const { thread, prompt, executable, model } = input;
  if (!executable) {
    throw Object.assign(
      new Error(`未检测到可用的 ${thread.runtime} CLI，无法执行 /btw 旁路提问`),
      { statusCode: 503 },
    );
  }
  if (thread.runtime === "claude") {
    const args = [
      "-p",
      prompt,
      "--output-format",
      "json",
      "--permission-mode",
      "plan",
      "--no-session-persistence",
      "--tools",
      "Read,Grep,Glob",
    ];
    if (model) args.push("--model", model);
    const { stdout } = await execOneShot(executable, args, thread.workdir);
    return { answer: extractClaudeJsonResult(stdout) || "（无输出）", model };
  }
  if (thread.runtime === "codex") {
    const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check"];
    if (model) args.push("-m", model);
    args.push(prompt);
    const { stdout } = await execOneShot(executable, args, thread.workdir);
    return { answer: stdout.trim() || "（无输出）", model };
  }
  // Antigravity / generic ACP fallback: one-shot headless prompt without touching live session.
  const args = ["-p", prompt];
  const { stdout } = await execOneShot(executable, args, thread.workdir);
  return { answer: stdout.trim() || "（无输出）", model };
}

/**
 * Answer an ephemeral read-only Side Question (`/btw`) without interrupting
 * any active turn or writing anything to `thread_events`.
 */
export async function askThreadSideQuestion(
  db: DB,
  thread: AgentThread,
  rawQuestion: string,
): Promise<ThreadSideQuestionResponse> {
  const question = rawQuestion.trim();
  if (!question) {
    throw Object.assign(new Error("提问内容不能为空"), { statusCode: 400 });
  }
  if (question.length > MAX_QUESTION_CHARS) {
    throw Object.assign(new Error(`提问内容不能超过 ${MAX_QUESTION_CHARS} 字符`), { statusCode: 400 });
  }
  const startedAt = Date.now();
  const prompt = buildSideQuestionPrompt(db, thread, question);
  const { model } = splitModelEffort(thread.model);
  let executable: string | null;
  try {
    executable = resolveRuntimeExecutable(db, thread.runtime);
  } catch {
    executable = null;
  }
  const runner = testRunnerOverride ?? runSideQuestionWithCli;
  const result = await runner({
    thread,
    question,
    prompt,
    executable,
    model: model || null,
  });
  return {
    ok: true,
    thread_id: thread.id,
    runtime: thread.runtime,
    question,
    answer: result.answer,
    duration_ms: Math.max(0, Date.now() - startedAt),
    model: result.model ?? (model || null),
  };
}
