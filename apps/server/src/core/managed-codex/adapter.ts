import type { DB } from "../db.js";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import {
  splitModelEffort,
  type CodexAppSummary,
  type CodexConfigEdit,
  type CodexExperimentalFeature,
  type CodexGatewayAuth,
  type CodexModelProviderCapabilities,
  type CodexModelProviderPatch,
  type CodexModelProviderSummary,
  type CodexPermissionProfile,
  type CodexPluginSummary,
  type CodexProviderSettings,
  type ElicitationAction,
  type ProviderSessionSummary,
  type ProviderTurnItemEntry,
  type ProviderTurnSummary,
  type RuntimeHookEntry,
  type RuntimeMcpResourceContent,
  type RuntimeMcpServerState,
  type RuntimeMcpServerStatus,
  type RuntimeSkillInfo,
  type ThreadAccountResponse,
  type ThreadAccountSummary,
  type ThreadElicitation,
  type ThreadRateLimitInfo,
  type ThreadReviewTarget,
  type ThreadContextUsage,
  type WindowsSandboxReadinessState,
} from "@conflux/shared";
import { logger } from "../../log.js";
import { nowIso } from "../db.js";
import {
  buildCodexManagedMcpArgs,
  buildThreadEnv,
  cleanSpawnEnv,
  resolveRuntimeExecutable,
  type ThreadLaunchSpec,
} from "../runtime-env.js";
import type {
  AdapterConnection,
  ManagedLaunchConfig,
  NormalizedHistoryTurn,
  NormalizedNotification,
  RuntimeAdapter,
  ServerRequestClassification,
} from "../managed/adapter.js";
import { normalizeNotification as normalizeCodexNotification, mergeFinalText, normalizeCodexThreadGoal } from "./events.js";
import { parseCodexModelList, type CodexModelListEntry } from "../cli-probe.js";
import { normalizeCodexRateLimitsResponse, normalizeCodexRateLimitWindow } from "./rate-limits.js";
import { sanitizeApprovalPayload, type ApprovalKind } from "./approvals.js";

const CLIENT_INFO = {
  clientInfo: { name: "conflux", title: "Conflux v2 Thread Executor", version: "2.0.0" },
  capabilities: null,
};

function developerInstructions(spec: ThreadLaunchSpec): string | null {
  return spec.instructions?.trim() ? spec.instructions.trim() : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cappedText(value: unknown, cap: number): string | undefined {
  return typeof value === "string" && value.trim() ? value.slice(0, cap) : undefined;
}

/**
 * True when the app-server answered an RPC with "no such method" (JSON-RPC
 * -32601 or its textual variants): the call is unsupported on that build, not
 * failed, so callers degrade gracefully instead of surfacing an error.
 */
export function isUnsupportedCodexRpc(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as Error & { code?: unknown }).code;
  if (code === -32601) return true;
  return /unknown method|method not found|no such method/i.test(err.message);
}

/** Upper bound for one injected context payload (matches CLI paste guards). */
const INJECT_TEXT_MAX_BYTES = 32 * 1024;

/**
 * Wrap plain text as the standard Responses API message item expected by
 * `thread/inject_items`, capped so one inject cannot flood the context.
 */
export function codexInjectTextItems(text: string): Array<Record<string, unknown>> {
  const buf = Buffer.from(text, "utf8");
  let clipped = text;
  if (buf.length > INJECT_TEXT_MAX_BYTES) {
    // Back off past any UTF-8 continuation bytes so we never split a multi-byte character.
    let end = INJECT_TEXT_MAX_BYTES;
    while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
    clipped = buf.subarray(0, end).toString("utf8");
  }
  return [
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: clipped }],
    },
  ];
}

/** Project a Codex app-server `Thread` record onto the shared session summary. */
function codexThreadToSummary(raw: unknown): ProviderSessionSummary | null {
  if (!isRecord(raw)) return null;
  const id = cappedText(raw.id, 128);
  if (!id) return null;
  const title = cappedText(raw.name ?? raw.title, 200);
  const preview = cappedText(raw.preview, 500);
  const git = isRecord(raw.gitInfo) ? raw.gitInfo : null;
  const branch = cappedText(git?.branch, 200);
  const cwd = cappedText(raw.cwd, 1024);
  // Codex `Thread.createdAt`/`updatedAt` are Unix seconds; normalize to ms to match ProviderSessionSummary.
  const stampMs = (v: unknown) => {
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return 0;
    return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  };
  return {
    session_id: id,
    summary: title ?? preview ?? "",
    last_modified: stampMs(raw.updatedAt) || stampMs(raw.createdAt),
    ...(title ? { custom_title: title } : {}),
    ...(preview ? { first_prompt: preview } : {}),
    ...(branch ? { git_branch: branch } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

/**
 * Project a Codex `CustomGatewayAuth` onto the shared wire shape. `envKey` is
 * the NAME of an environment variable; a raw secret never travels this path.
 */
function normalizeCodexGatewayAuth(raw: unknown): CodexGatewayAuth | null {
  if (!isRecord(raw)) return null;
  if (raw.mode === "none") return { mode: "none" };
  if (raw.mode === "environmentVariable") {
    const envKey = cappedText(raw.envKey, 256);
    return envKey ? { mode: "environmentVariable", env_key: envKey } : null;
  }
  if (raw.mode === "externallyConfigured") {
    const envKey = cappedText(raw.envKey, 256);
    return { mode: "externallyConfigured", env_key: envKey ?? null };
  }
  return null;
}

/**
 * Project a Codex `ProviderSettings` discriminated union onto the shared wire
 * shape. Unknown or malformed settings degrade to the neutral `openai` entry so
 * one bad row can never fail the whole provider list.
 */
function normalizeCodexProviderSettings(raw: unknown): CodexProviderSettings {
  if (!isRecord(raw)) return { type: "openai" };
  switch (raw.type) {
    case "customGateway": {
      const auth = normalizeCodexGatewayAuth(raw.auth);
      return { type: "customGateway", ...(auth ? { auth } : {}) };
    }
    case "bedrock":
      return {
        type: "bedrock",
        profile: cappedText(raw.profile, 256) ?? null,
        region: cappedText(raw.region, 128) ?? null,
      };
    case "gcp":
      return {
        type: "gcp",
        credential_file: cappedText(raw.credentialFile, 1024) ?? null,
        location: cappedText(raw.location, 128) ?? null,
        project_id: cappedText(raw.projectId, 256) ?? null,
      };
    default:
      return { type: "openai" };
  }
}

/** Project one `modelProvider/list` row onto the shared provider summary. */
function normalizeCodexModelProvider(raw: unknown): CodexModelProviderSummary | null {
  if (!isRecord(raw)) return null;
  const id = cappedText(raw.id, 128);
  if (!id) return null;
  return {
    id,
    name: cappedText(raw.name, 200) ?? id,
    base_url: cappedText(raw.baseUrl, 2048) ?? null,
    can_edit: raw.canEdit === true,
    settings: normalizeCodexProviderSettings(raw.settings),
  };
}

/** Map the app-server's connection state onto the shared runtime-neutral one. */
function codexMcpState(runtimeStatus: unknown): RuntimeMcpServerState {
  switch (runtimeStatus) {
    case "connected":
      return "connected";
    case "failed":
      return "failed";
    case "authenticationRequired":
      return "needs-auth";
    case "disabled":
      return "disabled";
    default:
      // notStarted | starting | cancelled | unknown all read as not-yet-connected.
      return "pending";
  }
}

/**
 * Project one page of `mcpServerStatus/list` onto the shared wire shape. The
 * app-server entry never carries credentials, but only connection facts are
 * copied out anyway — config stays server-side.
 */
export function normalizeCodexMcpStatus(list: unknown): RuntimeMcpServerStatus[] {
  if (!Array.isArray(list)) return [];
  const out: RuntimeMcpServerStatus[] = [];
  for (const raw of list) {
    if (!isRecord(raw)) continue;
    const name = cappedText(raw.name, 128);
    if (!name) continue;
    const serverInfo = isRecord(raw.serverInfo) ? raw.serverInfo : null;
    const tools = isRecord(raw.tools)
      ? Object.keys(raw.tools)
          .filter((t) => typeof t === "string" && t.length > 0)
          .slice(0, 200)
      : undefined;
    const discoveryErr = cappedText(raw.toolsError ?? raw.toolDiscoveryError, 500);
    out.push({
      name,
      status: codexMcpState(raw.runtimeStatus),
      ...(discoveryErr ? { error: discoveryErr } : {}),
      ...(cappedText(raw.environmentId, 64) ? { scope: cappedText(raw.environmentId, 64) } : {}),
      ...(raw.pluginId && typeof raw.pluginId === "string"
        ? { source: `plugin:${raw.pluginId.slice(0, 48)}` }
        : {}),
      server_version: cappedText(serverInfo?.version, 64) ?? null,
      ...(tools && tools.length > 0 ? { tools } : {}),
    });
  }
  return out;
}

/** Project one `mcpServer/resource/read` response; payloads are capped for display. */
export function normalizeCodexMcpResource(res: unknown): RuntimeMcpResourceContent[] {
  const rec = isRecord(res) ? res : {};
  const rawContents = Array.isArray(rec.contents) ? rec.contents : [];
  const out: RuntimeMcpResourceContent[] = [];
  for (const item of rawContents.slice(0, 50)) {
    if (!isRecord(item)) continue;
    const uri = cappedText(item.uri, 2048);
    if (!uri) continue;
    const text = cappedText(item.text, 64 * 1024);
    const blob = cappedText(item.blob, 256 * 1024);
    out.push({
      uri,
      ...(cappedText(item.mimeType, 128) ? { mime_type: cappedText(item.mimeType, 128) } : {}),
      ...(text ? { text } : {}),
      ...(typeof item.text === "string" && !text ? { text: "" } : {}),
      ...(blob ? { blob } : {}),
    });
  }
  return out;
}

export function defaultCodexLaunch(db: DB, spec: ThreadLaunchSpec): ManagedLaunchConfig {
  const executable = resolveRuntimeExecutable(db, "codex");
  const env = buildThreadEnv(spec, cleanSpawnEnv());
  const args = ["app-server"];
  if (db.name && db.name !== ":memory:") {
    env.CONFLUX_HOME = dirname(db.name);
    args.push(...buildCodexManagedMcpArgs(env, db));
  }
  return {
    executable,
    args,
    env,
    cwd: spec.workdir || process.cwd(),
  };
}

/** Map Conflux's approval/permission mode onto Codex app-server's `AskForApproval`. */
export function codexApprovalPolicy(mode: string | null | undefined): "on-request" | "untrusted" | "never" | null {
  const m = typeof mode === "string" ? mode.trim() : "";
  if (!m) return null;
  if (m === "never" || m === "auto" || m === "bypassPermissions" || m === "full-access") return "never";
  if (m === "untrusted" || m === "plan") return "untrusted";
  if (m === "on-request" || m === "ask" || m === "default" || m === "accept-edits" || m === "acceptEdits") {
    return "on-request";
  }
  return null;
}

function sanitizeHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.href;
    }
  } catch {
    // invalid URL
  }
  return null;
}

