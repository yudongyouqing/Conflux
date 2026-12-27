import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ensureAgySummary, initGitDir, makeDb } from "./helpers.js";
import { DiscoveryCoordinator } from "../core/discovery/coordinator.js";
import { createClaudeScanner, normalizeClaudeVariant } from "../core/discovery/claude-scanner.js";
import { createAgyScanner } from "../core/discovery/agy-scanner.js";
import { createCodexScanner, normalizeCodexVariant } from "../core/discovery/codex-scanner.js";
import {
  MAX_CATALOG_RESULTS,
  MAX_CATALOG_SCAN_PER_SCANNER,
  resolveScanLock,
  sanitizeArchiveCap,
  WAITING_INPUT_PID_TIMEOUT_MS,
  type RuntimeSessionScanner,
} from "../core/discovery/types.js";
import { backfillLegacySourceVariants } from "../core/discovery/source-backfill.js";
import { isNoiseProjectDir, listProjects } from "../core/projects.js";
import { insertThread, listThreads } from "../core/threads/store.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function ensureFile(path: string, content: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
}

/** Bump mtime deterministically so probe caches see each fixture change. */
function touch(path: string, atMs = Date.now()): void {
  const t = new Date(atMs);
  utimesSync(path, t, t);
}

function claudeUserLineWithCwd(text: string, cwd: string): string {
  return `${JSON.stringify({
    type: "user",
    cwd,
    message: { content: text },
    timestamp: new Date().toISOString(),
  })}\n`;
}

// ---- F5-02: bounded async archive catalog search ----

