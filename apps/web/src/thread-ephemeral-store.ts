import type {
  RuntimeMcpPermissionMode,
  RuntimeMcpServerConfig,
} from "@conflux/shared";

export interface ThreadEphemeralState {
  dynamicMcpServers?: Record<string, RuntimeMcpServerConfig>;
  mcpPermissionModes?: Record<string, RuntimeMcpPermissionMode>;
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

// Mutate one thread's ephemeral record in place (object identity is stable).
export function updateThreadEphemeralState(
  threadId: string,
  patch: Partial<ThreadEphemeralState>,
): void {
  Object.assign(getThreadEphemeralState(threadId), patch);
}

export function clearThreadEphemeralState(threadId: string): void {
  stores.delete(threadId);
}