function normalizeRawCodexTurn(t: {
  id?: string;
  status?: string;
  error?: { message?: string } | null;
  items?: Array<{ type?: string; text?: string }>;
}): NormalizedHistoryTurn | null {
  if (typeof t?.id !== "string" || !t.id) return null;
  return {
    turnId: t.id,
    status: typeof t.status === "string" ? t.status : "completed",
    errorMessage: typeof t.error?.message === "string" ? t.error.message : null,
    finalText: mergeFinalText(
      (t.items ?? [])
        .filter((i) => i?.type === "agentMessage" && typeof i.text === "string")
        .map((i) => i.text as string),
    ),
  };
}

export const codexAdapter: RuntimeAdapter = {
  runtime: "codex",
  label: "Codex",

  defaultLaunch(db, agent) {
    return defaultCodexLaunch(db as DB, agent);
  },

  async initialize(conn) {
    const init = (await conn.request("initialize", CLIENT_INFO)) as { userAgent?: string };
    logger.info({ userAgent: init?.userAgent ?? null }, "managed codex app-server initialized");
  },

  async discoverModels(conn) {
    try {
      const res = (await conn.request("model/list", {})) as {
        data?: CodexModelListEntry[];
        models?: CodexModelListEntry[];
      };
      const raw = Array.isArray(res?.data) ? res.data : Array.isArray(res?.models) ? res.models : [];
      const parsed = parseCodexModelList(raw);
      if (parsed.models.length === 0 && !parsed.defaultModel) return null;
      return {
        models: parsed.models,
        ...(parsed.modelOptions.length > 0 ? { modelOptions: parsed.modelOptions } : {}),
        activeModel: parsed.defaultModel,
      };
    } catch {
      return null;
    }
  },

  async startThread(conn, agent, cwd) {
    // Preset instructions ride the protocol's developer-instructions slot
    // (the analog of claude's --append-system-prompt); terminal codex has
    // no CLI flag for this, managed mode must not lose it.
    const instructions = developerInstructions(agent);
    const { model: baseModel, effort } = splitModelEffort(agent.model);
    const approvalPolicy = codexApprovalPolicy(agent.approval_mode);
    const permissionProfile =
      agent.sandbox_enabled !== true &&
      typeof agent.sdk_config?.permission_profile === "string" &&
      agent.sdk_config.permission_profile.trim()
        ? agent.sdk_config.permission_profile.trim()
        : null;
    const started = (await conn.request("thread/start", {
      cwd,
      ...(baseModel ? { model: baseModel } : {}),
      ...(effort ? { config: { model_reasoning_effort: effort } } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}),
      ...(instructions ? { developerInstructions: instructions } : {}),
      ...(agent.sandbox_enabled === true
        ? { sandbox: "workspace-write" }
        : permissionProfile
          ? { permissions: permissionProfile }
          : {}),
    })) as { thread?: { id?: string } };
    const threadId = started?.thread?.id;
    if (!threadId) throw new Error("thread/start returned no thread id");
    return threadId;
  },

  async resumeThread(conn, agent, threadId) {
    // Re-attach the CURRENT preset instructions, like the terminal
    // launcher re-appends them on every resume: editing the preset between
    // crash and recovery takes effect on the resumed thread.
    const instructions = developerInstructions(agent);
    const approvalPolicy = codexApprovalPolicy(agent.approval_mode);
    const permissionProfile =
      agent.sandbox_enabled !== true &&
      typeof agent.sdk_config?.permission_profile === "string" &&
      agent.sdk_config.permission_profile.trim()
        ? agent.sdk_config.permission_profile.trim()
        : null;
    const resumed = (await conn.request("thread/resume", {
      threadId,
      excludeTurns: true,
      ...(approvalPolicy ? { approvalPolicy } : {}),
      ...(instructions ? { developerInstructions: instructions } : {}),
      ...(permissionProfile ? { permissions: permissionProfile } : {}),
    })) as {
      thread?: {
        id?: string;
        turns?: Array<{
          id: string;
          status: string;
          error?: { message?: string } | null;
          items?: Array<{ type?: string; text?: string }>;
        }>;
      };
    };
    if (resumed?.thread?.id && resumed.thread.id !== threadId) {
      throw new Error(`thread/resume returned a different thread: ${resumed.thread.id}`);
    }
    const resolvedId = resumed?.thread?.id ?? threadId;
    let rawTurns = Array.isArray(resumed?.thread?.turns) ? resumed.thread.turns : [];
    // C4: Modern app-server omits `thread.turns` when `excludeTurns: true`;
    // lazily hydrate the most recent page via `thread/turns/list`.
    if (rawTurns.length === 0) {
      try {
        const page = (await conn.request("thread/turns/list", {
          threadId: resolvedId,
          limit: 50,
          sortDirection: "desc",
        })) as {
          data?: Array<{
            id: string;
            status: string;
            error?: { message?: string } | null;
            items?: Array<{ type?: string; text?: string }>;
          }>;
        };
        if (Array.isArray(page?.data) && page.data.length > 0) {
          rawTurns = [...page.data].reverse();
        }
      } catch {
        // Older app-servers or mocks without `thread/turns/list` stay empty.
      }
    }
    const turns = rawTurns
      .map((t) => normalizeRawCodexTurn(t))
      .filter((t): t is NormalizedHistoryTurn => t !== null);
    return { threadId: resolvedId, turns };
  },

  async startTurn(conn, threadId, input) {
    const parsedModel = input.model ? splitModelEffort(input.model) : { model: "", effort: "" };
    const model = parsedModel.model || undefined;
    const effort = (input.effort?.trim() || parsedModel.effort || "").trim() || undefined;
    const approvalPolicy = codexApprovalPolicy(input.approvalMode);
    const extraDirs = (input.additionalDirectories ?? []).map((d) => d.trim()).filter(Boolean).slice(0, 16);
    const sandboxPolicy =
      input.sandboxEnabled === true && extraDirs.length > 0
        ? {
            type: "workspaceWrite" as const,
            writableRoots: extraDirs,
            networkAccess: false,
            excludeTmpdirEnvVar: false,
            excludeSlashTmp: false,
          }
        : undefined;
    const permissionProfile =
      !sandboxPolicy && typeof input.permissionProfile === "string" && input.permissionProfile.trim()
        ? input.permissionProfile.trim()
        : undefined;
    const skillBlocks = (input.skills ?? [])
      .filter((s) => typeof s?.name === "string" && s.name.trim() && typeof s?.path === "string" && s.path.trim())
      .slice(0, 16)
      .map((s) => ({ type: "skill" as const, name: s.name.trim(), path: s.path.trim() }));
    const turn = (await conn.request("turn/start", {
      threadId,
      input: [
        { type: "text", text: input.text, text_elements: [] },
        // Images already live on disk under their validated names; the
        // app-server reads them by path.
        ...(input.attachments ?? []).map((att) => ({ type: "localImage", path: att.path })),
        ...skillBlocks,
      ],
      ...(input.clientMessageId !== undefined
        ? { clientUserMessageId: String(input.clientMessageId) }
        : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(approvalPolicy ? { approvalPolicy } : {}),
      ...(sandboxPolicy ? { sandboxPolicy } : {}),
      ...(permissionProfile ? { permissions: permissionProfile } : {}),
      ...(input.outputSchema && typeof input.outputSchema === "object"
        ? { outputSchema: input.outputSchema }
        : {}),
    })) as { turn?: { id?: string } };
    const turnId = turn?.turn?.id;
    if (!turnId) throw new Error("turn/start returned no turn id");
    return turnId;
  },

  async setModel() {
    // Codex applies `model` and `effort` natively on the next `turn/start`
    // ("for this turn and subsequent turns"), so no process restart is needed.
    return true;
  },

  async setMode(_conn, _threadId, mode) {
    // Codex applies `approvalPolicy` natively on the next `turn/start`.
    return codexApprovalPolicy(mode) !== null;
  },

  async steerTurn(conn, threadId, turnId, input) {
    try {
      await conn.request("turn/steer", {
        threadId,
        expectedTurnId: turnId,
        input: [{ type: "text", text: input.text, text_elements: [] }],
        ...(input.clientMessageId !== undefined
          ? { clientUserMessageId: String(input.clientMessageId) }
          : {}),
      });
      return { accepted: true };
    } catch (err) {
      return { accepted: false, reason: err instanceof Error ? err.message : String(err) };
    }
  },

  async interrupt(conn, threadId, turnId) {
    await conn.request("turn/interrupt", { threadId, turnId });
  },

  async mcpStatus(conn, threadId) {
    try {
      // The app-server paginates its MCP inventory; a generous page keeps one
      // round trip the common case, and a next cursor triggers another fetch.
      const first = (await conn.request("mcpServerStatus/list", {
        threadId,
        limit: 200,
      })) as { data?: unknown; nextCursor?: string | null };
      const servers = normalizeCodexMcpStatus(first?.data);
      let cursor = typeof first?.nextCursor === "string" ? first.nextCursor : null;
      for (let page = 0; cursor && page < 4; page++) {
        const next = (await conn.request("mcpServerStatus/list", {
          threadId,
          limit: 200,
          cursor,
        })) as { data?: unknown; nextCursor?: string | null };
        servers.push(...normalizeCodexMcpStatus(next?.data));
        cursor = typeof next?.nextCursor === "string" ? next.nextCursor : null;
      }
      return servers;
    } catch (err) {
      // Older app-servers predate the inventory route; that reads as "unsupported".
      if (err instanceof Error && /mcpServerStatus\/list|unknown method|not found/i.test(err.message)) {
        return null;
      }
      throw err;
    }
  },

  async mcpReconnect(conn, _threadId, _serverName) {
    // The app-server has no per-server reconnect; it reloads the whole MCP
    // configuration, which re-evaluates every server's connection.
    await conn.request("config/mcpServer/reload", undefined);
  },

  async mcpOauthLogin(conn, threadId, serverName) {
    const res = (await conn.request("mcpServer/oauth/login", {
      name: serverName,
      threadId,
    })) as { authorizationUrl?: string; loginId?: string };
    let safeUrl: string | null = null;
    if (typeof res?.authorizationUrl === "string" && res.authorizationUrl.trim()) {
      try {
        const parsed = new URL(res.authorizationUrl.trim());
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          safeUrl = parsed.href;
        }
      } catch {
        safeUrl = null;
      }
    }
    return {
      authorizationUrl: safeUrl,
      loginId: typeof res?.loginId === "string" ? res.loginId : null,
    };
  },

  async mcpReadResource(conn, threadId, serverName, uri) {
    const res = (await conn.request("mcpServer/resource/read", {
      server: serverName,
      uri,
      threadId,
    })) as unknown;
    return normalizeCodexMcpResource(res);
  },

  async renameSession(conn, threadId, name) {
    await conn.request("thread/name/set", { threadId, name });
  },

  async archiveProviderSession(conn, threadId) {
    try {
      await conn.request("thread/archive", { threadId });
      return true;
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) return false;
      throw err;
    }
  },

  async unarchiveProviderSession(conn, threadId) {
    try {
      await conn.request("thread/unarchive", { threadId });
      return true;
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) return false;
      throw err;
    }
  },

  async setSessionArchived(conn, threadId, archived) {
    const ok = await (archived
      ? this.archiveProviderSession!(conn, threadId)
      : this.unarchiveProviderSession!(conn, threadId));
    if (!ok) {
      throw new Error(`thread/${archived ? "" : "un"}archive is not supported by this app-server`);
    }
  },

  async getProviderSessionInfo(conn, threadId, opts = {}) {
    let info: ProviderSessionSummary | null;
    try {
      // Lightweight metadata read: turns hydrate through thread/turns/list.
      const res = (await conn.request("thread/read", {
        threadId,
        includeTurns: false,
      })) as { thread?: unknown };
      info = codexThreadToSummary(res?.thread);
    } catch (err) {
      if (isUnsupportedCodexRpc(err)) return null;
      throw err;
    }
    let sessions: ProviderSessionSummary[] | undefined;
    try {
      const list = (await conn.request("thread/list", {
        ...(opts.cwd ? { cwd: opts.cwd } : {}),
        limit: 20,
        useStateDbOnly: true,
      })) as { data?: unknown };
      const rows = Array.isArray(list?.data)
        ? list.data
            .map((t) => codexThreadToSummary(t))
            .filter((s): s is ProviderSessionSummary => s !== null)
        : [];
      if (rows.length > 0) sessions = rows;
    } catch {
      // The sibling listing is supplemental metadata only.
    }
    return { info, ...(sessions ? { sessions } : {}) };
  },

  async deleteSession(conn, threadId) {
    await conn.request("thread/delete", { threadId });
  },

  async revertThread(conn, threadId, beforeTurnId) {
    await conn.request("thread/revert", { threadId, beforeTurnId });
  },

  // ---- Native thread goal (thread/goal/get|set|clear) & context injection ----
  async getGoal(conn, threadId) {
    const res = (await conn.request("thread/goal/get", { threadId })) as { goal?: unknown };
    return normalizeCodexThreadGoal(res?.goal);
  },

  async setGoal(conn, threadId, input) {
    // The schema REQUIRES `origin: "user"` on every write: "Missing provenance
    // does not supply user authorization", so it is stamped unconditionally.
    const res = (await conn.request("thread/goal/set", {
      threadId,
      ...(input.objective !== undefined ? { objective: input.objective } : {}),
      ...(input.status ? { status: input.status } : {}),
      ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
      origin: "user",
    })) as { goal?: unknown };
    const goal = normalizeCodexThreadGoal(res?.goal);
    if (!goal) throw new Error("thread/goal/set returned no goal");
    return goal;
  },

  async clearGoal(conn, threadId) {
    const res = (await conn.request("thread/goal/clear", {
      threadId,
      origin: "user",
    })) as { cleared?: boolean };
    return res?.cleared !== false;
  },

  async injectItems(conn, threadId, items) {
    await conn.request("thread/inject_items", { threadId, items });
  },

  async listTurns(conn, threadId) {
    const res = (await conn.request("thread/turns/list", {
      threadId,
      sortDirection: "desc",
      limit: 200,
    })) as { data?: Array<{ id?: string }> };
    if (!Array.isArray(res?.data)) return null;
    return res.data
      .map((t) => (typeof t?.id === "string" ? t.id : null))
      .filter((id): id is string => id !== null);
  },

  async shellCommand(conn, threadId, command, timeoutMs) {
    await conn.request("thread/shellCommand", {
      threadId,
      command,
      ...(typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs >= 0
        ? { timeoutMs: Math.min(Math.floor(timeoutMs), 24 * 3600 * 1000) }
        : {}),
    });
  },

  async forkProviderSession(conn, threadId, upToId) {
    const res = (await conn.request("thread/fork", {
      threadId,
      // Forking through one turn is inclusive; the app-server keeps every
      // earlier turn, and turns after it are omitted.
      ...(upToId ? { lastTurnId: upToId } : {}),
      // History hydrates through thread/turns/list on demand; skip copying it
      // into the fork response we never read.
      excludeTurns: true,
    })) as { thread?: { id?: string } };
    const forkedId = res?.thread?.id;
    return typeof forkedId === "string" && forkedId ? forkedId : null;
  },

  formatApprovalResponse(decision, extra, kind) {
    if (kind === "userInput") {
      if (decision !== "accept") {
        return { answers: {} };
      }
      const formatted: Record<string, { answers: string[] }> = {};
      for (const [qId, val] of Object.entries(extra?.answers ?? {})) {
        if (Array.isArray(val)) {
          formatted[qId] = { answers: val.map(String).filter((s) => s.length > 0) };
        } else if (typeof val === "string" && val.length > 0) {
          formatted[qId] = { answers: [val] };
        } else {
          formatted[qId] = { answers: [] };
        }
      }
      return { answers: formatted };
    }
    return { decision };
  },

  formatElicitationResponse(action: ElicitationAction, content) {
    // McpServerElicitationRequestResponse: content is nullable (decline and
    // cancel carry none) and `_meta` is always present on the wire.
    return { action, content: action === "accept" ? (content ?? null) : null, _meta: null };
  },

  async getAccountInfo(conn, providerThreadId) {
    try {
      const accountRes = (await conn.request("account/read", {})) as {
        account?:
          | { type: "apiKey" }
          | { type: "chatgpt"; email: string | null; planType: string; workspaceName: string | null }
          | { type: "amazonBedrock"; usesCodexManagedCredentials: boolean }
          | { type: "gcp" }
          | null;
        userId?: string | null;
        requiresOpenaiAuth?: boolean;
        credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | null } | null;
        rateLimitResetCredits?: { available?: number; redeemable?: boolean } | null;
      };
      const raw = accountRes?.account ?? null;
      const account: ThreadAccountSummary | null = raw
        ? {
            auth_mode: raw.type === "chatgpt" ? "chatgpt" : raw.type,
            ...(raw.type === "chatgpt"
              ? {
                  ...(raw.email ? { email: raw.email } : {}),
                  ...(raw.planType ? { plan: raw.planType } : {}),
                  ...(raw.workspaceName ? { workspace: raw.workspaceName } : {}),
                }
              : {}),
          }
        : accountRes?.requiresOpenaiAuth === true
          ? { auth_mode: "login_required" }
          : null;

      let rateLimits: ThreadRateLimitInfo[] = [];
      let credits: NonNullable<ThreadAccountResponse["credits"]> | null = null;
      let resetCredits: NonNullable<ThreadAccountResponse["reset_credits"]> | null = null;
      try {
        const limitsRes = (await conn.request("account/rateLimits/read", {
          threadId: providerThreadId,
        })) as Record<string, unknown>;
        rateLimits = normalizeCodexRateLimitsResponse(limitsRes);
        // Official GetAccountRateLimitsResponse: `credits` and `individualLimit`
        // live INSIDE the primary `rateLimits` snapshot (RateLimitSnapshot),
        // `rateLimitResetCredits` (`{ availableCount, credits }`) top-level.
        // The response halves are tolerated with fallbacks so older protocol
        // vintages keep answering.
        const snap = (limitsRes.rateLimits ?? null) as {
          credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | null } | null;
          individualLimit?: Record<string, unknown> | null;
          spendControlReached?: boolean | null;
        } | null;
        const creditsRaw = (snap?.credits ?? limitsRes.credits ?? accountRes?.credits ?? null) as {
          hasCredits?: boolean;
          unlimited?: boolean;
          balance?: string | null;
        } | null;
        if (creditsRaw && typeof creditsRaw === "object") {
          credits = {
            has_credits: creditsRaw.hasCredits === true,
            unlimited: creditsRaw.unlimited === true,
            balance:
              typeof creditsRaw.balance === "string" && creditsRaw.balance ? creditsRaw.balance : null,
          };
        }
        const resetRaw = (limitsRes.rateLimitResetCredits ??
          accountRes?.rateLimitResetCredits ??
          null) as Record<string, unknown> | null;
        const availableCount =
          typeof resetRaw?.availableCount === "number" && Number.isFinite(resetRaw.availableCount) && resetRaw.availableCount >= 0
            ? Math.floor(resetRaw.availableCount)
            : typeof resetRaw?.available === "number" && Number.isFinite(resetRaw.available) && resetRaw.available >= 0
              ? Math.floor(resetRaw.available)
              : null;
        if (availableCount !== null) {
          resetCredits = {
            available: availableCount,
            redeemable:
              resetRaw?.redeemable !== undefined ? resetRaw.redeemable === true : availableCount > 0,
          };
        }
        const individual = (snap?.individualLimit ?? limitsRes.individualLimit ?? null) as Record<
          string,
          unknown
        > | null;
        if (individual && typeof individual === "object") {
          // SpendControlLimitSnapshot: `{ limit, used, remainingPercent, resetsAt }`.
          // An individual (per-user) usage limit renders as its own window; a
          // legacy `usedPercent`-shaped payload keeps the generic window parser.
          const legacyRow =
            typeof individual.usedPercent === "number"
              ? normalizeCodexRateLimitWindow(individual, { limitId: "individual", slot: "primary" })
              : null;
          const remainingPercent =
            typeof individual.remainingPercent === "number" && Number.isFinite(individual.remainingPercent)
              ? individual.remainingPercent
              : null;
          const resetsAtRaw =
            typeof individual.resetsAt === "number" && Number.isFinite(individual.resetsAt) && individual.resetsAt > 0
              ? individual.resetsAt
              : null;
          if (legacyRow) {
            if (!rateLimits.some((r) => r.rate_limit_type === legacyRow.rate_limit_type)) {
              rateLimits.push({ ...legacyRow, label: "个人限额" });
            }
          } else if (remainingPercent !== null || resetsAtRaw !== null) {
            const utilization =
              remainingPercent !== null
                ? Math.max(0, Math.min(100, 100 - remainingPercent))
                : null;
            const used = typeof individual.used === "string" && individual.used ? individual.used : null;
            const limit = typeof individual.limit === "string" && individual.limit ? individual.limit : null;
            rateLimits.push({
              status:
                snap?.spendControlReached === true || (utilization ?? 0) >= 100
                  ? "rejected"
                  : utilization !== null && utilization >= 80
                    ? "allowed_warning"
                    : "allowed",
              rate_limit_type: "individual_primary",
              utilization,
              resets_at:
                resetsAtRaw !== null ? (resetsAtRaw < 1e12 ? resetsAtRaw * 1000 : resetsAtRaw) : null,
              label: used && limit ? `个人限额（${used}/${limit}）` : "个人限额",
            });
          }
        }
      } catch {
        // Rate limits are supplemental: an app-server without the route still
        // answers the account half.
      }

      let usage: Record<string, unknown> | null = null;
      try {
        const usageRes = (await conn.request("account/usage/read", {
          threadId: providerThreadId,
        })) as Record<string, unknown>;
        usage = usageRes && typeof usageRes === "object" ? usageRes : null;
      } catch {
        // Optional surface on older app-servers.
      }

      return {
        supported: true,
        account,
        rate_limits: rateLimits,
        usage,
        ...(credits ? { credits } : {}),
        ...(resetCredits ? { reset_credits: resetCredits } : {}),
      };
    } catch (err) {
      if (err instanceof Error && /account\/read|unknown method|not found/i.test(err.message)) {
        return null;
      }
      throw err;
    }
  },

  async consumeResetCredit(conn, _providerThreadId) {
    // ConsumeAccountRateLimitResetCreditParams: `idempotencyKey` is REQUIRED
    // (a retry with the same key never burns a second credit); `creditId`
    // selects a specific credit and stays unset for "any". The response
    // carries only an `outcome` enum — no `ok` boolean on the wire.
    const res = (await conn.request("account/rateLimitResetCredit/consume", {
      idempotencyKey: randomUUID(),
    })) as { outcome?: string | null; ok?: boolean; message?: string | null } | null;
    const outcome = typeof res?.outcome === "string" && res.outcome ? res.outcome : null;
    if (outcome === "reset") {
      return { ok: true, outcome, message: "已消耗重置额度并重置当前限额" };
    }
    if (outcome === "alreadyRedeemed") {
      return { ok: true, outcome, message: "该重置额度已生效" };
    }
    if (outcome === "nothingToReset") {
      return { ok: false, outcome, message: "当前没有可重置的限额窗口" };
    }
    if (outcome === "noCredit") {
      return { ok: false, outcome, message: "当前账号没有可用的重置额度" };
    }
    return {
      ok: res?.ok !== false,
      ...(outcome ? { outcome } : {}),
      ...(typeof res?.message === "string" && res.message ? { message: res.message } : {}),
    };
  },

  async startReview(conn, providerThreadId, target: ThreadReviewTarget) {
    // ReviewStartParams: {threadId, target, delivery?}. Reviews run inline on
    // the supplied thread; a separate review thread is not requested.
    const wireTarget =
      target.type === "uncommitted"
        ? { type: "uncommittedChanges" }
        : target.type === "base_branch"
          ? { type: "baseBranch", branch: target.branch }
          : target.type === "commit"
            ? { type: "commit", sha: target.sha, title: null }
            : { type: "custom", instructions: target.instructions };
    const res = (await conn.request("review/start", {
      threadId: providerThreadId,
      target: wireTarget,
    })) as { turn?: { id?: string }; reviewThreadId?: string };
    return {
      turnId: typeof res?.turn?.id === "string" ? res.turn.id : null,
      reviewThreadId: typeof res?.reviewThreadId === "string" ? res.reviewThreadId : null,
    };
  },

  // ---- C1: Codex account login / cancel / logout ----
  async getAuthInfo() {
    return {
      methods: [
        { id: "chatgpt", name: "ChatGPT OAuth", description: "通过浏览器登录 ChatGPT / Codex 账号" },
        { id: "chatgptDeviceCode", name: "设备码登录", description: "在任意设备输入一次性验证码完成登录" },
        {
          id: "apiKey",
          name: "API Key",
          description: "直接粘贴 OPENAI_API_KEY 完成登录（不经过浏览器）",
          apiKey: true,
        },
      ],
      canLogout: true,
    };
  },

  async authenticate(conn, _providerThreadId, methodId, opts) {
    let params: Record<string, unknown>;
    if (methodId === "chatgpt") {
      params = { type: "chatgpt" };
    } else if (methodId === "chatgptDeviceCode") {
      params = { type: "chatgptDeviceCode" };
    } else if (methodId === "apiKey") {
      const apiKey = typeof opts?.apiKey === "string" ? opts.apiKey.trim() : "";
      if (!apiKey) throw new Error("apiKey is required");
      params = { type: "apiKey", apiKey };
    } else {
      throw new Error(`unsupported Codex auth method: ${methodId}`);
    }
    const res = (await conn.request("account/login/start", params)) as {
      type?: string;
      loginId?: string;
      authUrl?: string;
      verificationUrl?: string;
      userCode?: string;
    };
    return {
      ok: true,
      loginId: typeof res?.loginId === "string" ? res.loginId : null,
      authUrl: sanitizeHttpUrl(res?.authUrl),
      verificationUrl: sanitizeHttpUrl(res?.verificationUrl),
      userCode: typeof res?.userCode === "string" ? res.userCode.slice(0, 64) : null,
    };
  },

  async cancelAuth(conn, _providerThreadId, loginId) {
    await conn.request("account/login/cancel", { loginId });
    return true;
  },

  async logoutAuth(conn) {
    await conn.request("account/logout", undefined);
    return true;
  },

  // ---- C2: Guardian strict review approval ----
  async approveGuardianDeniedAction(conn, providerThreadId, event) {
    await conn.request("thread/approveGuardianDeniedAction", {
      threadId: providerThreadId,
      event,
    });
    return true;
  },

  // ---- C3: Native skills protocol ----
  async reloadSkills(conn) {
    try {
      const res = (await conn.request("skills/list", { forceReload: true })) as {
        data?: Array<{ skills?: Array<{ name?: string; description?: string; enabled?: boolean }> }>;
      };
      const skills: string[] = [];
      const commands: Array<{ name: string; description?: string }> = [];
      for (const entry of Array.isArray(res?.data) ? res.data : []) {
        for (const s of Array.isArray(entry?.skills) ? entry.skills : []) {
          if (typeof s?.name !== "string" || !s.name.trim()) continue;
          if (s.enabled === false) continue;
          skills.push(s.name.trim());
          commands.push({
            name: s.name.trim(),
            ...(typeof s.description === "string" && s.description.trim()
              ? { description: s.description.trim().slice(0, 200) }
              : {}),
          });
        }
      }
      return { skills, commands, pluginsReloaded: false };
    } catch {
      return null;
    }
  },

  async listRuntimeSkills(conn, cwd, forceReload = false) {
    try {
      const res = (await conn.request("skills/list", {
        ...(cwd ? { cwds: [cwd] } : {}),
        ...(forceReload ? { forceReload: true } : {}),
      })) as {
        data?: Array<{
          cwd?: string;
          skills?: Array<{
            name?: string;
            description?: string;
            shortDescription?: string;
            path?: string;
            scope?: string;
            enabled?: boolean;
            pluginId?: string | null;
          }>;
          errors?: Array<{ message?: string; path?: string }>;
        }>;
      };
      const skills: RuntimeSkillInfo[] = [];
      const errors: string[] = [];
      for (const entry of Array.isArray(res?.data) ? res.data : []) {
        for (const s of Array.isArray(entry?.skills) ? entry.skills : []) {
          const name = cappedText(s?.name, 128);
          const path = cappedText(s?.path, 1024);
          if (!name || !path) continue;
          skills.push({
            name,
            description: cappedText(s?.shortDescription ?? s?.description, 400) ?? "",
            path,
            scope: cappedText(s?.scope, 32) ?? "user",
            enabled: s?.enabled !== false,
            plugin_id: cappedText(s?.pluginId, 128) ?? null,
          });
        }
        for (const e of Array.isArray(entry?.errors) ? entry.errors : []) {
          const msg = cappedText(e?.message, 300);
          if (msg) errors.push(msg);
        }
      }
      return { skills, errors };
    } catch (err) {
      if (err instanceof Error && /skills\/list|unknown method|not found/i.test(err.message)) {
        return null;
      }
      throw err;
    }
  },

  async setRuntimeSkillEnabled(conn, opts) {
    const res = (await conn.request("skills/config/write", {
      ...(opts.path ? { path: opts.path } : {}),
      ...(opts.name ? { name: opts.name } : {}),
      enabled: opts.enabled,
    })) as { effectiveEnabled?: boolean };
    return res?.effectiveEnabled === opts.enabled || res?.effectiveEnabled !== undefined;
  },

  // ---- C4: Paginated turns & items hydration ----
  async listProviderTurns(conn, providerThreadId, opts = {}) {
    try {
      const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 50)));
      const res = (await conn.request("thread/turns/list", {
        threadId: providerThreadId,
        ...(opts.cursor ? { cursor: opts.cursor } : {}),
        limit,
        sortDirection: opts.sortDirection ?? "desc",
      })) as {
        data?: Array<{
          id?: string;
          status?: string;
          error?: { message?: string } | null;
          items?: Array<{ type?: string; text?: string }>;
          startedAt?: number | null;
          completedAt?: number | null;
          durationMs?: number | null;
        }>;
        nextCursor?: string | null;
        backwardsCursor?: string | null;
      };
      const turns: ProviderTurnSummary[] = [];
      for (const raw of Array.isArray(res?.data) ? res.data : []) {
        const norm = normalizeRawCodexTurn(raw);
        if (!norm) continue;
        turns.push({
          id: norm.turnId,
          status: norm.status,
          error_message: norm.errorMessage,
          final_text: norm.finalText,
          item_count: Array.isArray(raw.items) ? raw.items.length : 0,
          started_at: typeof raw.startedAt === "number" ? raw.startedAt : null,
          completed_at: typeof raw.completedAt === "number" ? raw.completedAt : null,
          duration_ms: typeof raw.durationMs === "number" ? raw.durationMs : null,
        });
      }
      return {
        turns,
        nextCursor: typeof res?.nextCursor === "string" ? res.nextCursor : null,
        backwardsCursor: typeof res?.backwardsCursor === "string" ? res.backwardsCursor : null,
      };
    } catch (err) {
      if (err instanceof Error && /thread\/turns\/list|unknown method|not found/i.test(err.message)) {
        return null;
      }
      throw err;
    }
  },

  async listProviderTurnItems(conn, providerThreadId, opts = {}) {
    try {
      const limit = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 100)));
      const res = (await conn.request("thread/items/list", {
        threadId: providerThreadId,
        ...(opts.turnId ? { turnId: opts.turnId } : {}),
        ...(opts.cursor ? { cursor: opts.cursor } : {}),
        limit,
        sortDirection: opts.sortDirection ?? "asc",
      })) as {
        data?: Array<{
          turnId?: string;
          item?: Record<string, unknown>;
          outputDeferred?: boolean;
          startedAtMs?: number | null;
          completedAtMs?: number | null;
        }>;
        nextCursor?: string | null;
        backwardsCursor?: string | null;
      };
      const items: ProviderTurnItemEntry[] = [];
      for (const raw of Array.isArray(res?.data) ? res.data : []) {
        if (typeof raw?.turnId !== "string" || !isRecord(raw?.item)) continue;
        items.push({
          turn_id: raw.turnId,
          item: raw.item,
          ...(raw.outputDeferred === true ? { output_deferred: true } : {}),
          started_at_ms: typeof raw.startedAtMs === "number" ? raw.startedAtMs : null,
          completed_at_ms: typeof raw.completedAtMs === "number" ? raw.completedAtMs : null,
        });
      }
      return {
        items,
        nextCursor: typeof res?.nextCursor === "string" ? res.nextCursor : null,
        backwardsCursor: typeof res?.backwardsCursor === "string" ? res.backwardsCursor : null,
      };
    } catch (err) {
      if (err instanceof Error && /thread\/items\/list|unknown method|not found/i.test(err.message)) {
        return null;
      }
      throw err;
    }
  },

  // ---- C5: Native config, experimental features & permission profiles ----
  async readCodexConfig(conn, providerThreadId, cwd) {
    let config: Record<string, unknown> | null = null;
    const experimentalFeatures: CodexExperimentalFeature[] = [];
    const permissionProfiles: CodexPermissionProfile[] = [];
    let anySupported = false;

    try {
      const cfgRes = (await conn.request("config/read", {
        includeLayers: false,
        ...(cwd ? { cwd } : {}),
      })) as { config?: unknown };
      if (isRecord(cfgRes?.config)) {
        config = cfgRes.config;
        anySupported = true;
      }
    } catch {
      // Optional on older app-servers
    }

    try {
      const featRes = (await conn.request("experimentalFeature/list", {
        threadId: providerThreadId,
        limit: 200,
      })) as {
        data?: Array<{
          name?: string;
          stage?: string;
          displayName?: string | null;
          description?: string | null;
          enabled?: boolean;
          defaultEnabled?: boolean;
        }>;
      };
      if (Array.isArray(featRes?.data)) {
        anySupported = true;
        for (const f of featRes.data) {
          const name = cappedText(f?.name, 128);
          if (!name) continue;
          experimentalFeatures.push({
            name,
            stage: cappedText(f?.stage, 32) ?? "beta",
            display_name: cappedText(f?.displayName, 128) ?? null,
            description: cappedText(f?.description, 400) ?? null,
            enabled: f?.enabled === true,
            default_enabled: f?.defaultEnabled === true,
          });
        }
      }
    } catch {
      // Optional
    }

    try {
      const profRes = (await conn.request("permissionProfile/list", {
        ...(cwd ? { cwd } : {}),
        limit: 100,
      })) as {
        data?: Array<{ id?: string; description?: string | null; allowed?: boolean }>;
      };
      if (Array.isArray(profRes?.data)) {
        anySupported = true;
        for (const p of profRes.data) {
          const id = cappedText(p?.id, 128);
          if (!id) continue;
          permissionProfiles.push({
            id,
            description: cappedText(p?.description, 400) ?? null,
            allowed: p?.allowed !== false,
          });
        }
      }
    } catch {
      // Optional
    }

    return anySupported ? { config, experimentalFeatures, permissionProfiles } : null;
  },

  async writeCodexConfig(conn, edits: CodexConfigEdit[], reloadUserConfig = true) {
    if (edits.length === 1 && !reloadUserConfig) {
      const e = edits[0];
      await conn.request("config/value/write", {
        keyPath: e.key_path,
        value: e.value,
        mergeStrategy: e.merge_strategy ?? "replace",
      });
      return true;
    }
    await conn.request("config/batchWrite", {
      edits: edits.map((e) => ({
        keyPath: e.key_path,
        value: e.value,
        mergeStrategy: e.merge_strategy ?? "replace",
      })),
      reloadUserConfig,
    });
    return true;
  },

  async setExperimentalFeatures(conn, enablement) {
    await conn.request("experimentalFeature/enablement/set", { enablement });
    return true;
  },

  // ---- C6: Windows sandbox readiness & setup ----
  async getWindowsSandboxReadiness(conn) {
    try {
      const res = (await conn.request("windowsSandbox/readiness", undefined)) as {
        status?: WindowsSandboxReadinessState;
      };
      if (
        res?.status === "ready" ||
        res?.status === "notConfigured" ||
        res?.status === "updateRequired"
      ) {
        return res.status;
      }
      return null;
    } catch {
      return null;
    }
  },

  async startWindowsSandboxSetup(conn, mode, cwd) {
    const res = (await conn.request("windowsSandbox/setupStart", {
      mode,
      ...(cwd ? { cwd } : {}),
    })) as { started?: boolean };
    return res?.started !== false;
  },

  // ---- C7: Direct MCP tool call & hooks list ----
  async callMcpTool(conn, providerThreadId, server, tool, args) {
    const res = (await conn.request("mcpServer/tool/call", {
      threadId: providerThreadId,
      server,
      tool,
      ...(args !== undefined ? { arguments: args } : {}),
    })) as {
      content?: unknown[];
      structuredContent?: unknown;
      isError?: boolean;
    };
    return {
      isError: res?.isError === true,
      content: Array.isArray(res?.content) ? res.content.slice(0, 50) : [],
      ...(res?.structuredContent !== undefined ? { structuredContent: res.structuredContent } : {}),
    };
  },

  async listHooks(conn, providerThreadId, cwd) {
    try {
      const res = (await conn.request("hooks/list", {
        threadId: providerThreadId,
      })) as {
        data?: Array<{
          cwd?: string;
          hooks?: Array<Record<string, unknown>>;
          warnings?: string[];
          errors?: Array<{ message?: string }>;
        }>;
      };
      if (!Array.isArray(res?.data)) return null;
      const entries: RuntimeHookEntry[] = [];
      for (const e of res.data) {
        entries.push({
          cwd: cappedText(e?.cwd, 1024) ?? cwd,
          hooks: Array.isArray(e?.hooks) ? e.hooks.slice(0, 100) : [],
          ...(Array.isArray(e?.warnings) && e.warnings.length > 0
            ? { warnings: e.warnings.map((w) => String(w).slice(0, 300)).slice(0, 50) }
            : {}),
          ...(Array.isArray(e?.errors) && e.errors.length > 0
            ? {
                errors: e.errors
                  .map((err) => (typeof err?.message === "string" ? err.message.slice(0, 300) : ""))
                  .filter(Boolean)
                  .slice(0, 50),
              }
            : {}),
        });
      }
      return entries;
    } catch (err) {
      if (err instanceof Error && /hooks\/list|unknown method|not found/i.test(err.message)) {
        return null;
      }
      throw err;
    }
  },

  // ---- C8: Codex native plugins & apps ----
  async listCodexPlugins(conn, providerThreadId, cwd, forceRefetch = false) {
    const pluginMap = new Map<string, CodexPluginSummary>();
    const appMap = new Map<string, CodexAppSummary>();
    let anySupported = false;

    const ingestMarketplaces = (raw: unknown, forceInstalled: boolean) => {
      if (!Array.isArray(raw)) return;
      for (const m of raw) {
        if (!isRecord(m)) continue;
        const mName = cappedText(m.name, 128) ?? null;
        const mPath = cappedText(m.path, 1024) ?? null;
        const list = Array.isArray(m.plugins) ? m.plugins : [];
        for (const p of list) {
          if (!isRecord(p)) continue;
          const id = cappedText(p.id ?? p.name, 128);
          const name = cappedText(p.name ?? p.id, 128);
          if (!id || !name) continue;
          const prev = pluginMap.get(id);
          const iface = isRecord(p.interface) ? p.interface : null;
          pluginMap.set(id, {
            id,
            name: cappedText(iface?.displayName, 128) ?? prev?.name ?? name,
            description:
              cappedText(iface?.shortDescription ?? iface?.longDescription ?? p.description, 400) ??
              prev?.description ??
              null,
            version: cappedText(p.version, 64) ?? prev?.version ?? null,
            installed: forceInstalled || p.installed === true || prev?.installed === true,
            enabled: typeof p.enabled === "boolean" ? p.enabled : prev?.enabled,
            marketplace_name: mName ?? prev?.marketplace_name ?? null,
            marketplace_path: mPath ?? prev?.marketplace_path ?? null,
          });
        }
      }
    };

    try {
      const res = (await conn.request("plugin/installed", {
        ...(cwd ? { cwds: [cwd] } : {}),
      })) as { marketplaces?: unknown };
      if (Array.isArray(res?.marketplaces)) {
        anySupported = true;
        ingestMarketplaces(res.marketplaces, true);
      }
    } catch {
      // Optional
    }

    try {
      const res = (await conn.request("plugin/list", {
        ...(cwd ? { cwds: [cwd] } : {}),
        ...(forceRefetch ? { forceRefetch: true } : {}),
      })) as { marketplaces?: unknown };
      if (Array.isArray(res?.marketplaces)) {
        anySupported = true;
        ingestMarketplaces(res.marketplaces, false);
      }
    } catch {
      // Optional
    }

    try {
      const res = (await conn.request("app/installed", {
        threadId: providerThreadId,
        ...(forceRefetch ? { forceRefresh: true } : {}),
      })) as { apps?: Array<{ id?: string; name?: string; description?: string | null }> };
      if (Array.isArray(res?.apps)) {
        anySupported = true;
        for (const a of res.apps) {
          const id = cappedText(a?.id, 128);
          const name = cappedText(a?.name ?? a?.id, 128);
          if (!id || !name) continue;
          appMap.set(id, {
            id,
            name,
            description: cappedText(a?.description, 400) ?? null,
            is_accessible: true,
            is_enabled: true,
            installed: true,
          });
        }
      }
    } catch {
      // Optional
    }

    try {
      const res = (await conn.request("app/list", {
        threadId: providerThreadId,
        limit: 100,
        ...(forceRefetch ? { forceRefetch: true } : {}),
      })) as {
        data?: Array<{
          id?: string;
          name?: string;
          description?: string | null;
          isAccessible?: boolean;
          isEnabled?: boolean;
        }>;
      };
      if (Array.isArray(res?.data)) {
        anySupported = true;
        for (const a of res.data) {
          const id = cappedText(a?.id, 128);
          const name = cappedText(a?.name ?? a?.id, 128);
          if (!id || !name) continue;
          const prev = appMap.get(id);
          appMap.set(id, {
            id,
            name,
            description: cappedText(a?.description, 400) ?? prev?.description ?? null,
            is_accessible: a?.isAccessible === true,
            is_enabled: a?.isEnabled !== false,
            installed: prev?.installed === true,
          });
        }
      }
    } catch {
      // Optional
    }

    return anySupported ? { plugins: [...pluginMap.values()], apps: [...appMap.values()] } : null;
  },

  async installCodexPlugin(conn, opts) {
    await conn.request("plugin/install", {
      pluginName: opts.pluginName,
      ...(opts.marketplacePath ? { marketplacePath: opts.marketplacePath } : {}),
      ...(opts.remoteMarketplaceName ? { remoteMarketplaceName: opts.remoteMarketplaceName } : {}),
    });
    return true;
  },

  async uninstallCodexPlugin(conn, pluginId) {
    await conn.request("plugin/uninstall", { pluginId });
    return true;
  },

  // ---- Model providers (modelProvider/list | default/set | config/write) ----
  async listModelProviders(conn) {
    const res = (await conn.request("modelProvider/list", {})) as {
      defaultProviderId?: unknown;
      canChangeDefault?: unknown;
      data?: unknown;
    };
    const providers = (Array.isArray(res?.data) ? res.data : [])
      .map((p) => normalizeCodexModelProvider(p))
      .filter((p): p is CodexModelProviderSummary => p !== null);
    // Capabilities ride a sibling RPC that older app-servers may not expose:
    // failing or malformed capability reads degrade to null, never fail the list.
    let capabilities: CodexModelProviderCapabilities | null = null;
    try {
      const caps = (await conn.request("modelProvider/capabilities/read", {})) as {
        imageGeneration?: unknown;
        webSearch?: unknown;
      };
      if (typeof caps?.imageGeneration === "boolean" && typeof caps?.webSearch === "boolean") {
        capabilities = { image_generation: caps.imageGeneration, web_search: caps.webSearch };
      }
    } catch {
      // Optional on builds without dynamic-provider capabilities.
    }
    return {
      defaultProviderId: cappedText(res?.defaultProviderId, 128) ?? "",
      canChangeDefault: res?.canChangeDefault === true,
      providers,
      capabilities,
    };
  },

  async setDefaultModelProvider(conn, providerId) {
    await conn.request("modelProvider/default/set", { providerId });
  },

  async writeModelProviderConfig(conn, patch: CodexModelProviderPatch) {
    // The official ProviderSettingsPatch schema is additionalProperties: false,
    // so only explicitly-present keys travel — omitted fields preserve the
    // stored value, and an explicit null clears a nullable field.
    let settings: Record<string, unknown>;
    if (patch.type === "customGateway") {
      settings = { type: "customGateway" };
      if ("provider_id" in patch) settings.providerId = patch.provider_id ?? null;
      if ("name" in patch && patch.name !== undefined) settings.name = patch.name;
      if ("base_url" in patch) settings.baseUrl = patch.base_url ?? null;
      if ("env_key" in patch) settings.envKey = patch.env_key ?? null;
    } else if (patch.type === "bedrock") {
      settings = { type: "bedrock", providerId: patch.provider_id };
      if ("profile" in patch) settings.profile = patch.profile ?? null;
      if ("region" in patch) settings.region = patch.region ?? null;
    } else {
      settings = { type: "gcp", providerId: "gcp" };
      if ("credential_file" in patch) settings.credentialFile = patch.credential_file ?? null;
      if ("location" in patch) settings.location = patch.location ?? null;
      if ("project_id" in patch) settings.projectId = patch.project_id ?? null;
    }
    const res = (await conn.request("modelProvider/config/write", { settings })) as {
      provider?: unknown;
    };
    const provider = normalizeCodexModelProvider(res?.provider);
    if (!provider) throw new Error("modelProvider/config/write returned no provider");
    return provider;
  },

  respond(conn: AdapterConnection, rpcId, result) {
    conn.respond(rpcId, result);
  },

  classifyServerRequest(method, params, ctx): ServerRequestClassification {
    if (method === "mcpServer/elicitation/request") {
      const p = (params ?? {}) as Record<string, unknown>;
      if (typeof p.threadId === "string" && p.threadId && p.threadId !== ctx.threadId) {
        return { kind: "refuse", reason: "thread mismatch" };
      }
      // Elicitations are server-initiated and may arrive without a turn, so
      // unlike approvals there is no active-turn requirement here.
      const serverName =
        typeof p.serverName === "string" && p.serverName ? p.serverName.slice(0, 128) : "";
      const message = typeof p.message === "string" ? p.message.slice(0, 2000) : "";
      const rawMode = typeof p.mode === "string" ? p.mode : "form";
      const mode = rawMode === "url" ? "url" : "form";
      const url =
        mode === "url" && typeof p.url === "string" && /^https?:\/\//i.test(p.url)
          ? p.url.slice(0, 2048)
          : null;
      const requestedSchema =
        p.requestedSchema && typeof p.requestedSchema === "object" && !Array.isArray(p.requestedSchema)
          ? (p.requestedSchema as Record<string, unknown>)
          : null;
      const elicitation: ThreadElicitation = {
        request_id: "",
        runtime: "codex",
        server_name: serverName || "mcp",
        message: message || "MCP 服务器请求补充信息",
        mode,
        ...(url ? { url } : {}),
        ...(mode === "form" && requestedSchema ? { requested_schema: requestedSchema } : {}),
        turn_id: typeof p.turnId === "string" ? p.turnId : null,
        created_at: new Date().toISOString(),
      };
      return { kind: "elicitation", elicitation };
    }
    if (method === "item/tool/call") {
      const p = (params ?? {}) as Record<string, unknown>;
      if (typeof p.threadId === "string" && p.threadId && p.threadId !== ctx.threadId) {
        return { kind: "refuse", reason: "thread mismatch" };
      }
      // A dynamic tool call only makes sense inside the turn that requested it.
      if (!ctx.activeTurnId || (typeof p.turnId === "string" && p.turnId !== ctx.activeTurnId)) {
        return { kind: "refuse", reason: "no matching active turn" };
      }
      const tool = typeof p.tool === "string" ? p.tool.trim() : "";
      const callId = typeof p.callId === "string" ? p.callId.trim() : "";
      if (!tool || tool.length > 256 || !callId || callId.length > 256) {
        return { kind: "refuse", reason: "invalid dynamic tool call" };
      }
      // `arguments` arrives as a plain object in JSON-RPC, but stringified JSON
      // is tolerated: parse it when it yields a plain object, else degrade to {}.
      let args: Record<string, unknown>;
      if (isRecord(p.arguments)) {
        args = p.arguments;
      } else if (typeof p.arguments === "string") {
        let parsed: unknown;
        try {
          parsed = JSON.parse(p.arguments);
        } catch {
          parsed = null;
        }
        args = isRecord(parsed) ? parsed : {};
      } else {
        args = {};
      }
      return {
        kind: "tool_call",
        toolCall: {
          callId,
          tool,
          namespace:
            typeof p.namespace === "string" && p.namespace ? p.namespace.slice(0, 128) : null,
          arguments: args,
          turnId: typeof p.turnId === "string" ? p.turnId : null,
          supportedResultFormat:
            p.supportedResultFormat === "structuredContent" ? "structuredContent" : null,
        },
      };
    }

    const kind: ApprovalKind | null =
      method === "item/commandExecution/requestApproval" ||
      method === "item/permissions/requestApproval"
        ? "commandExecution"
        : method === "item/fileChange/requestApproval"
          ? "fileChange"
          : method === "item/tool/requestUserInput" ||
              method === "item/userInput/request" ||
              method === "requestUserInput"
            ? "userInput"
            : null;
    if (!kind) {
      logger.warn({ method }, "unhandled app-server request declined");
      return { kind: "refuse", reason: `conflux does not handle ${method}` };
    }
    const p = (params ?? {}) as Record<string, unknown>;
    if (typeof p.threadId === "string" && p.threadId !== ctx.threadId) {
      return { kind: "refuse", reason: "thread mismatch" };
    }
    if (!ctx.activeTurnId || (typeof p.turnId === "string" && p.turnId !== ctx.activeTurnId)) {
      return { kind: "refuse", reason: "no matching active turn" };
    }
    return {
      kind: "approval",
      approvalKind: kind,
      sanitized: sanitizeApprovalPayload(kind, p),
      turnId: typeof p.turnId === "string" ? p.turnId : null,
    };
  },

  normalizeNotification(method, params): NormalizedNotification | null {
    const normalized = normalizeCodexNotification(method, params);
    if (!normalized) return null;
    const ids = (params ?? {}) as { threadId?: string; turnId?: string; item?: unknown; turn?: unknown };
    let agentText: string | null = null;
    if (
      method === "item/completed" &&
      typeof ids.item === "object" &&
      ids.item !== null &&
      (ids.item as { type?: string }).type === "agentMessage" &&
      typeof (ids.item as { text?: unknown }).text === "string"
    ) {
      agentText = (ids.item as { text: string }).text;
    }
    // A token-usage notification is a complete snapshot on its own, so no
    // previous state is needed to shape it; cost and rate limits (which Codex
    // never reports) are merged back in by the executor.
    let usage: ThreadContextUsage | undefined;
    if (normalized.payload.phase === "token_usage") {
      const num = (v: unknown): number | undefined =>
        typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
      const totalTokens = num(normalized.payload.totalTokens);
      const contextWindow = num(normalized.payload.contextWindow) ?? null;
      usage = {
        total_tokens: totalTokens ?? 0,
        ...(num(normalized.payload.cumulativeTokens) !== undefined
          ? { cumulative_tokens: num(normalized.payload.cumulativeTokens) }
          : {}),
        context_window: contextWindow,
        percent_used:
          totalTokens !== undefined && contextWindow
            ? Math.min(999, Math.round((totalTokens / contextWindow) * 1000) / 10)
            : null,
        ...(num(normalized.payload.inputTokens) !== undefined
          ? { input_tokens: num(normalized.payload.inputTokens) }
          : {}),
        ...(num(normalized.payload.outputTokens) !== undefined
          ? { output_tokens: num(normalized.payload.outputTokens) }
          : {}),
        ...(num(normalized.payload.cachedInputTokens) !== undefined
          ? { cache_read_tokens: num(normalized.payload.cachedInputTokens) }
          : {}),
        categories: [],
        rate_limits: [],
        model: null,
        updated_at: nowIso(),
      };
    }
    let turnCompleted: NormalizedNotification["turnCompleted"] = null;
    if (method === "turn/completed") {
      const turn = (params as { turn?: { id?: string; status?: string; error?: { message?: string } | null } })
        .turn;
      turnCompleted = {
        turnId: turn?.id ?? null,
        status: turn?.status ?? "",
        errorMessage: turn?.error?.message ?? null,
      };
    }
    const nestedTurnId =
      typeof ids.turn === "object" && ids.turn !== null && typeof (ids.turn as { id?: unknown }).id === "string"
        ? (ids.turn as { id: string }).id
        : null;
    return {
      type: normalized.type,
      payload: normalized.payload,
      turnId: typeof ids.turnId === "string" ? ids.turnId : nestedTurnId,
      agentText,
      turnCompleted,
      ...(normalized.ephemeral ? { ephemeral: true } : {}),
      ...(usage ? { usage } : {}),
    };
  },
};
