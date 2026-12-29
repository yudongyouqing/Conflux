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

export const ALL_CONFLUX_TABLES = [
  "delegations",
  "tool_invocations",
  "tool_policies",
  "plugin_settings",
  "plugin_states",
  "transcript_entries",
  "transcript_entries_fts",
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
  transport?: { resetAfterStorageWipe(): void } | null;
  onClearCaches?: () => void;
  removePath?: (target: string) => void;
}

export interface ResetAllResult {
  ok: true;
  cleared_tables: number;
  cleared_paths: number;
  failed_paths: string[];
}

// Wipe all Conflux settings, database records, and non-live dataDir files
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
    } catch { /* ignore */ }
  }

  let clearedPaths = 0;
  const failedPaths: string[] = [];
  const removePath = deps.removePath ?? ((target: string) => rmSync(target, { recursive: true, force: true }));
  const dbBase = dbPath !== ":memory:" ? basename(dbPath).toLowerCase() : "";
  const keepNames = new Set<string>([
    "desktop-server.log",
    "runtime.json",
    "daemon.lock",
    "daemon.log",
  ]);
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
        failedPaths.push(entry);
        logger.warn({ err, target }, "failed to remove dataDir entry during reset-all");
      }
    }
  }

  pluginSecrets?.clearCachedKey();
  deps.transport?.resetAfterStorageWipe();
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
