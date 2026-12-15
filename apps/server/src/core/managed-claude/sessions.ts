import type {
  ForkSessionOptions,
  ForkSessionResult,
  GetSessionInfoOptions,
  GetSessionMessagesOptions,
  GetSubagentMessagesOptions,
  ListSessionsOptions,
  SDKSessionInfo,
  SessionMessage,
  SessionMutationOptions,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import type { ProviderSessionSummary } from "@conflux/shared";
import type { AdapterOfflineSession } from "../managed/adapter.js";
import { logger } from "../../log.js";

/**
 * Top-level Claude Agent SDK session operations (fork/rename/tag/archive and
 * subagent transcripts). These act on the CLI's own session files under
 * `~/.claude/projects` and need no live connection, only the project `dir`.
 *
 * The real implementations lazy-import the SDK package; tests inject fakes
 * through `ThreadManagerOptions.claudeSessionLoader` so no CLI is ever spawned.
 */

export interface ClaudeSdkSessionModule {
  forkSession(sessionId: string, options?: ForkSessionOptions): Promise<ForkSessionResult>;
  renameSession(sessionId: string, title: string, options?: SessionMutationOptions): Promise<void>;
  tagSession(sessionId: string, tag: string | null, options?: SessionMutationOptions): Promise<void>;
  archiveSession(sessionId: string, options?: SessionMutationOptions): Promise<void>;
  unarchiveSession(sessionId: string, options?: SessionMutationOptions): Promise<void>;
  deleteSession(sessionId: string, options?: SessionMutationOptions): Promise<void>;
  listSubagents(sessionId: string, options?: { dir?: string }): Promise<string[]>;
  getSubagentMessages(
    sessionId: string,
    agentId: string,
    options?: GetSubagentMessagesOptions,
  ): Promise<SessionMessage[]>;
  listSessions?(options?: ListSessionsOptions): Promise<SDKSessionInfo[]>;
  getSessionInfo?(sessionId: string, options?: GetSessionInfoOptions): Promise<SDKSessionInfo | undefined>;
  getSessionMessages?(sessionId: string, options?: GetSessionMessagesOptions): Promise<SessionMessage[]>;
}

/** Loads the real SDK module on first use. Overridable for tests. */
export const defaultClaudeSessionLoader = async (): Promise<ClaudeSdkSessionModule> => {
  const mod = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as ClaudeSdkSessionModule;
  return mod;
}

/** Cap on subagent transcript messages returned in one response. */
const SUBAGENT_MESSAGE_LIMIT = 200;

function toProviderSummary(info: SDKSessionInfo): ProviderSessionSummary | null {
  if (!info || typeof info.sessionId !== "string" || !info.sessionId) return null;
  return {
    session_id: info.sessionId,
    summary: typeof info.summary === "string" ? info.summary.slice(0, 500) : "",
    last_modified: typeof info.lastModified === "number" && Number.isFinite(info.lastModified) ? info.lastModified : 0,
    ...(typeof info.customTitle === "string" && info.customTitle ? { custom_title: info.customTitle.slice(0, 200) } : {}),
    ...(typeof info.firstPrompt === "string" && info.firstPrompt ? { first_prompt: info.firstPrompt.slice(0, 500) } : {}),
    ...(typeof info.gitBranch === "string" && info.gitBranch ? { git_branch: info.gitBranch.slice(0, 200) } : {}),
    ...(typeof info.cwd === "string" && info.cwd ? { cwd: info.cwd.slice(0, 500) } : {}),
    ...(typeof info.tag === "string" && info.tag ? { tag: info.tag.slice(0, 64) } : {}),
  };
}

export function createClaudeOfflineSession(
  loadModule: () => Promise<ClaudeSdkSessionModule> = defaultClaudeSessionLoader,
): AdapterOfflineSession {
  /** `dir` is optional for the SDK (it then searches all projects) but passing
   *  the thread's workdir keeps the lookup off the home-directory scan. */
  const dirOpts = (workdir: string): SessionMutationOptions =>
    workdir.trim() ? { dir: workdir } : {};

  return {
    async fork(workdir, providerThreadId, opts) {
      const mod = await loadModule();
      const res = await mod.forkSession(providerThreadId, {
        ...dirOpts(workdir),
        ...(opts?.upToMessageId ? { upToMessageId: opts.upToMessageId } : {}),
        ...(opts?.title ? { title: opts.title } : {}),
      });
      return typeof res?.sessionId === "string" && res.sessionId ? { sessionId: res.sessionId } : null;
    },

    async rename(workdir, providerThreadId, title) {
      const mod = await loadModule();
      await mod.renameSession(providerThreadId, title, dirOpts(workdir));
    },

    async tag(workdir, providerThreadId, tag) {
      const mod = await loadModule();
      await mod.tagSession(providerThreadId, tag, dirOpts(workdir));
    },

    async setArchived(workdir, providerThreadId, archived) {
      const mod = await loadModule();
      if (archived) {
        await mod.archiveSession(providerThreadId, dirOpts(workdir));
      } else {
        await mod.unarchiveSession(providerThreadId, dirOpts(workdir));
      }
    },

    async remove(workdir, providerThreadId) {
      const mod = await loadModule();
      await mod.deleteSession(providerThreadId, dirOpts(workdir));
    },

    async listSubagents(workdir, providerThreadId) {
      const mod = await loadModule();
      const ids = await mod.listSubagents(providerThreadId, dirOpts(workdir));
      return Array.isArray(ids)
        ? ids.filter((id): id is string => typeof id === "string" && id.length > 0).slice(0, 200)
        : [];
    },

    async getSubagentMessages(workdir, providerThreadId, agentId) {
      const mod = await loadModule();
      const messages = await mod.getSubagentMessages(providerThreadId, agentId, {
        ...dirOpts(workdir),
        limit: SUBAGENT_MESSAGE_LIMIT,
      });
      return Array.isArray(messages) ? messages : [];
    },

    async listSessions(workdir, limit = 50) {
      const mod = await loadModule();
      if (typeof mod.listSessions !== "function") return [];
      const rows = await mod.listSessions({
        ...dirOpts(workdir),
        limit: Math.max(1, Math.min(200, Math.floor(limit))),
      });
      return Array.isArray(rows)
        ? rows.map(toProviderSummary).filter((s): s is ProviderSessionSummary => s !== null)
        : [];
    },

    async getSessionInfo(workdir, providerThreadId) {
      const mod = await loadModule();
      if (typeof mod.getSessionInfo !== "function") return null;
      const info = await mod.getSessionInfo(providerThreadId, dirOpts(workdir));
      return info ? toProviderSummary(info) : null;
    },

    async getSessionMessages(workdir, providerThreadId, limit = 200) {
      const mod = await loadModule();
      if (typeof mod.getSessionMessages !== "function") return [];
      const messages = await mod.getSessionMessages(providerThreadId, {
        ...dirOpts(workdir),
        limit: Math.max(1, Math.min(500, Math.floor(limit))),
      });
      return Array.isArray(messages) ? messages : [];
    },
  };
}

/** The adapter's default offline session; failures are logged by the caller. */
export const claudeOfflineSession: AdapterOfflineSession = createClaudeOfflineSession();

/** Log a failed best-effort session sync without ever surfacing it to the user. */
export function logSessionSyncFailure(op: string, threadId: string, err: unknown): void {
  logger.debug(
    { err: err instanceof Error ? err.message : String(err), threadId, op },
    "claude sdk session sync skipped",
  );
}
