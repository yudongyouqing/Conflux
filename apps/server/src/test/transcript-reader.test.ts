import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LiveEventEnvelope } from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { resolveGitBinary } from "../core/git-worktree.js";
import { resetLiveEventBusForTest, subscribeLiveEvents } from "../core/event-bus.js";
import {
  parseAgyLine,
  parseClaudeLine,
  parseCodexLine,
  readHeadLines,
  readLinesFrom,
  readTailLines,
  readTranscript,
  readTranscriptBefore,
} from "../core/discovery/transcript-reader.js";
import {
  exportThreadAsMarkdown,
  searchTranscripts,
  syncThreadTranscriptIndex,
} from "../core/discovery/transcript-index.js";
import {
  appendThreadEvent,
  deleteThreadRow,
  dismissThread,
  insertThread,
  pruneStaleEmptyExternalShells,
  updateThread,
} from "../core/threads/store.js";
import { makeDb } from "./helpers.js";

const CLAUDE_SHIM = fileURLToPath(new URL("./managed-claude-shim.cjs", import.meta.url));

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

function touch(path: string, atMs = Date.now()): void {
  const t = new Date(atMs);
  utimesSync(path, t, t);
}

test("claude/codex/agy line mappers normalize the three transcript formats", () => {
  const claudeItems = parseClaudeLine(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "先想一下" },
          { type: "tool_use", name: "Bash", input: { command: "npm test" } },
          { type: "text", text: "跑完了" },
        ],
        stop_reason: "end_turn",
      },
      timestamp: "2026-12-01T10:00:00Z",
    }),
    10,
  );
  assert.equal(claudeItems.length, 3);
  assert.equal(claudeItems[0].kind, "thinking");
  assert.equal(claudeItems[1].kind, "tool_use");
  assert.equal(claudeItems[1].tool_name, "Bash");
  assert.ok(claudeItems[1].tool_input?.includes("npm test"));
  assert.equal(claudeItems[2].kind, "text");
  assert.equal(claudeItems[2].role, "assistant");

  const claudeToolResult = parseClaudeLine(
    JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", content: "exit 0" }] },
      timestamp: "2026-12-01T10:00:01Z",
    }),
    20,
  );
  assert.equal(claudeToolResult.length, 1);
  assert.equal(claudeToolResult[0].kind, "tool_result");
  assert.equal(claudeToolResult[0].role, "tool");

  const codexItems = parseCodexLine(
    JSON.stringify({
      timestamp: "2026-12-01T10:00:00Z",
      type: "response_item",
      payload: { type: "function_call", name: "shell", arguments: "{\"command\":[\"ls\"]}" },
    }),
    30,
  );
  assert.equal(codexItems[0].kind, "tool_use");
  assert.equal(codexItems[0].tool_name, "shell");

  const codexReasoning = parseCodexLine(
    JSON.stringify({
      timestamp: "2026-12-01T10:00:02Z",
      type: "event_msg",
      payload: { type: "agent_reasoning", text: "分析中" },
    }),
    40,
  );
  assert.equal(codexReasoning[0].kind, "thinking");

  const agyUser = parseAgyLine(
    JSON.stringify({ type: "user", content: "检查构建", timestamp: "2026-12-01T09:00:00Z" }),
    50,
  );
  assert.equal(agyUser[0].role, "user");
  assert.equal(agyUser[0].text, "检查构建");

  const agyTool = parseAgyLine(
    JSON.stringify({ kind: "function_call", name: "read_file", input: { path: "a.ts" } }),
    60,
  );
  assert.equal(agyTool[0].kind, "tool_use");

  const agyTruncated = parseAgyLine(
    JSON.stringify({
      type: "assistant",
      content: "很长",
      truncated_fields: { content: 120000 },
    }),
    70,
  );
  assert.ok(agyTruncated[0].text.includes("已截断"), "truncated fields keep a readable note");

  // Malformed lines parse to nothing instead of throwing.
  assert.deepEqual(parseClaudeLine("{broken", 1), []);
  assert.deepEqual(parseCodexLine("not json", 1), []);
  assert.deepEqual(parseAgyLine("", 1), []);

  // Native Antigravity step schema: USER_INPUT, PLANNER_RESPONSE, GENERIC.
  const nativeUser = parseAgyLine(
    JSON.stringify({
      step_index: 0,
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-01T09:00:00Z",
      content: "<USER_REQUEST>\n检查构建状态\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>",
    }),
    80,
  );
  assert.equal(nativeUser.length, 1);
  assert.equal(nativeUser[0].role, "user");
  assert.equal(nativeUser[0].text, "检查构建状态");

  const nativePlanner = parseAgyLine(
    JSON.stringify({
      step_index: 1,
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      status: "DONE",
      created_at: "2026-12-01T09:00:01Z",
      thinking: "先读配置",
      tool_calls: [{ name: "read_file", args: { Path: "package.json" } }],
      response: "正在检查。",
    }),
    90,
  );
  assert.equal(nativePlanner.length, 3);
  assert.equal(nativePlanner[0].kind, "thinking");
  assert.equal(nativePlanner[1].kind, "tool_use");
  assert.equal(nativePlanner[1].tool_name, "read_file");
  assert.equal(nativePlanner[2].kind, "text");
  assert.equal(nativePlanner[2].text, "正在检查。");

  const nativeGenericErr = parseAgyLine(
    JSON.stringify({
      step_index: 2,
      source: "MODEL",
      type: "GENERIC",
      status: "ERROR",
      created_at: "2026-12-01T09:00:02Z",
      content: "file not found",
    }),
    100,
  );
  assert.equal(nativeGenericErr.length, 1);
  assert.equal(nativeGenericErr[0].role, "tool");
  assert.equal(nativeGenericErr[0].kind, "tool_result");
  assert.equal(nativeGenericErr[0].is_error, true);
});

