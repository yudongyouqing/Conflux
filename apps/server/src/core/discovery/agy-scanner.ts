import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import type { SessionLockState } from "@conflux/shared";
import {
  isPidAlive,
  makeLock,
  type DiscoveredRuntime,
  type DiscoveredSession,
  type RuntimeSessionScanner,
} from "./types.js";
import { readLinesFrom } from "./transcript-reader.js";

const HOST = hostname() || "localhost";
const MAX_TRACKED_CONVERSATIONS = 400;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

interface ProbeCacheEntry {
  lockSeen: boolean;
  pidAlive: boolean | null;
  mtimeMs: number;
  lock: SessionLockState;
  title: string | null;
}

/**
 * Antigravity stores conversations under a root with two variants:
 * `~/.gemini/antigravity-cli` (CLI) and `~/.gemini/antigravity` (IDE).
 * Presence locks under `presence/<conversation-id>.lock` mark live sessions;
 * transcript lives at `brain/<id>/.system_generated/logs/transcript.jsonl`.
 */
export function createAgyScanner(
  opts: { agyHomes?: Array<{ root: string; variant: string }> } = {},
): RuntimeSessionScanner {
  const homes =
    opts.agyHomes ??
    (["antigravity-cli", "antigravity"] as const).map((leaf) => ({
      root: join(homedir(), ".gemini", leaf),
      variant: leaf === "antigravity-cli" ? "antigravity-cli" : "antigravity-ide",
    }));
  const probeCache = new Map<string, ProbeCacheEntry>();

  function readPresenceLock(root: string): Map<string, number | null> {
    const map = new Map<string, number | null>();
    let entries: string[];
    try {
      entries = readdirSync(join(root, "presence"));
    } catch {
      return map;
    }
    for (const entry of entries) {
      if (!entry.endsWith(".lock")) continue;
      const id = entry.replace(/\.lock$/, "");
      let pid: number | null = null;
      try {
        const parsed = JSON.parse(readFileSync(join(root, "presence", entry), "utf8"));
        if (isRecord(parsed) && typeof parsed.pid === "number") pid = parsed.pid;
      } catch {
        // Lock bodies are opaque; a missing pid just means "presence only".
      }
      map.set(id, pid);
    }
    return map;
  }

  function listTranscripts(root: string): Array<{
    conversationId: string;
    path: string;
    mtimeMs: number;
  }> {
    const files: Array<{ conversationId: string; path: string; mtimeMs: number }> = [];
    let brains: string[];
    try {
      brains = readdirSync(join(root, "brain"), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return files;
    }
    for (const id of brains) {
      const tp = join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
      try {
        files.push({ conversationId: id, path: tp, mtimeMs: statSync(tp).mtimeMs });
      } catch {
        // conversation without a transcript is skipped
      }
    }
    return files;
  }

  function readLastRecords(path: string): Record<string, unknown>[] {
    const { lines } = readLinesFrom(path, 0);
    const out: Record<string, unknown>[] = [];
    for (const line of lines.slice(-40)) {
      try {
        const parsed = JSON.parse(line.text);
        if (isRecord(parsed)) out.push(parsed);
      } catch {
        // tolerate malformed lines
      }
    }
    return out;
  }

  function lastRecordUnclosed(records: Record<string, unknown>[]): boolean {
    const last = records[records.length - 1];
    if (!last) return false;
    const kindHint = String(
      last.kind ?? last.type ?? last.role ?? last.event ?? last.sender ?? "",
    ).toLowerCase();
    if (/assistant|model|agent|response|answer/.test(kindHint) && !/tool|function/.test(kindHint)) {
      // A final assistant text reply closes the turn.
      return false;
    }
    return true;
  }

  function titleFromRecords(records: Record<string, unknown>[]): string | null {
    for (const rec of records) {
      const kindHint = String(rec.kind ?? rec.type ?? rec.role ?? rec.sender ?? "").toLowerCase();
      if (!/user|human|prompt/.test(kindHint)) continue;
      const c = rec.content ?? rec.text ?? rec.message ?? rec.prompt;
      if (typeof c === "string" && c.trim()) return c.trim().replace(/\s+/g, " ").slice(0, 80);
    }
    return null;
  }

  function probe(
    root: string,
    file: { conversationId: string; path: string; mtimeMs: number },
    presencePid: number | null | undefined,
  ): ProbeCacheEntry {
    const lockSeen = presencePid !== undefined;
    // null = opaque lock file without a pid; true/false = checked liveness.
    const pidAlive = presencePid == null ? null : isPidAlive(presencePid);
    const cached = probeCache.get(file.path);
    if (
      cached &&
      cached.lockSeen === lockSeen &&
      cached.pidAlive === pidAlive &&
      cached.mtimeMs === file.mtimeMs &&
      !cached.lock.locked
    ) {
      return cached;
    }
    const records = readLastRecords(file.path);
    const now = Date.now();
    const activeWrite = now - file.mtimeMs < 15_000;
    let locked = false;
    if (lockSeen && pidAlive !== false) {
      // An opaque lock has no pid to vouch for it, so silence past the stale
      // window must expire it; a live pid keeps the session trusted.
      const stale = pidAlive === null && now - file.mtimeMs > 5 * 60_000;
      locked = !stale && (activeWrite || lastRecordUnclosed(records));
    }
    const entry: ProbeCacheEntry = {
      lockSeen,
      pidAlive,
      mtimeMs: file.mtimeMs,
      lock: makeLock({ locked, reason: "external_busy", host: HOST }),
      title: cached?.title ?? titleFromRecords(records),
    };
    probeCache.set(file.path, entry);
    return entry;
  }

  function buildSessions(root: string, variant: string): DiscoveredSession[] {
    const presence = readPresenceLock(root);
    return listTranscripts(root)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_TRACKED_CONVERSATIONS)
      .map((file) => {
        const probed = probe(root, file, presence.get(file.conversationId));
        return {
          runtime: "antigravity" as DiscoveredRuntime,
          external_session_id: file.conversationId,
          cwd: root,
          title: probed.title,
          transcript_path: file.path,
          source_variant: variant,
          pid: presence.get(file.conversationId) ?? null,
          lock: probed.lock,
          last_activity_at: new Date(file.mtimeMs).toISOString(),
        };
      });
  }

  return {
    runtime: "antigravity",
    watchRoots: homes.map((h) => h.root),
    scan(): DiscoveredSession[] {
      const out: DiscoveredSession[] = [];
      for (const home of homes) {
        if (!existsSync(home.root)) continue;
        out.push(...buildSessions(home.root, home.variant));
      }
      return out;
    },
    searchArchive(q: string, limit: number): DiscoveredSession[] {
      const needle = q.trim().toLowerCase();
      const out: DiscoveredSession[] = [];
      for (const home of homes) {
        if (!existsSync(home.root)) continue;
        for (const session of buildSessions(home.root, home.variant)) {
          if (out.length >= limit) return out;
          const hay = `${session.title ?? ""} ${session.external_session_id}`.toLowerCase();
          if (needle && !hay.includes(needle)) continue;
          out.push(session);
        }
      }
      return out;
    },
  };
}
