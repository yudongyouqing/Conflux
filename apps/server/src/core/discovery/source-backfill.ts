import { existsSync } from "node:fs";
import type { DB } from "../db.js";
import { invalidateProjectCache } from "../projects.js";
import { readAgySubagentIds } from "./agy-scanner.js";
import { isCodexSubagentSource } from "./codex-scanner.js";
import { readHeadLines } from "./transcript-reader.js";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function classifyCodexMeta(originator: unknown, source: unknown): string | null {
  const orig = typeof originator === "string" ? originator.trim().toLowerCase() : "";
  const src = typeof source === "string" ? source.trim().toLowerCase() : "";
  if (orig === "conflux") return "conflux";
  if (orig.includes("desktop") || orig.includes("app")) return "codex-app";
  if (orig.includes("vscode") || orig.includes("ide") || orig.includes("cursor") || orig.includes("windsurf")) {
    return "codex-ide";
  }
  if (orig.includes("tui") || orig.includes("cli") || orig.includes("exec")) return "codex-cli";
  if (src === "vscode") return "codex-ide";
  if (src === "cli" || src === "exec") return "codex-cli";
  return null;
}

function classifyClaudeEntrypoint(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (!lower) return null;
  if (lower.includes("desktop") || lower.includes("app")) return "claude-app";
  if (lower.includes("vscode") || lower.includes("ide") || lower.includes("cursor") || lower.includes("jetbrains")) {
    return "claude-ide";
  }
  if (lower.includes("sdk")) return "claude-sdk";
  if (lower === "cli" || lower.includes("terminal")) return "claude-cli";
  return null;
}

function inferVariantFromTranscript(runtime: string, transcriptPath: string): string | null {
  if (runtime === "antigravity") {
    const lower = transcriptPath.toLowerCase();
    if (lower.includes("antigravity-cli")) return "antigravity-cli";
    if (lower.includes("antigravity")) return "antigravity-ide";
    return null;
  }

  if (!existsSync(transcriptPath)) {
    return runtime === "claude" ? "claude-cli" : null;
  }

  const lines = readHeadLines(transcriptPath, 8192, 12);
  if (runtime === "codex") {
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        if (!isRecord(rec) || rec.type !== "session_meta" || !isRecord(rec.payload)) continue;
        return classifyCodexMeta(rec.payload.originator, rec.payload.source) ?? "codex-cli";
      } catch {
        continue;
      }
    }
    return "codex-cli";
  }

  if (runtime === "claude") {
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        if (!isRecord(rec)) continue;
        const found =
          classifyClaudeEntrypoint(rec.entrypoint) ??
          classifyClaudeEntrypoint(rec.source) ??
          classifyClaudeEntrypoint(rec.client);
        if (found) return found;
      } catch {
        continue;
      }
    }
    return "claude-cli";
  }

  return null;
}

/**
 * One-time idempotent startup backfill for historical external threads stored
 * before `source_variant` extraction was introduced (older than the 24h scan window).
 */
export function backfillLegacySourceVariants(db: DB): number {
  const rows = db
    .prepare(
      `SELECT id, runtime, transcript_path
       FROM agent_threads
       WHERE kind = 'external'
         AND (source_variant IS NULL OR source_variant = '')`,
    )
    .all() as Array<{ id: string; runtime: string; transcript_path: string | null }>;

  if (rows.length === 0) return 0;

  const updates: Array<{ id: string; variant: string }> = [];
  for (const row of rows) {
    let variant: string | null = null;
    if (row.transcript_path) {
      variant = inferVariantFromTranscript(row.runtime, row.transcript_path);
    } else if (row.runtime === "claude") {
      variant = "claude-cli";
    } else if (row.runtime === "codex") {
      variant = "codex-cli";
    }
    if (variant) {
      updates.push({ id: row.id, variant });
    }
  }

  if (updates.length === 0) return 0;

  const stmt = db.prepare(`UPDATE agent_threads SET source_variant = ? WHERE id = ?`);
  const tx = db.transaction(() => {
    for (const u of updates) stmt.run(u.variant, u.id);
  });
  tx();
  return updates.length;
}

