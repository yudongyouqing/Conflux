import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import type { DB } from "./db.js";
import type { DiscoveryCoordinator } from "./discovery/coordinator.js";
import type { FederationAggregator } from "./federation/aggregator.js";
import type { ExtensionHost } from "./extension-host.js";
import type { PluginSecretsStore } from "./plugin-secrets.js";
import type { ThreadManager } from "./threads/executor.js";
import { clearCliProbeCache } from "./cli-probe.js";
import { publishLiveEvent } from "./event-bus.js";
import { disposePrewarmedClaude } from "./managed-claude/prewarm.js";
import { logger } from "../log.js";

export const RESET_ALL_CONFIRM_TOKEN = "RESET_ALL" as const;

/**
 * Every user-data SQLite table owned by Conflux (in child-before-parent order).
 * Keep in sync with `SCHEMA_SQL` in `apps/server/src/core/db.ts`.
 */
export const ALL_CONFLUX_TABLES = [
  "delegations",
  "tool_invocations",
  "tool_policies",
  "plugin_settings",
  "plugin_states",
  "transcript_entries_fts",
  "transcript_entries",
  "transcript_index_state",
  "audit_log",
  "app_settings",
  "workflow_steps",
  "workflow_runs",
  "workflows",
  "context_entries",
  "thread_approvals",
  "thread_events",
  "thread_runs",
  "room_tasks",
  "messages",
  "edges",
  "room_members",
  "rooms",
  "thread_checkpoints",
  "agent_templates",
  "agent_threads",
  "projects",
] as const;

export interface ResetAllDependencies {
  db: DB;
  dbPath: string;
  dataDir: string;
  threadManager: ThreadManager;
  discovery?: DiscoveryCoordinator | null;
  federation?: FederationAggregator | null;
  federationEnabled?: boolean;
  extensionHost?: ExtensionHost | null;
  extensionHostAutoSync?: boolean;
  pluginSecrets?: PluginSecretsStore | null;
  onClearCaches?: () => void;
  /**
   * Seam over `rmSync(target, { recursive: true, force: true })` for one
   * dataDir entry. Injectable so tests can simulate Windows EBUSY/EPERM
   * locks deterministically instead of racing real file handles.
   */
  removePath?: (target: string) => void;
}

export interface ResetAllResult {
  ok: true;
  cleared_tables: number;
  cleared_paths: number;
  /** dataDir entry names whose removal failed (e.g. EBUSY/EPERM locks); empty when fully clean. */
  failed_paths: string[];
}

/**
 * Wipe all Conflux settings, database records, and non-live dataDir files
 * (attachments, backdrop media, plugin secrets key, backups, logs) without
 * touching user project repos or external CLI homes (`~/.claude`, `~/.codex`,
 * `~/.gemini`). Keeps the running HTTP server healthy and ready immediately.
 */
export async function resetAllLocalStorage(deps: ResetAllDependencies): Promise<ResetAllResult> {
  const {
    db,
    dbPath,
    dataDir,
    threadManager,
    discovery,
    federation,
    federationEnabled = false,
    extensionHost,
    extensionHostAutoSync = false,
    pluginSecrets,
    onClearCaches,
  } = deps;

  const discoveryWasEnabled = Boolean(discovery?.opts.enabled);

  // 1. Stop active background workers, managed threads, and discovery scanners
  //    so nothing writes back into SQLite while tables are being wiped.
  if (discoveryWasEnabled && discovery) {
    await discovery.pauseForReset();
  }
  if (federationEnabled && federation) {
    federation.stop();
  }
  await disposePrewarmedClaude();
  await threadManager.shutdown();
  if (extensionHost) {
    await extensionHost.resetAll();
  }

  // 2. Wipe every Conflux SQLite table + FTS5 index + autoincrement counters.
  let clearedTables = 0;
  const existingTables = new Set(
    (
      db
        .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
        .all() as Array<{ name: string }>
    ).map((r) => r.name),
  );

  db.pragma("foreign_keys = OFF");
  try {
    const wipeTx = db.transaction(() => {
      for (const table of ALL_CONFLUX_TABLES) {
        if (!existingTables.has(table)) continue;
        db.exec(`DELETE FROM "${table}"`);
        clearedTables += 1;
      }
      if (existingTables.has("sqlite_sequence")) {
        db.exec(`DELETE FROM sqlite_sequence`);
      }
    });
    wipeTx();
  } finally {
    db.pragma("foreign_keys = ON");
  }

  if (dbPath !== ":memory:") {
    try {
      db.pragma("wal_checkpoint(TRUNCATE)");
    } catch {
      // ignore busy WAL checkpoint
    }
  }

  // 3. Remove all non-live files/dirs under dataDir (attachments, backdrop
  //    media, plugin-secrets.key, backups, wake-logs, legacy DBs, etc.).
  let clearedPaths = 0;
  const failedPaths: string[] = [];
  const removePath = deps.removePath ?? ((target: string) => rmSync(target, { recursive: true, force: true }));
  const dbBase = dbPath !== ":memory:" ? basename(dbPath).toLowerCase() : "";
  const keepNames = new Set<string>(["desktop-server.log"]);
  if (dbBase) {
    keepNames.add(dbBase);
    keepNames.add(`${dbBase}-wal`);
    keepNames.add(`${dbBase}-shm`);
    keepNames.add(`${dbBase}-journal`);
  }

  if (dataDir && existsSync(dataDir)) {
    for (const entry of readdirSync(dataDir)) {
      if (keepNames.has(entry.toLowerCase())) continue;
      const target = join(dataDir, entry);
      try {
        removePath(target);
        clearedPaths += 1;
      } catch (err) {
        // Table wipes already succeeded — a locked leftover file must be
        // reported to the caller (and the UI), never silently swallowed.
        failedPaths.push(entry);
        logger.warn({ err, target }, "failed to remove dataDir entry during reset-all");
      }
    }
  }

  // 4. Clear in-memory caches and key material, then resume clean loops.
  pluginSecrets?.clearCachedKey();
  // Custom CLI paths lived in the settings rows just wiped — discovered
  // models/modes must go with them or stale entries linger past reset.
  clearCliProbeCache({ clearModels: true });
  onClearCaches?.();
  threadManager.startQueuePolling();

  if (federationEnabled && federation) {
    federation.restart();
  }
  if (discoveryWasEnabled && discovery) {
    discovery.resumeAfterReset();
  }
  if (extensionHostAutoSync && extensionHost) {
    void extensionHost.syncAll().catch((err) => {
      logger.warn({ err }, "extension host resync after reset-all failed");
    });
  }

  publishLiveEvent({
    type: "project.updated",
    payload: { action: "reset_all", cleared_tables: clearedTables },
  });
  logger.info({ clearedTables, clearedPaths, failedPaths, dataDir }, "conflux local settings & storage reset");

  return {
    ok: true,
    cleared_tables: clearedTables,
    cleared_paths: clearedPaths,
    failed_paths: failedPaths,
  };
}
