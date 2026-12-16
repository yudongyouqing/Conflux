import type {
  RuntimeMcpPermissionMode,
  RuntimeMcpServerConfig,
} from "@conflux/shared";

/**
 * Client-only ephemeral per-thread UI state that the server does not persist:
 * dynamic MCP servers added from the MCP popover, per-server permission-mode
 * overrides, and the visual toggles of the composer control hub (fast mode,
 * effort level, thinking budget).
 *
 * It lives in a module-level map instead of component state, so switching
 * threads and coming back never forgets what the user set up — and the next
 * `setThreadMcpServers` call cannot silently wipe previously added servers
 * just because the popover remounted. Entries are cleared when a thread is
 * stopped, deleted or dismissed (see use-live-events).
 */
export interface ThreadEphemeralState {
  /** Dynamic MCP servers this client added for the thread (Claude sessions). */
  dynamicMcpServers?: Record<string, RuntimeMcpServerConfig>;
  /** Per-server MCP permission-mode overrides chosen in the popover. */
  mcpPermissionModes?: Record<string, RuntimeMcpPermissionMode>;
  /** Composer hub visual toggles. */
  fastMode?: boolean;
  effortLevel?: string | null;
  thinkingBudget?: number | null;
}

const stores = new Map<string, ThreadEphemeralState>();

export function getThreadEphemeralState(threadId: string): ThreadEphemeralState {
  let entry = stores.get(threadId);
  if (!entry) {
    entry = {};
    stores.set(threadId, entry);
  }
  return entry;
}

/** Mutate one thread's ephemeral record in place (object identity is stable). */
export function updateThreadEphemeralState(
  threadId: string,
  patch: Partial<ThreadEphemeralState>,
): void {
  Object.assign(getThreadEphemeralState(threadId), patch);
}

export function clearThreadEphemeralState(threadId: string): void {
  stores.delete(threadId);
}