function isCodexSubagentTranscript(transcriptPath: string): boolean {
  if (!existsSync(transcriptPath)) return false;
  const lines = readHeadLines(transcriptPath, 8192, 12);
  for (const line of lines) {
    try {
      const rec = JSON.parse(line);
      if (!isRecord(rec) || rec.type !== "session_meta" || !isRecord(rec.payload)) continue;
      return isCodexSubagentSource(rec.payload.source);
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Startup cleanup for previously-imported observed external threads that belong
 * to spawned Antigravity or Codex subagents. Never touches managed threads,
 * running/waiting threads, or threads participating in rooms/runs/messages.
 */
export function pruneObservedSubagentThreads(
  db: DB,
  opts: { agyHomes?: Array<{ root: string }> } = {},
): { prunedThreads: number; prunedProjects: number } {
  const candidates = db
    .prepare(
      `SELECT id, runtime, external_session_id, transcript_path
       FROM agent_threads
       WHERE kind = 'external'
         AND origin = 'observed'
         AND runtime IN ('antigravity', 'codex')
         AND NOT EXISTS (SELECT 1 FROM thread_events e WHERE e.thread_id = agent_threads.id)
         AND NOT EXISTS (SELECT 1 FROM thread_runs r WHERE r.thread_id = agent_threads.id)
         AND NOT EXISTS (SELECT 1 FROM thread_approvals a WHERE a.thread_id = agent_threads.id)
         AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.from_thread = agent_threads.id OR m.to_thread = agent_threads.id)
         AND NOT EXISTS (SELECT 1 FROM context_entries c WHERE c.thread_id = agent_threads.id)
         AND NOT EXISTS (SELECT 1 FROM room_members rm WHERE rm.thread_id = agent_threads.id)`,
    )
    .all() as Array<{
    id: string;
    runtime: string;
    external_session_id: string | null;
    transcript_path: string | null;
  }>;

  if (candidates.length === 0) return { prunedThreads: 0, prunedProjects: 0 };

  const agySubagentIds = new Set<string>();
  const hasAgyCandidates = candidates.some((c) => c.runtime === "antigravity");
  if (hasAgyCandidates && opts.agyHomes?.length) {
    for (const home of opts.agyHomes) {
      for (const id of readAgySubagentIds(home.root)) {
        agySubagentIds.add(id);
      }
    }
  }

  const toDelete: string[] = [];
  for (const row of candidates) {
    if (row.runtime === "antigravity") {
      if (row.external_session_id && agySubagentIds.has(row.external_session_id)) {
        toDelete.push(row.id);
      }
    } else if (row.runtime === "codex") {
      if (row.transcript_path && isCodexSubagentTranscript(row.transcript_path)) {
        toDelete.push(row.id);
      }
    }
  }

  if (toDelete.length === 0) return { prunedThreads: 0, prunedProjects: 0 };

  const delFts = db.prepare(`DELETE FROM transcript_entries_fts WHERE thread_id = ?`);
  const delThread = db.prepare(`DELETE FROM agent_threads WHERE id = ?`);
  const tx = db.transaction(() => {
    let prunedThreads = 0;
    for (const id of toDelete) {
      delFts.run(id);
      prunedThreads += delThread.run(id).changes;
    }
    // The project's plugin enable/trust slots die with it; leaving orphaned
    // rows would resurrect stale state for a future project reusing the id.
    db.prepare(
      `DELETE FROM plugin_states
       WHERE scope = 'project'
         AND project_id IN (
           SELECT id FROM projects
           WHERE is_git_repo = 0
             AND NOT EXISTS (SELECT 1 FROM agent_threads t WHERE t.project_id = projects.id)
             AND NOT EXISTS (SELECT 1 FROM rooms r WHERE r.project_id = projects.id)
             AND NOT EXISTS (SELECT 1 FROM context_entries c WHERE c.project_id = projects.id)
             AND NOT EXISTS (SELECT 1 FROM workflows w WHERE w.project_id = projects.id)
         )`,
    ).run();
    const delProjects = db
      .prepare(
        `DELETE FROM projects
         WHERE is_git_repo = 0
           AND NOT EXISTS (SELECT 1 FROM agent_threads t WHERE t.project_id = projects.id)
           AND NOT EXISTS (SELECT 1 FROM rooms r WHERE r.project_id = projects.id)
           AND NOT EXISTS (SELECT 1 FROM context_entries c WHERE c.project_id = projects.id)
           AND NOT EXISTS (SELECT 1 FROM workflows w WHERE w.project_id = projects.id)`,
      )
      .run();
    return { prunedThreads, prunedProjects: delProjects.changes };
  });
  const result = tx();
  if (result.prunedProjects > 0) {
    invalidateProjectCache(db);
  }
  return result;
}