test("scanner searchArchive is async, yields to the event loop, and reports honest truncation", async () => {
  const home = tempDir("cfx-arch-yield-");
  const repo = tempDir("cfx-arch-yieldrepo-");
  try {
    // 60 sessions cross the 25-file yield cadence more than once.
    for (let i = 0; i < 60; i++) {
      const p = join(home, "projects", "C--repo", `sess-yield-${String(i).padStart(3, "0")}.jsonl`);
      ensureFile(p, claudeUserLineWithCwd(`会话 ${i}`, repo));
      touch(p, Date.now() - i * 60_000);
    }
    const scanner = createClaudeScanner({ claudeHome: home });

    // setImmediate callbacks queued before the scan must run before it
    // resolves: a fully synchronous scan would settle via microtasks alone
    // and leave these macrotask ticks still pending at assertion time.
    const ticks: number[] = [];
    for (let i = 0; i < 3; i++) setImmediate(() => ticks.push(i));
    const result = await scanner.searchArchive("", 100, { probeCap: 100 });
    assert.deepEqual(ticks, [0, 1, 2], "archive scans must keep servicing event-loop callbacks");
    assert.equal(result.sessions.length, 60);
    assert.equal(result.has_more, false, "fully scanned archive must not claim truncation");

    const capped = await scanner.searchArchive("", 100, { probeCap: 10 });
    assert.equal(capped.sessions.length, 10, "probe cap bounds the number of scanned files");
    assert.equal(capped.has_more, true, "stopping early with files left must flag truncation");
    assert.ok(capped.sessions[0].external_session_id.startsWith("sess-yield-000"));
    assert.ok(capped.sessions[9].external_session_id.startsWith("sess-yield-009"));
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("coordinator archive catalog search respects bounded caps with has_more and newest-first ordering", async () => {
  assert.equal(MAX_CATALOG_SCAN_PER_SCANNER, 500, "per-scanner probe hard cap stays bounded");
  assert.equal(MAX_CATALOG_RESULTS, 500, "catalog result hard cap stays bounded");

  const { db, cleanup } = makeDb();
  const home = tempDir("cfx-arch-cat-");
  const repo = tempDir("cfx-arch-catrepo-");
  try {
    for (let i = 0; i < 6; i++) {
      const p = join(home, "projects", "C--repo", `sess-cat-${String(i).padStart(2, "0")}.jsonl`);
      ensureFile(p, claudeUserLineWithCwd(`目录会话 ${i}`, repo));
      touch(p, Date.now() - i * 3600_000);
    }
    const coordinator = new DiscoveryCoordinator(db, {
      enabled: true,
      claudeHome: home,
      // Empty stubs: unit tests must never touch the real ~/.codex / ~/.gemini.
      codexHome: join(home, "codex-empty"),
      agyHomes: [],
    });

    // Probe-cap truncation: only the newest files are scanned.
    const probed = await coordinator.searchArchivedSessionsPage("", undefined, 50, {
      includeRecent: true,
      catalog: true,
      probeCap: 3,
    });
    assert.equal(probed.sessions.length, 3);
    assert.equal(probed.has_more, true);
    assert.deepEqual(
      probed.sessions.map((s) => s.external_session_id),
      ["sess-cat-00", "sess-cat-01", "sess-cat-02"],
    );

    // Result-cap truncation with a generous probe budget.
    const paged = await coordinator.searchArchivedSessionsPage("", undefined, 50, {
      includeRecent: true,
      catalog: true,
      resultCap: 4,
    });
    assert.equal(paged.sessions.length, 4);
    assert.equal(paged.has_more, true);

    // Complete scan: everything is returned newest-first with no truncation.
    const full = await coordinator.searchArchivedSessionsPage("", undefined, 50, {
      includeRecent: true,
      catalog: true,
    });
    assert.equal(full.sessions.length, 6);
    assert.equal(full.has_more, false);
    const times = full.sessions.map((s) => Date.parse(s.last_activity_at));
    assert.deepEqual([...times].sort((a, b) => b - a), times, "sessions must be ordered newest first");

    // NaN caps must fall back to the hard defaults instead of blanking the
    // page or silently un-bounding the probe walk.
    const nanSafe = await coordinator.searchArchivedSessionsPage("", undefined, 50, {
      includeRecent: true,
      catalog: true,
      resultCap: Number.NaN,
      probeCap: Number.NaN,
    });
    assert.equal(nanSafe.sessions.length, 6, "NaN resultCap falls back to the default cap");
    assert.equal(nanSafe.has_more, false);
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
});

test("sanitizeArchiveCap clamps injectable caps safely", () => {
  assert.equal(sanitizeArchiveCap(3.7, 500), 3, "fractional caps floor to whole files");
  assert.equal(sanitizeArchiveCap(0, 500), 1, "zero clamps up to one probe");
  assert.equal(sanitizeArchiveCap(-5, 500), 1, "negative caps clamp up to one probe");
  assert.equal(sanitizeArchiveCap(Number.NaN, 500), 500, "NaN falls back to the default");
  assert.equal(sanitizeArchiveCap(undefined, 500), 500, "undefined falls back to the default");
  assert.equal(
    sanitizeArchiveCap(Number.POSITIVE_INFINITY, 500),
    Number.POSITIVE_INFINITY,
    "Infinity passes through for targeted full-archive lookups",
  );
});

// ---- F5-04: waiting_user_input lock expiry on PID reuse ----
test("resolveScanLock keeps waiting_user_input locked for multi-hour pauses but expires PID-reuse staleness", () => {
  const waiting = {
    pidAlive: true,
    unclosedTurn: true,
    waitingUserInput: true,
    host: "lock-test",
  };
  const twoHoursAgo = Date.now() - 2 * 60 * 60_000;

  const paused = resolveScanLock({ ...waiting, mtimeMs: twoHoursAgo });
  assert.equal(paused.locked, true, "2h pause with live pid stays locked past STALE_LOCK_TIMEOUT_MS");
  assert.equal(paused.reason, "waiting_user_input");

  const reused = resolveScanLock({
    ...waiting,
    mtimeMs: Date.now() - (WAITING_INPUT_PID_TIMEOUT_MS + 60 * 60_000),
  });
  assert.equal(reused.locked, false, "12h+ silence means the alive pid is a reused unrelated process");

  assert.equal(
    resolveScanLock({ ...waiting, mtimeMs: null }).locked,
    false,
    "missing mtime must never lock permanently",
  );

  assert.equal(
    resolveScanLock({ ...waiting, mtimeMs: Date.now() + 5 * 60_000 }).locked,
    true,
    "future mtime (clock skew) counts as within the cap",
  );

  assert.equal(
    resolveScanLock({ ...waiting, pidAlive: false, mtimeMs: twoHoursAgo }).locked,
    false,
    "dead pid unlocks immediately",
  );
});

test("claude and agy scanners release waiting_user_input locks once the PID-reuse age cap passes", () => {
  const claudeHome = tempDir("cfx-reuse-claude-");
  const agyRoot = tempDir("cfx-reuse-agy-");
  const repo = tempDir("cfx-reuse-repo-");
  try {
    const claudeId = "sess-reuse-claude";
    const claudeFile = join(claudeHome, "projects", "C--repo", `${claudeId}.jsonl`);
    ensureFile(
      claudeFile,
      JSON.stringify({
        type: "assistant",
        cwd: repo,
        message: {
          stop_reason: "tool_use",
          content: [{ type: "tool_use", id: "tu_1", name: "AskUserQuestion", input: {} }],
        },
      }) + "\n",
    );
    ensureFile(
      join(claudeHome, "sessions", `${claudeId}.json`),
      JSON.stringify({ pid: process.pid, sessionId: claudeId, cwd: repo }),
    );
    const claudeScanner = createClaudeScanner({ claudeHome });

    touch(claudeFile, Date.now() - 2 * 60 * 60_000);
    const stillWaiting = claudeScanner.scan().find((s) => s.external_session_id === claudeId)!;
    assert.ok(stillWaiting);
    assert.equal(stillWaiting.lock.locked, true, "2h Claude pause with live pid stays locked");
    assert.equal(stillWaiting.lock.reason, "waiting_user_input");

    touch(claudeFile, Date.now() - (WAITING_INPUT_PID_TIMEOUT_MS + 60 * 60_000));
    assert.equal(
      claudeScanner.scan().find((s) => s.external_session_id === claudeId)!.lock.locked,
      false,
      "13h Claude pause with an alive (reused) pid must unlock",
    );

    const agyWaitingLine = JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      tool_calls: [{ name: "ask_question", args: {} }],
    });
    const agyId = "conv-reuse-agy";
    const agyTranscript = join(agyRoot, "brain", agyId, ".system_generated", "logs", "transcript.jsonl");
    ensureFile(agyTranscript, `${agyWaitingLine}\n`);
    ensureFile(join(agyRoot, "presence", `${agyId}.lock`), JSON.stringify({ pid: process.pid }));
    ensureAgySummary(agyRoot, agyId, repo);
    const agyScanner = createAgyScanner({ agyHomes: [{ root: agyRoot, variant: "antigravity-cli" }] });

    touch(agyTranscript, Date.now() - 2 * 60 * 60_000);
    const agyWaiting = agyScanner.scan().find((s) => s.external_session_id === agyId)!;
    assert.equal(agyWaiting.lock.locked, true, "2h AGY pause with live pid stays locked");
    assert.equal(agyWaiting.lock.reason, "waiting_user_input");

    touch(agyTranscript, Date.now() - (WAITING_INPUT_PID_TIMEOUT_MS + 60 * 60_000));
    assert.equal(
      agyScanner.scan().find((s) => s.external_session_id === agyId)!.lock.locked,
      false,
      "13h AGY pause with an alive (reused) pid must unlock",
    );

    // Opaque presence lock (readable JSON without a pid) caps at 1 hour.
    const opaqueId = "conv-reuse-opaque";
    const opaqueTranscript = join(agyRoot, "brain", opaqueId, ".system_generated", "logs", "transcript.jsonl");
    ensureFile(opaqueTranscript, `${agyWaitingLine}\n`);
    ensureFile(join(agyRoot, "presence", `${opaqueId}.lock`), "{}");
    ensureAgySummary(agyRoot, opaqueId, repo);
    touch(opaqueTranscript, Date.now() - 30 * 60_000);
    assert.equal(
      agyScanner.scan().find((s) => s.external_session_id === opaqueId)!.lock.locked,
      true,
      "30m opaque AGY wait stays locked",
    );
    touch(opaqueTranscript, Date.now() - 2 * 60 * 60_000);
    assert.equal(
      agyScanner.scan().find((s) => s.external_session_id === opaqueId)!.lock.locked,
      false,
      "opaque AGY wait beyond the 1h no-pid cap unlocks",
    );
  } finally {
    rmSync(claudeHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(agyRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

// ---- F5-C2: shared variant normalization between scanners and backfill ----

test("source-backfill reuses the scanner variant normalizers for identical classification", () => {
  const claudeInputs: Array<[string, string | null]> = [
    ["claude-desktop", "claude-app"],
    ["VSCode extension", "claude-ide"],
    ["cursor", "claude-ide"],
    ["jetbrains", "claude-ide"],
    ["claude-sdk", "claude-sdk"],
    ["cli", "claude-cli"],
    ["terminal", "claude-cli"],
    ["mystery-host", null],
  ];
  for (const [raw, expected] of claudeInputs) {
    assert.equal(normalizeClaudeVariant(raw), expected, `claude variant for ${raw}`);
  }

  const codexInputs: Array<[string, string | undefined, string | null]> = [
    ["conflux", undefined, "conflux"],
    ["Codex Desktop", "vscode", "codex-app"],
    ["vscode", undefined, "codex-ide"],
    ["codex exec", undefined, "codex-cli"],
    ["random-origin", "cli", "codex-cli"],
    ["random-origin", "vscode", "codex-ide"],
    ["random-origin", "unknown-source", null],
  ];
  for (const [originator, source, expected] of codexInputs) {
    assert.equal(normalizeCodexVariant(originator, source), expected, `codex variant for ${originator}/${source}`);
  }

  // End-to-end: backfilled rows carry exactly the scanner-side labels.
  const { db, cleanup } = makeDb();
  const dir = tempDir("cfx-variant-parity-");
  try {
    const claudeRaw = "cursor";
    const codexRaw = "Codex Desktop";
    const claudeFile = join(dir, "parity-claude.jsonl");
    const codexFile = join(dir, "parity-codex.jsonl");
    ensureFile(
      claudeFile,
      JSON.stringify({ type: "user", entrypoint: claudeRaw, message: { content: "hi" } }) + "\n",
    );
    ensureFile(
      codexFile,
      JSON.stringify({ type: "session_meta", payload: { id: "cx-parity", cwd: dir, originator: codexRaw } }) + "\n",
    );
    insertThread(db, {
      id: "parity-claude",
      name: "Parity Claude",
      kind: "external",
      origin: "observed",
      runtime: "claude",
      workdir: dir,
      transcript_path: claudeFile,
    });
    insertThread(db, {
      id: "parity-codex",
      name: "Parity Codex",
      kind: "external",
      origin: "observed",
      runtime: "codex",
      workdir: dir,
      transcript_path: codexFile,
    });
    assert.equal(backfillLegacySourceVariants(db), 2);
    const byId = new Map(listThreads(db).map((t) => [t.id, t]));
    assert.equal(byId.get("parity-claude")?.source_variant, normalizeClaudeVariant(claudeRaw));
    assert.equal(byId.get("parity-codex")?.source_variant, normalizeCodexVariant(codexRaw, undefined));
  } finally {
    cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- F5-C4: AGY missing-cwd sessions never enter the catalog or mint junk projects ----

test("agy conversations without a summary workspace cwd are skipped instead of falling back to the tool root", async () => {
  const root = tempDir("cfx-agy-nocwd-");
  const repo = tempDir("cfx-agy-nocwdrepo-");
  try {
    const withCwd = "conv-has-cwd";
    const withoutCwd = "conv-no-cwd";
    const summaryDb = new Database(join(root, "conversation_summaries.db"));
    summaryDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]'
      );
    `);
    const ins = summaryDb.prepare(
      `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) VALUES (?, ?, ?)`,
    );
    ins.run(withCwd, "有目录", JSON.stringify([pathToFileURL(repo).href]));
    ins.run(withoutCwd, "无目录", "[]");
    summaryDb.close();

    for (const id of [withCwd, withoutCwd]) {
      const p = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      ensureFile(p, JSON.stringify({ type: "USER_INPUT", content: `会话 ${id}` }) + "\n");
      touch(p);
    }
    const scanner = createAgyScanner({ agyHomes: [{ root, variant: "antigravity-cli" }] });
    const scanned = scanner.scan();
    assert.deepEqual(
      scanned.map((s) => s.external_session_id),
      [withCwd],
      "cwd-less conversation must not be discovered",
    );
    assert.ok(scanned.every((s) => s.cwd !== root), "the internal tool root must never leak in as a workdir");
    const archived = await scanner.searchArchive("", 20);
    assert.deepEqual(
      archived.sessions.map((s) => s.external_session_id),
      [withCwd],
      "cwd-less conversation must not enter the archive catalog",
    );
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("importArchivedSession never mints project rows for noise directories even with ensure_project", async () => {
  const { db, cleanup } = makeDb();
  const home = tempDir("cfx-imp-noise-");
  const noiseDir = join(home, "tool-root", ".codex");
  const repoDir = join(home, "real-repo");
  try {
    mkdirSync(noiseDir, { recursive: true });
    initGitDir(repoDir);

    const noiseId = "sess-noise-cwd";
    const repoId = "sess-repo-cwd";
    ensureFile(
      join(home, "projects", "C--repo", `${noiseId}.jsonl`),
      claudeUserLineWithCwd("工具目录里的会话", noiseDir),
    );
    ensureFile(
      join(home, "projects", "C--repo", `${repoId}.jsonl`),
      claudeUserLineWithCwd("真实仓库会话", repoDir),
    );

    const coordinator = new DiscoveryCoordinator(db, {
      enabled: true,
      claudeHome: home,
      codexHome: join(home, "codex-empty"),
      agyHomes: [],
    });
    const noiseThread = await coordinator.importArchivedSession({
      runtime: "claude",
      external_session_id: noiseId,
      ensure_project: true,
    });
    assert.ok(noiseThread, "noise-cwd session still imports as a thread");
    const repoThread = await coordinator.importArchivedSession({
      runtime: "claude",
      external_session_id: repoId,
      ensure_project: true,
    });
    assert.ok(repoThread);

    const roots = listProjects(db).map((p) => p.root_path);
    assert.ok(!roots.includes(noiseDir), "noise directory must never be minted as a project row");
    assert.ok(roots.includes(repoDir), "a real git-repo workdir is still registered on import");

    // The guard blocks NOISE directories only — plain non-git folders must
    // stay eligible so the guard can never quietly widen into "git-only".
    assert.equal(
      isNoiseProjectDir("C:\\Users\\dev\\code\\plain-folder", false),
      false,
      "plain non-git folders are not noise",
    );
    assert.equal(isNoiseProjectDir("/home/dev/code/plain-folder", false), false);
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("codex and agy archive searches honor the probe cap and report honest truncation", async () => {
  const codexHome = tempDir("cfx-cap-codex-");
  const agyRoot = tempDir("cfx-cap-agy-");
  const repo = tempDir("cfx-cap-repo-");
  try {
    const dayDir = join(codexHome, "sessions", "2026", "12", "20");
    for (let i = 0; i < 5; i++) {
      const sid = `11112222-3333-4555-8666-${String(i).padStart(12, "0")}`;
      const p = join(dayDir, `rollout-2026-12-20T0${i}-00-00-${sid}.jsonl`);
      ensureFile(
        p,
        [
          JSON.stringify({ type: "session_meta", payload: { id: sid, cwd: repo } }),
          JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: `codex ${i}` } }),
        ].join("\n") + "\n",
      );
      touch(p, Date.now() - i * 60_000);
    }
    const codexScanner = createCodexScanner({ codexHome });
    const codexCapped = await codexScanner.searchArchive("", 100, { probeCap: 2 });
    assert.equal(codexCapped.sessions.length, 2, "codex probe cap bounds scanned rollouts");
    assert.equal(codexCapped.has_more, true);
    const codexFull = await codexScanner.searchArchive("", 100);
    assert.equal(codexFull.sessions.length, 5);
    assert.equal(codexFull.has_more, false, "fully scanned codex archive claims no truncation");

    for (let i = 0; i < 4; i++) {
      const id = `conv-cap-${i}`;
      const p = join(agyRoot, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      ensureFile(p, JSON.stringify({ type: "USER_INPUT", content: `agy ${i}` }) + "\n");
      ensureAgySummary(agyRoot, id, repo);
      touch(p, Date.now() - i * 60_000);
    }
    const agyScanner = createAgyScanner({ agyHomes: [{ root: agyRoot, variant: "antigravity-cli" }] });
    const agyCapped = await agyScanner.searchArchive("", 100, { probeCap: 2 });
    assert.equal(agyCapped.sessions.length, 2, "agy probe cap bounds scanned conversations");
    assert.equal(agyCapped.has_more, true);
    const agyFull = await agyScanner.searchArchive("", 100);
    assert.equal(agyFull.sessions.length, 4);
    assert.equal(agyFull.has_more, false, "fully scanned agy archive claims no truncation");
  } finally {
    rmSync(codexHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(agyRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("a failing scanner walk flags the archive page incomplete instead of claiming completeness", async () => {
  const { db, cleanup } = makeDb();
  const home = tempDir("cfx-scan-throw-");
  try {
    const coordinator = new DiscoveryCoordinator(db, {
      enabled: true,
      claudeHome: home,
      codexHome: join(home, "codex-empty"),
      agyHomes: [],
    });
    // Swap the claude scanner for one whose archive walk always rejects: the
    // page must degrade to has_more=true ("incomplete"), never assert the
    // archive was fully scanned.
    const rejecting: RuntimeSessionScanner = {
      runtime: "claude",
      watchRoots: [],
      scan: () => [],
      searchArchive: () => Promise.reject(new Error("disk gone")),
    };
    (coordinator as unknown as { scanners: RuntimeSessionScanner[] }).scanners[0] = rejecting;
    const res = await coordinator.searchArchivedSessionsPage("", undefined, 50, {
      includeRecent: true,
      catalog: true,
    });
    assert.deepEqual(res.sessions, []);
    assert.equal(res.has_more, true, "a crashed scanner walk must flag the page incomplete");
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("agy scanner serves the last good summary cache when conversation_summaries.db becomes unreadable", () => {
  const root = tempDir("cfx-agy-corrupt-");
  const repo = tempDir("cfx-agy-corruptrepo-");
  const convId = "conv-corrupt-1";
  try {
    const transcript = join(root, "brain", convId, ".system_generated", "logs", "transcript.jsonl");
    ensureFile(transcript, JSON.stringify({ type: "USER_INPUT", content: "降级前的会话" }) + "\n");
    ensureAgySummary(root, convId, repo);
    touch(transcript);

    const scanner = createAgyScanner({ agyHomes: [{ root, variant: "antigravity-cli" }] });
    assert.ok(scanner.scan().find((s) => s.external_session_id === convId), "healthy db discovers");

    // Corrupt the summary DB: the next read fails and must fall back to the
    // last good cache instead of silently dropping the conversation.
    writeFileSync(join(root, "conversation_summaries.db"), "not a sqlite database", "utf8");
    const degraded = scanner.scan().find((s) => s.external_session_id === convId);
    assert.ok(degraded, "stale summary cache keeps the conversation discoverable");
    assert.equal(degraded.cwd, repo, "stale cache still carries the real workspace cwd");
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    rmSync(repo, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
