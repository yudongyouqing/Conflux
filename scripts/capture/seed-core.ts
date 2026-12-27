/** Deterministic fixture for the screenshot rig and browser smoke tests. Runs via tsx. */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { WEB_CONSOLE_ID, type RuntimeId } from "@conflux/shared";
import { openDb, stopWalCheckpoint } from "../../apps/server/src/core/db.js";
import { resolveConfig } from "../../apps/server/src/config.js";
import { ensureProjectForDir } from "../../apps/server/src/core/projects.js";
import { appendThreadEvent, createThreadRun, insertThread } from "../../apps/server/src/core/threads/store.js";
import { askThread, replyMessage } from "../../apps/server/src/core/messages.js";
import { publishContext } from "../../apps/server/src/core/context.js";

function seedShowcaseGitRepo(repoDir: string): void {
  const fileDir = join(repoDir, "apps", "server", "src", "core", "discovery");
  mkdirSync(fileDir, { recursive: true });
  const target = join(fileDir, "transcript-reader.ts");
  writeFileSync(
    target,
    [
      'import { readFileSync } from "node:fs";',
      "",
      "export function readTranscript(filePath: string): string[] {",
      '  const raw = readFileSync(filePath, "utf8");',
      "  return raw.split(/\\r?\\n/).filter(Boolean);",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  const git = (args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "ignore" });
  git(["init", "-b", "perf/session-discovery"]);
  git(["config", "user.name", "Conflux Demo"]);
  git(["config", "user.email", "demo@conflux.local"]);
  git(["add", "."]);
  git(["commit", "-m", "chore: seed transcript reader"]);
  writeFileSync(
    target,
    [
      'import { openSync, readSync, closeSync, statSync } from "node:fs";',
      "",
      "export interface TranscriptCursor { byteOffset: number; }",
      "",
      "export function readTranscriptIncremental(filePath: string, cursor: TranscriptCursor): string[] {",
      "  const size = statSync(filePath).size;",
      "  if (size <= cursor.byteOffset) return [];",
      "  const buf = Buffer.alloc(size - cursor.byteOffset);",
      '  const fd = openSync(filePath, "r");',
      "  try {",
      "    readSync(fd, buf, 0, buf.length, cursor.byteOffset);",
      "    cursor.byteOffset = size;",
      '    return buf.toString("utf8").split(/\\r?\\n/).filter(Boolean);',
      "  } finally {",
      "    closeSync(fd);",
      "  }",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
}

async function seed(home: string) {
  const db = openDb(resolveConfig("global", home));
  const isShowcase = process.argv.includes("--showcase");
  const nowIso = new Date().toISOString();
  const addThread = async (
    id: string,
    name: string,
    dir: string,
    runtime: RuntimeId,
    extra: Partial<Parameters<typeof insertThread>[1]> = {},
  ) => {
    const isRemote = Boolean(extra.host);
    const workdir = isRemote && extra.workdir ? extra.workdir : join(home, "projects", dir);
    if (!isRemote) mkdirSync(workdir, { recursive: true });
    return insertThread(db, {
      id,
      name,
      project_id: isRemote ? null : (await ensureProjectForDir(db, workdir))!.id,
      workdir,
      kind: "external",
      runtime,
      heartbeat_at: nowIso,
      ...extra,
    });
  };
  try {
    if (isShowcase) {
      const confluxDir = join(home, "projects", "Conflux");
      mkdirSync(confluxDir, { recursive: true });
      seedShowcaseGitRepo(confluxDir);
    }

    const conflux = await addThread(
      "cap-claude-conflux",
      "Conflux · Core",
      "Conflux",
      "claude",
      isShowcase
        ? {
            state: "idle",
            worktree_branch: "perf/session-discovery",
            base_branch: "dev",
            mica_pane_id: 14,
            model: "claude-sonnet-4-6",
          }
        : {},
    );
    const voice = await addThread(
      "cap-claude-voice",
      "Conflux · Web UI",
      isShowcase ? "Conflux" : "voice-agent",
      isShowcase ? "antigravity" : "claude",
      isShowcase
        ? {
            state: "running",
            worktree_branch: "feat/live-mesh",
            mica_pane_id: 19,
          }
        : {},
    );
    const mica = await addThread(
      "cap-codex-mica",
      "Mica Terminal",
      isShowcase ? "mica" : "winGhostty",
      "codex",
      isShowcase
        ? {
            state: "idle",
            worktree_branch: "perf/hot-path-alloc",
            mica_pane_id: 7,
            model: "gpt-5.3-codex",
          }
        : {},
    );
    const remoteNode = await addThread(
      "cap-agent-recall",
      "macOS Release Runner",
      isShowcase ? "Conflux" : "AgentRecall",
      "claude",
      isShowcase
        ? {
            state: "idle",
            host: "mac-studio",
            workdir: "/Users/dev/src/conflux",
            worktree_branch: "dev",
          }
        : {},
    );

    const { message } = await askThread(db, {
      from_thread: conflux.id,
      to_thread: mica.id,
      question: isShowcase
        ? "Verify `mica split --pane 14` exit-code reporting on Windows ConPTY."
        : "M1-B 冒烟清单在哪台机器跑？",
    });
    replyMessage(
      db,
      message.id,
      mica.id,
      isShowcase
        ? "Verified on Windows 11: non-zero exit codes emit `pane_exited` immediately and snapshot capture stays read-only."
        : "Windows 真机，13 条清单已过 9 条。",
    );

    publishContext(db, {
      thread_id: conflux.id,
      project_id: conflux.project_id,
      title: isShowcase ? "Discovery incremental cursor contract" : "唤醒系统架构",
      content: isShowcase
        ? "Scanners parse JSONL transcripts by byte offset and merge 24h-active sessions into agent_threads."
        : "三分诊（忙/空闲/离线）→ 策略 → 统一 spawn；提示词走 stdin。",
      tags: isShowcase ? ["discovery", "performance"] : ["wake", "architecture"],
    });

    if (isShowcase) {
      await askThread(db, {
        from_thread: voice.id,
        to_thread: remoteNode.id,
        question: "Confirm macOS Tauri v2 DMG staging includes the updated discovery scanner.",
      });
      const run = createThreadRun(db, {
        threadId: conflux.id,
        prompt: "Audit the local session discovery loop and eliminate redundant full-file rescans.",
      });
      appendThreadEvent(db, {
        threadId: conflux.id,
        runId: run.id,
        type: "user",
        payload: {
          text: "Audit the local session discovery loop and eliminate redundant full-file rescans on large JSONL transcripts.",
        },
      });
      appendThreadEvent(db, {
        threadId: conflux.id,
        runId: run.id,
        type: "tool",
        payload: {
          name: "Edit",
          path: "apps/server/src/core/discovery/transcript-reader.ts",
          status: "ok",
          diff: {
            path: "apps/server/src/core/discovery/transcript-reader.ts",
            oldText: 'const raw = readFileSync(filePath, "utf8");\nreturn raw.split(/\\r?\\n/).filter(Boolean);',
            newText: "readSync(fd, buf, 0, buf.length, cursor.byteOffset);\ncursor.byteOffset = size;",
          },
        },
      });
      appendThreadEvent(db, {
        threadId: conflux.id,
        runId: run.id,
        type: "text",
        payload: {
          text: "Switched the transcript reader to byte-offset incremental reads and verified against `Mica Terminal` via `ask_peer`.\n\n- **Scan latency**: reduced from ~420 ms to < 18 ms on 20 MB JSONL logs\n- **Tests**: `apps/server` discovery and federation suites passing (0 regressions)",
        },
      });
    }

    if (process.argv.includes("--controls")) {
      await askThread(db, {
        from_thread: WEB_CONSOLE_ID,
        to_thread: conflux.id,
        question: "隔离测试：待处理的同伴通话",
      });
    }
    if (process.argv.includes("--chat-first")) {
      // External threads receive messages in the MCP inbox without launching a CLI.
      await addThread("cap-chat-first", "验收会话", "smoke-room", "codex");
      await addThread("cap-chat-twin", "验收会话", "smoke-room", "codex");
    }
    console.log("seeded", home);
  } finally {
    stopWalCheckpoint(db);
    db.close();
  }
}

const home = process.argv[2];
if (!home) {
  console.error("usage: tsx seed-core.ts <CONFLUX_HOME> [--controls] [--chat-first] [--showcase]");
  process.exitCode = 2;
} else {
  seed(home).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