test("readHeadLines and readTailLines handle CRLF, maxLines truncation, and oversized trailing records", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfx-headtail-"));
  try {
    const file = join(dir, "sample.jsonl");
    const rows = Array.from({ length: 10 }, (_, i) => JSON.stringify({ i }));
    writeFileSync(file, `${rows.join("\r\n")}\r\n`, "utf8");

    const head = readHeadLines(file, 4096, 3);
    assert.deepEqual(head.map((l) => JSON.parse(l).i), [0, 1, 2]);

    const tailTrunc = readTailLines(file, 4096, 3);
    assert.deepEqual(tailTrunc.lines.map((l) => JSON.parse(l).i), [7, 8, 9]);
    assert.equal(tailTrunc.fullFile, false, "truncated tail must not claim fullFile=true");

    const tailAll = readTailLines(file, 4096, 20);
    assert.equal(tailAll.lines.length, 10);
    assert.equal(tailAll.fullFile, true);

    // Oversized >16KB trailing line falls back to the 64KB window cleanly.
    const bigFile = join(dir, "big.jsonl");
    const bigPayload = "z".repeat(24 * 1024);
    writeFileSync(
      bigFile,
      `${JSON.stringify({ head: true })}\n${JSON.stringify({ big: bigPayload })}\n`,
      "utf8",
    );
    const bigTail = readTailLines(bigFile, 16 * 1024, 5);
    assert.equal(bigTail.lines.length, 2);
    assert.equal(JSON.parse(bigTail.lines[1]).big.length, 24 * 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readLinesFrom reads incrementally by byte offset and tolerates a trailing partial line", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfx-reader-"));
  try {
    const file = join(dir, "t.jsonl");
    const lineA = JSON.stringify({ n: 1 }) + "\n";
    const lineB = JSON.stringify({ n: 2 }) + "\n";
    writeFileSync(file, lineA + lineB, "utf8");

    const first = readLinesFrom(file, 0);
    assert.equal(first.lines.length, 2);
    assert.equal(first.endOffset, Buffer.byteLength(lineA + lineB));

    // Writer mid-append: a trailing fragment without \n must NOT be consumed.
    const partial = JSON.stringify({ n: 3 }).slice(0, 10);
    writeFileSync(file, lineA + lineB + partial, "utf8");
    const second = readLinesFrom(file, first.endOffset);
    assert.equal(second.lines.length, 0, "partial line is held back");
    assert.equal(second.endOffset, first.endOffset, "cursor must not advance past the fragment");

    // Once the line completes, the next incremental read picks it up.
    const lineC = JSON.stringify({ n: 3 }) + "\n";
    writeFileSync(file, lineA + lineB + lineC, "utf8");
    const third = readLinesFrom(file, first.endOffset);
    assert.equal(third.lines.length, 1);
    assert.equal(JSON.parse(third.lines[0].text).n, 3);
    assert.equal(third.endOffset, first.endOffset + Buffer.byteLength(lineC));

    assert.equal(readTranscript({ thread_id: "t", runtime: "claude", transcript_path: null }).available, false);
    assert.equal(
      readTranscript({ thread_id: "t", runtime: "claude", transcript_path: join(dir, "missing.jsonl") }).available,
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("incremental readTranscript survives CJK / emoji / CRLF across multiple cursor rounds without drift", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfx-reader-cjk-"));
  try {
    const file = join(dir, "cjk.jsonl");
    const rounds: string[][] = [
      [
        JSON.stringify({
          type: "user",
          message: { content: "帮我重构登录模块 🎯（含中文与 Emoji）" },
          timestamp: "2026-12-01T10:00:00Z",
          cwd: "C:\\项目\\my-app",
        }),
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "收到 ✅，先看目录结构。" }], stop_reason: "end_turn" },
          timestamp: "2026-12-01T10:00:05Z",
        }),
      ],
      [
        JSON.stringify({
          type: "user",
          message: { content: "继续，注意 emoji 🚀🚀 与 CRLF 行尾" },
          timestamp: "2026-12-01T10:01:00Z",
        }),
      ],
      [
        JSON.stringify({
          type: "assistant",
          message: { content: [{ type: "text", text: "第二轮回复 🧩 结束。" }], stop_reason: "end_turn" },
          timestamp: "2026-12-01T10:01:30Z",
        }),
        JSON.stringify({
          type: "user",
          message: { content: "第三轮：再检查一遍 🔍" },
          timestamp: "2026-12-01T10:02:00Z",
        }),
      ],
    ];
    const toCrLf = (lines: string[]) => lines.map((l) => `${l}\r\n`).join("");

    // Round 1: initial load from the tail.
    writeFileSync(file, toCrLf(rounds[0]), "utf8");
    const r1 = readTranscript({ thread_id: "t", runtime: "claude", transcript_path: file });
    assert.equal(r1.available, true);
    assert.equal(r1.items.length, 2);
    assert.equal(r1.next_cursor, Buffer.byteLength(toCrLf(rounds[0])));

    // Round 2 + 3: append and continue from the previous cursor each time.
    let cursor = r1.next_cursor;
    let total = r1.items;
    for (const round of [rounds[1], rounds[2]]) {
      writeFileSync(file, toCrLf(round), { flag: "a" });
      const res = readTranscript(
        { thread_id: "t", runtime: "claude", transcript_path: file },
        { cursor },
      );
      assert.ok(res.items.length > 0, "appended records must be readable from the cursor");
      assert.ok(
        res.items.every((it) => !it.text.includes("\r")),
        "CRLF terminators must not leak into item text",
      );
      total = [...total, ...res.items];
      cursor = res.next_cursor;
    }
    assert.equal(cursor, Buffer.byteLength(toCrLf(rounds.flat())));
    assert.deepEqual(
      total.map((it) => it.text),
      [
        "帮我重构登录模块 🎯（含中文与 Emoji）",
        "收到 ✅，先看目录结构。",
        "继续，注意 emoji 🚀🚀 与 CRLF 行尾",
        "第二轮回复 🧩 结束。",
        "第三轮：再检查一遍 🔍",
      ],
      "multi-byte + CRLF content must survive cursor chaining with zero drift",
    );

    // One assistant line splitting into several blocks yields unique ids.
    const multi = readTranscript({
      thread_id: "t",
      runtime: "claude",
      transcript_path: join(dir, "none.jsonl"),
    });
    assert.equal(multi.available, false);
    const blocks = parseClaudeLine(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "thinking", thinking: "想一想" },
            { type: "tool_use", name: "Bash", input: { command: "ls" } },
            { type: "text", text: "跑完了" },
          ],
        },
        timestamp: "2026-12-01T10:03:00Z",
      }),
      42,
    );
    assert.equal(blocks.length, 3);
    assert.equal(new Set(blocks.map((b) => b.id)).size, 3, "single-line multi-block ids must be unique");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP transcript sync + takeover: 409 while locked, worktree fork during lock, resume after unlock", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "cfx-takeover-data-"));
  const repoDir = mkdtempSync(join(tmpdir(), "cfx-takeover-repo-"));
  const claudeHome = mkdtempSync(join(tmpdir(), "cfx-takeover-claude-"));
  const gitBin = resolveGitBinary();
  const git = (args: string[]) =>
    execFileSync(gitBin, args, { cwd: repoDir, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Test"]);
  git(["config", "user.email", "test@local"]);
  writeFileSync(join(repoDir, "README.md"), "# demo\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-m", "init"]);

  const sessionId = "sess-http-5555";
  const transcriptPath = join(claudeHome, "projects", "C--repo", `${sessionId}.jsonl`);
  mkdirSync(join(claudeHome, "projects", "C--repo"), { recursive: true });
  mkdirSync(join(claudeHome, "sessions"), { recursive: true });
  const userLine = `${JSON.stringify({
    type: "user",
    message: { content: "帮我修一下登录 bug" },
    timestamp: new Date().toISOString(),
  })}\n`;
  const closedLine = `${JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: "已修复。" }], stop_reason: "end_turn" },
    timestamp: new Date().toISOString(),
  })}\n`;
  writeFileSync(transcriptPath, closedLine + userLine, "utf8");
  writeFileSync(
    join(claudeHome, "sessions", `${sessionId}.json`),
    JSON.stringify({ pid: process.pid, sessionId, cwd: repoDir }),
    "utf8",
  );
  touch(transcriptPath);

  resetLiveEventBusForTest();
  const lockEvents: LiveEventEnvelope[] = [];
  const unsubscribe = subscribeLiveEvents((ev) => {
    if (ev.type === "session.lock_changed") lockEvents.push(ev);
  });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const app = await startHttpServer({
    host: "127.0.0.1",
    port,
    overrideDataDir: dataDir,
    threadManagerOptions: {
      resolveLaunch: (runtime, spec) => ({
        executable: runtime === "claude" ? CLAUDE_SHIM : process.execPath,
        args: [],
        cwd: spec.workdir,
        env: { ...process.env },
      }),
    },
    discoveryOptions: {
      enabled: true,
      claudeHome,
      codexHome: join(claudeHome, "codex-empty"),
      agyHomes: [],
      execOverrides: { claude: process.execPath },
    },
  });
  const discovery = (app as unknown as { confluxDiscovery: { scanOnce(): Promise<void> } }).confluxDiscovery;
  await discovery.scanOnce();

  try {
    // 1. Observed thread shows up decorated with lock + transcript availability.
    const listRes = await fetch(`${baseUrl}/threads?kind=external`);
    const { threads } = (await listRes.json()) as {
      threads: Array<{
        id: string;
        external_session_id: string | null;
        lock?: { locked: boolean };
        transcript_available?: boolean;
      }>;
    };
    const observed = threads.find((t) => t.external_session_id === sessionId);
    assert.ok(observed, "discovered session must appear in the thread list");
    assert.equal(observed.lock?.locked, true, "open user turn + live pid locks the workbench");
    assert.equal(observed.transcript_available, true);

    // 2. Transcript endpoint serves parsed history + incremental cursor reads.
    const tr1 = (await (await fetch(`${baseUrl}/threads/${observed.id}/transcript`)).json()) as {
      available: boolean;
      items: Array<{ role: string; text: string; raw_offset: number }>;
      next_cursor: number;
    };
    assert.equal(tr1.available, true);
    assert.ok(tr1.items.some((it) => it.role === "user" && it.text.includes("登录 bug")));
    const grow = `${JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "text", text: "增量补充" }] },
      timestamp: new Date().toISOString(),
    })}\n`;
    writeFileSync(transcriptPath, userLine + grow, { flag: "a" });
    touch(transcriptPath, Date.now() + 1000);
    const tr2 = (await (
      await fetch(`${baseUrl}/threads/${observed.id}/transcript?cursor=${tr1.next_cursor}`)
    ).json()) as { items: Array<{ text: string }> };
    assert.ok(tr2.items.some((it) => it.text.includes("增量补充")), "incremental read returns only new lines");
    // Restore a locked tail for the takeover checks below.
    writeFileSync(transcriptPath, userLine, { flag: "a" });
    touch(transcriptPath, Date.now() + 2000);
    await discovery.scanOnce();

    // 3. resume_wait takeover on a locked session must refuse with 409.
    const conflict = await fetch(`${baseUrl}/threads/${observed.id}/takeover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "继续修", mode: "resume_wait" }),
    });
    assert.equal(conflict.status, 409);
    const conflictBody = (await conflict.json()) as { code: string; lock?: { locked: boolean } };
    assert.equal(conflictBody.code, "SESSION_LOCKED");
    assert.equal(conflictBody.lock?.locked, true);

    // 4. worktree_fork works even while the original session is locked.
    const fork = await fetch(`${baseUrl}/threads/${observed.id}/takeover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "在分支上继续", mode: "worktree_fork" }),
    });
    assert.equal(fork.status, 200);
    const forkBody = (await fork.json()) as {
      mode: string;
      thread: { id: string; kind: string; worktree_path: string | null; runtime: string };
    };
    assert.equal(forkBody.mode, "worktree_fork");
    assert.equal(forkBody.thread.kind, "managed");
    assert.equal(forkBody.thread.runtime, "claude");
    assert.ok(forkBody.thread.worktree_path, "fork must create an isolated worktree");

    // 5. Non-git workdir rejects worktree_fork with a clear 400.
    const bareDir = mkdtempSync(join(tmpdir(), "cfx-takeover-bare-"));
    writeFileSync(
      join(claudeHome, "sessions", "sess-bare.json"),
      JSON.stringify({ pid: process.pid, sessionId: "sess-bare", cwd: bareDir }),
      "utf8",
    );
    const bareTranscript = join(claudeHome, "projects", "C--repo", "sess-bare.jsonl");
    writeFileSync(bareTranscript, closedLine + userLine, "utf8");
    touch(bareTranscript, Date.now() + 1000);
    await discovery.scanOnce();
    const bareList = (await (await fetch(`${baseUrl}/threads?kind=external`)).json()) as {
      threads: Array<{ id: string; external_session_id: string | null }>;
    };
    const bare = bareList.threads.find((t) => t.external_session_id === "sess-bare");
    assert.ok(bare);
    const bareRes = await fetch(`${baseUrl}/threads/${bare.id}/takeover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "x", mode: "worktree_fork" }),
    });
    assert.equal(bareRes.status, 400);
    rmSync(bareDir, { recursive: true, force: true });

    // 6. After the turn closes, resume_wait executes and drives the lock
    //    through engaged -> released, both broadcast as lock_changed events.
    writeFileSync(transcriptPath, closedLine, { flag: "a" });
    touch(transcriptPath, Date.now() + 3000);
    await discovery.scanOnce();
    lockEvents.length = 0;
    const resume = await fetch(`${baseUrl}/threads/${observed.id}/takeover`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: "继续修", mode: "resume_wait" }),
    });
    assert.equal(resume.status, 200);
    const resumeBody = (await resume.json()) as { mode: string; pid: number | null };
    assert.equal(resumeBody.mode, "resume_wait");
    assert.ok(resumeBody.pid, "resume spawns the native CLI process");

    const deadline = Date.now() + 10_000;
    while (lockEvents.filter((e) => e.thread_id === observed.id).length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    const seq = lockEvents.filter((e) => e.thread_id === observed.id);
    assert.equal(seq.length >= 2, true, "takeover must broadcast lock engage + release");
    assert.equal((seq[0].payload as { lock?: { locked?: boolean } }).lock?.locked, true);
    assert.equal((seq[seq.length - 1].payload as { lock?: { locked?: boolean } }).lock?.locked, false);

    // 7. Takeover settings round-trip through app_settings.
    const putSetting = await fetch(`${baseUrl}/settings/takeover`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ takeover_mode: "worktree_fork" }),
    });
    assert.equal(putSetting.status, 200);
    const gotSetting = (await (await fetch(`${baseUrl}/settings/takeover`)).json()) as {
      takeover_mode: string;
    };
    assert.equal(gotSetting.takeover_mode, "worktree_fork");

    // 8. FTS5 cross-session search and Markdown handoff export over HTTP.
    const searchRes = (await (
      await fetch(`${baseUrl}/transcripts/search?q=${encodeURIComponent("增量补充")}`)
    ).json()) as { query: string; hits: Array<{ thread_id: string; snippet: string }> };
    assert.equal(searchRes.hits.length > 0, true, "FTS5/CJK search finds observed transcript");
    assert.equal(searchRes.hits[0].thread_id, observed.id);

    const exportJson = (await (
      await fetch(`${baseUrl}/threads/${observed.id}/export?format=markdown`)
    ).json()) as { format: string; markdown: string; item_count: number };
    assert.equal(exportJson.format, "markdown");
    assert.ok(exportJson.markdown.includes("## User"));
    assert.ok(exportJson.markdown.includes("登录 bug"));

    const exportRaw = await fetch(`${baseUrl}/threads/${observed.id}/export?format=markdown&raw=1`);
    assert.equal(exportRaw.status, 200);
    assert.match(exportRaw.headers.get("content-type") ?? "", /text\/markdown/);
  } finally {
    unsubscribe();
    await app.close();
    for (const dir of [dataDir, repoDir, claudeHome]) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // Windows may briefly hold WAL/worktree handles; temp dirs are disposable.
      }
    }
  }
});

test("backward pagination, incremental SQLite FTS5 indexing, CJK search, and Markdown export", () => {
  const { db, cleanup } = makeDb();
  const dir = mkdtempSync(join(tmpdir(), "cfx-fts5-"));
  try {
    const file = join(dir, "long-session.jsonl");
    const lines: string[] = [];
    // Generate > 300 KB JSONL so initial tail read triggers has_more_before = true.
    for (let i = 0; i < 420; i++) {
      const marker = i === 4 ? "EARLY_UNIQUE_TOKEN_404" : i === 410 ? "LATE_UNIQUE_TOKEN_909" : "";
      const cjk = i === 12 ? "排查数据库连接池死锁问题" : "";
      lines.push(
        JSON.stringify({
          type: i % 2 === 0 ? "user" : "assistant",
          message: {
            content:
              i % 2 === 0
                ? `turn-${i} ${marker} ${cjk} ${"x".repeat(650)}`
                : [{ type: "text", text: `reply-${i} ${"y".repeat(650)}` }],
          },
          timestamp: `2026-12-06T00:00:${String(i % 60).padStart(2, "0")}Z`,
        }),
      );
    }
    writeFileSync(file, `${lines.join("\n")}\n`, "utf8");

    // 1. Initial tail read reports has_more_before + oldest_offset; backward pagination reaches BOF.
    const tail = readTranscript(
      { thread_id: "thr-long", runtime: "claude", transcript_path: file },
      { cursor: 0, limit: 100 },
    );
    assert.equal(tail.has_more_before, true);
    assert.ok(tail.oldest_offset && tail.oldest_offset > 0);

    let cursorBefore = tail.oldest_offset!;
    let foundEarly = tail.items.some((i) => i.text.includes("EARLY_UNIQUE_TOKEN_404"));
    let rounds = 0;
    while (!foundEarly && cursorBefore > 0 && rounds < 10) {
      const prev = readTranscriptBefore(
        { thread_id: "thr-long", runtime: "claude", transcript_path: file },
        cursorBefore,
        { limit: 150 },
      );
      if (prev.items.some((i) => i.text.includes("EARLY_UNIQUE_TOKEN_404"))) {
        foundEarly = true;
      }
      if (!prev.has_more_before || (prev.oldest_offset ?? 0) >= cursorBefore) break;
      cursorBefore = prev.oldest_offset!;
      rounds++;
    }
    assert.equal(foundEarly, true, "backward pagination must reach early turns before the 256KB tail");

    // 2. Incremental SQLite FTS5 indexing (external JSONL + managed thread_events).
    const extThread = insertThread(db, {
      name: "Long External Session",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      origin: "observed",
      transcript_path: file,
    });
    const firstSync = syncThreadTranscriptIndex(db, {
      thread_id: extThread.id,
      runtime: "claude",
      transcript_path: file,
    });
    assert.equal(firstSync.indexed > 0, true);
    const noopSync = syncThreadTranscriptIndex(db, {
      thread_id: extThread.id,
      runtime: "claude",
      transcript_path: file,
    });
    assert.equal(noopSync.indexed, 0, "unchanged transcript must be a zero-write no-op");

    // Append a brand new turn and confirm incremental sync indexes only the delta.
    writeFileSync(
      file,
      `${JSON.stringify({
        type: "user",
        message: { content: "DELTA_APPENDED_TOKEN_777" },
        timestamp: "2026-12-06T01:00:00Z",
      })}\n`,
      { flag: "a" },
    );
    const deltaSync = syncThreadTranscriptIndex(db, {
      thread_id: extThread.id,
      runtime: "claude",
      transcript_path: file,
    });
    assert.equal(deltaSync.indexed, 1, "incremental append should parse only newly appended bytes");

    // FTS5 English token search + CJK substring search.
    const ftsEn = searchTranscripts(db, "DELTA_APPENDED_TOKEN_777", { warmUnindexed: false });
    assert.equal(ftsEn.hits.length, 1);
    assert.equal(ftsEn.hits[0].thread_id, extThread.id);

    const ftsCjk = searchTranscripts(db, "数据库连接池死锁", { warmUnindexed: false });
    assert.equal(ftsCjk.hits.length, 1);
    assert.equal(ftsCjk.hits[0].thread_id, extThread.id);

    // 3. Managed thread events are also searchable & exportable as Markdown.
    const managedThread = insertThread(db, {
      name: "Managed Codex Session",
      kind: "managed",
      runtime: "codex",
      workdir: dir,
    });
    appendThreadEvent(db, {
      threadId: managedThread.id,
      runId: null,
      type: "user",
      payload: { text: "Please audit AUTH_TOKEN_ROTATION flow" },
    });
    appendThreadEvent(db, {
      threadId: managedThread.id,
      runId: null,
      type: "text",
      payload: { text: "Verified token rotation with zero leaks." },
    });

    const managedSearch = searchTranscripts(db, "AUTH_TOKEN_ROTATION", { warmUnindexed: false });
    assert.equal(managedSearch.hits.length, 1);
    assert.equal(managedSearch.hits[0].thread_id, managedThread.id);

    const exported = exportThreadAsMarkdown(db, managedThread);
    assert.equal(exported.format, "markdown");
    assert.equal(exported.item_count, 2);
    assert.ok(exported.markdown.includes("# Managed Codex Session"));
    assert.ok(exported.markdown.includes("AUTH_TOKEN_ROTATION"));
    assert.ok(exported.markdown.includes("Verified token rotation"));
  } finally {
    cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("search hides dismissed/archived threads on every path, lazy warm skips them, and hard delete clears FTS mirrors", () => {
  const { db, cleanup } = makeDb();
  const dir = mkdtempSync(join(tmpdir(), "cfx-fts-tombstone-"));
  try {
    const writeTranscript = (name: string, text: string): string => {
      const file = join(dir, name);
      writeFileSync(
        file,
        `${JSON.stringify({
          type: "user",
          message: { content: text },
          timestamp: "2026-12-08T00:00:00Z",
        })}\n`,
        "utf8",
      );
      return file;
    };
    const rowCount = (sql: string, id: string): number =>
      (db.prepare(sql).get(id) as { n: number }).n;
    const hitCount = (q: string, opts: { threadId?: string } = {}): number =>
      searchTranscripts(db, q, { warmUnindexed: false, ...opts }).hits.length;

    const dismissedExt = insertThread(db, {
      name: "Dismissed External",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      origin: "observed",
      transcript_path: writeTranscript("dismissed.jsonl", "TOMBSTONE_HIT_EN 隐藏标记中文"),
    });
    const archivedExt = insertThread(db, {
      name: "Archived External",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      origin: "observed",
      transcript_path: writeTranscript("archived.jsonl", "ARCHIVE_HIT_EN 归档标记中文"),
    });
    const dismissedManaged = insertThread(db, {
      name: "Dismissed Managed",
      kind: "managed",
      runtime: "codex",
      workdir: dir,
    });
    appendThreadEvent(db, {
      threadId: dismissedManaged.id,
      runId: null,
      type: "user",
      payload: { text: "MANAGED_HIDDEN_TOKEN" },
    });
    const visibleExt = insertThread(db, {
      name: "Visible External",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      origin: "observed",
      transcript_path: writeTranscript("visible.jsonl", "VISIBLE_HIT_EN 可见标记中文"),
    });
    for (const t of [dismissedExt, archivedExt, visibleExt]) {
      syncThreadTranscriptIndex(db, {
        thread_id: t.id,
        runtime: "claude",
        transcript_path: t.transcript_path!,
      });
    }

    // 1. Before hiding: FTS5 (ASCII), LIKE fallback (CJK), and managed event
    //    paths all surface their threads.
    assert.equal(hitCount("TOMBSTONE_HIT_EN"), 1);
    assert.equal(hitCount("隐藏标记中文"), 1);
    assert.equal(hitCount("ARCHIVE_HIT_EN"), 1);
    assert.equal(hitCount("MANAGED_HIDDEN_TOKEN"), 1);

    // 2. Hide: soft-dismiss tombstones + soft archive flag.
    assert.equal(dismissThread(db, dismissedExt.id), true);
    assert.equal(dismissThread(db, dismissedManaged.id), true);
    assert.equal(updateThread(db, archivedExt.id, { archived: true })?.archived, true);

    // Global cross-session search excludes hidden threads on every path.
    assert.equal(hitCount("TOMBSTONE_HIT_EN"), 0);
    assert.equal(hitCount("隐藏标记中文"), 0);
    assert.equal(hitCount("ARCHIVE_HIT_EN"), 0);
    assert.equal(hitCount("MANAGED_HIDDEN_TOKEN"), 0);
    // Explicitly thread-scoped search must not resurrect a hidden thread either.
    assert.equal(hitCount("TOMBSTONE_HIT_EN", { threadId: dismissedExt.id }), 0);
    assert.equal(hitCount("MANAGED_HIDDEN_TOKEN", { threadId: dismissedManaged.id }), 0);
    // Visible control thread keeps hitting on both ASCII (FTS) and CJK (LIKE).
    assert.equal(hitCount("VISIBLE_HIT_EN"), 1);
    assert.equal(hitCount("可见标记中文"), 1);

    // 3. Re-import clears the tombstone and searchability comes back.
    db.prepare(`UPDATE agent_threads SET dismissed_at = NULL, updated_at = ? WHERE id = ?`).run(
      new Date().toISOString(),
      dismissedExt.id,
    );
    assert.equal(hitCount("TOMBSTONE_HIT_EN"), 1);

    // 4. Lazy warming skips hidden sessions so they never burn indexing I/O.
    const warmDismissed = insertThread(db, {
      name: "Warm Dismissed",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      origin: "observed",
      transcript_path: writeTranscript("warm-dismissed.jsonl", "WARM_DISMISSED_TOKEN"),
      last_seen_at: "2026-12-08T12:00:00Z",
    });
    const warmArchived = insertThread(db, {
      name: "Warm Archived",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      origin: "observed",
      transcript_path: writeTranscript("warm-archived.jsonl", "WARM_ARCHIVED_TOKEN"),
      archived: true,
      last_seen_at: "2026-12-08T12:00:01Z",
    });
    const warmVisible = insertThread(db, {
      name: "Warm Visible",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      origin: "observed",
      transcript_path: writeTranscript("warm-visible.jsonl", "WARM_VISIBLE_TOKEN"),
      last_seen_at: "2026-12-08T12:00:02Z",
    });
    assert.equal(dismissThread(db, warmDismissed.id), true);
    searchTranscripts(db, "VISIBLE_HIT_EN");
    const indexedIds = new Set(
      (db.prepare(`SELECT thread_id FROM transcript_index_state`).all() as Array<{ thread_id: string }>).map(
        (r) => r.thread_id,
      ),
    );
    assert.equal(indexedIds.has(warmDismissed.id), false, "lazy warm must skip dismissed threads");
    assert.equal(indexedIds.has(warmArchived.id), false, "lazy warm must skip archived threads");
    assert.equal(indexedIds.has(warmVisible.id), true, "lazy warm must still index visible threads");
    // The threadId-scoped warm branch must honor the same visibility filter.
    searchTranscripts(db, "WARM_DISMISSED_TOKEN", { threadId: warmDismissed.id });
    assert.equal(
      rowCount(`SELECT COUNT(*) AS n FROM transcript_index_state WHERE thread_id = ?`, warmDismissed.id),
      0,
      "threadId-scoped warm must skip dismissed threads",
    );
    // Fresh visible thread that the global warm pass above never touched, so
    // the scoped positive control proves the threadId branch really indexes.
    const scopedVisible = insertThread(db, {
      name: "Scoped Visible",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      origin: "observed",
      transcript_path: writeTranscript("scoped-visible.jsonl", "SCOPED_VISIBLE_TOKEN"),
      last_seen_at: "2026-12-08T12:00:03Z",
    });
    assert.equal(
      rowCount(`SELECT COUNT(*) AS n FROM transcript_index_state WHERE thread_id = ?`, scopedVisible.id),
      0,
      "precondition: scoped-visible thread is not indexed yet",
    );
    searchTranscripts(db, "SCOPED_VISIBLE_TOKEN", { threadId: scopedVisible.id });
    assert.equal(
      rowCount(`SELECT COUNT(*) AS n FROM transcript_index_state WHERE thread_id = ?`, scopedVisible.id),
      1,
      "threadId-scoped warm still indexes visible threads",
    );

    // 5. Hard delete drops the FTS mirror rows together with the cascaded tables.
    assert.equal(
      rowCount(`SELECT COUNT(*) AS n FROM transcript_entries_fts WHERE thread_id = ?`, dismissedExt.id) > 0,
      true,
      "precondition: dismissed thread still owns FTS mirror rows",
    );
    assert.equal(deleteThreadRow(db, dismissedExt.id), true);
    assert.equal(rowCount(`SELECT COUNT(*) AS n FROM transcript_entries_fts WHERE thread_id = ?`, dismissedExt.id), 0);
    assert.equal(rowCount(`SELECT COUNT(*) AS n FROM transcript_entries WHERE thread_id = ?`, dismissedExt.id), 0);
    assert.equal(rowCount(`SELECT COUNT(*) AS n FROM transcript_index_state WHERE thread_id = ?`, dismissedExt.id), 0);
    assert.equal(deleteThreadRow(db, dismissedExt.id), false, "second delete reports nothing left");

    // 6. Pruning stale empty shells drops their FTS mirror rows too (edge: a
    //    thread indexed before its transcript_path was cleared).
    const prunable = insertThread(db, {
      name: "Prunable Shell",
      kind: "external",
      runtime: "claude",
      workdir: dir,
      origin: "observed",
      transcript_path: writeTranscript("prunable.jsonl", "PRUNABLE_FTS_TOKEN"),
      last_seen_at: "2026-12-01T00:00:00Z",
    });
    syncThreadTranscriptIndex(db, {
      thread_id: prunable.id,
      runtime: "claude",
      transcript_path: prunable.transcript_path!,
    });
    assert.equal(
      rowCount(`SELECT COUNT(*) AS n FROM transcript_entries_fts WHERE thread_id = ?`, prunable.id) > 0,
      true,
      "precondition: prunable shell still owns FTS mirror rows",
    );
    db.prepare(`UPDATE agent_threads SET transcript_path = '' WHERE id = ?`).run(prunable.id);
    const pruneRes = pruneStaleEmptyExternalShells(db);
    assert.equal(pruneRes.prunedThreads, 1);
    assert.equal(
      rowCount(`SELECT COUNT(*) AS n FROM transcript_entries_fts WHERE thread_id = ?`, prunable.id),
      0,
      "prune must drop orphaned FTS mirror rows with the shell",
    );
  } finally {
    cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readTranscript initial load (cursor=0) returns newest limit items from EOF and pages backward cleanly", () => {
  const dir = mkdtempSync(join(tmpdir(), "cfx-tail-bottom-up-"));
  try {
    const file = join(dir, "session.jsonl");
    const lines = Array.from({ length: 20 }, (_, idx) =>
      JSON.stringify({
        type: "user",
        message: { content: `MSG_${String(idx + 1).padStart(2, "0")}` },
        timestamp: `2026-12-07T00:00:${String(idx).padStart(2, "0")}Z`,
      }),
    );
    const content = `${lines.join("\n")}\n`;
    writeFileSync(file, content, "utf8");
    const fileSize = Buffer.byteLength(content, "utf8");

    const page1 = readTranscript(
      { thread_id: "t-tail", runtime: "claude", transcript_path: file },
      { limit: 5 },
    );
    assert.equal(page1.available, true);
    assert.deepEqual(
      page1.items.map((it) => it.text),
      ["MSG_16", "MSG_17", "MSG_18", "MSG_19", "MSG_20"],
      "initial load must return the newest items at EOF, never the head of the tail window",
    );
    assert.equal(page1.has_more_before, true);
    assert.equal(page1.next_cursor, fileSize);
    assert.ok(typeof page1.oldest_offset === "number" && page1.oldest_offset > 0);

    const page2 = readTranscriptBefore(
      { thread_id: "t-tail", runtime: "claude", transcript_path: file },
      page1.oldest_offset!,
      { limit: 5 },
    );
    assert.deepEqual(
      page2.items.map((it) => it.text),
      ["MSG_11", "MSG_12", "MSG_13", "MSG_14", "MSG_15"],
    );
    assert.equal(page2.has_more_before, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
