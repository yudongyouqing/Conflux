import { closeSync, constants as fsConstants, createReadStream, existsSync, fstatSync, openSync } from "node:fs";
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  PROMPT_ATTACHMENT_MAX_BYTES,
  type ApprovalMode,
  type CodexConfigEdit,
  type CodexModelProviderPatch,
  type CodexThreadGoalStatus,
  type GitReviewScope,
  type GitStatusResponse,
  type ManagedDeliveryMode,
  type PromptAttachment,
  type PromptAttachmentMimeType,
  type RuntimeAgentDefinition,
  type RuntimeId,
  type RuntimeMcpServerConfig,
  type TerminalResumeSessionResponse,
  type ThreadPromoteWorktreeRequest,
  type ThreadSetupUpdateRequest,
  type ThreadSdkConfig,
  type ThreadSettingsSource,
  type TakeoverMode,
  type ThreadReviewTarget,
  type TurnSkillReference,
  type WorkspaceCreateMode,
} from "@conflux/shared";
import { getDiscoveryCoordinator } from "../../core/discovery/registry.js";
import { logger } from "../../log.js";
import { MicaCliError } from "../../core/mica/client.js";
import { getMicaBridge } from "../../core/mica/watcher.js";
import { readTranscript, readTranscriptBefore } from "../../core/discovery/transcript-reader.js";
import {
  exportThreadAsMarkdown,
  searchTranscripts,
  syncThreadTranscriptIndex,
} from "../../core/discovery/transcript-index.js";
import { listThreadSlashCommands } from "../../core/slash-commands.js";
import type { SkillManagerOptions } from "../../core/skills.js";
import { getFederationAggregator } from "../../core/federation/registry.js";
import { parseRemoteThreadId } from "../../core/federation/types.js";
import { getSetting, setSetting } from "../../core/runtime-env.js";
import { getProject, searchProjectFiles } from "../../core/projects.js";
import {
  commitGitChanges,
  countWorktreeDirtyFiles,
  createWorktreePr,
  getCurrentBranch,
  getGitDiff,
  getGitStatus,
  getPrDetail,
  listGitPrs,
  mergeGitPr,
  mergeWorktreeBack,
  normalizePathKey,
  pushGitBranch,
  revertGitFile,
  revertGitHunk,
  stageGitFiles,
  stageGitHunk,
  WorktreeDirtyError,
} from "../../core/git-worktree.js";
import {
  buildResumeSessionCommand,
  detectLocalPreviewUrls,
  execWorkspaceCommand,
  listWorkspaceDirectory,
  openDefaultSystemTerminal,
  openSystemTerminalWithCommand,
  readWorkspaceFile,
} from "../../core/workspace-tools.js";
import { isAntigravityIdeSession } from "../../core/discovery/coordinator.js";
import {
  askThreadSideQuestion,
  collectThreadAgentEditedFiles,
} from "../../core/side-question.js";
import {
  adoptThreadIntoProject,
  dismissThread,
  getThread,
  listPendingThreadApprovals,
  listThreadEvents,
  listThreads,
  updateThread,
} from "../../core/threads/store.js";
import { publishLiveEvent } from "../../core/event-bus.js";
import {
  ATTACHMENT_UPLOAD_BODY_LIMIT,
  persistAttachment,
  persistPromptAttachments,
  resolveAttachmentFile,
} from "../../core/threads/attachments.js";
import { resourceId, WEB_CONSOLE_ID, type ServerContext } from "../context.js";
import { rejectNonLoopback } from "../loopback-guard.js";

const pendingTranscriptIndexSyncs = new Set<string>();

const ATTACHMENT_CONTENT_TYPES: Record<PromptAttachmentMimeType, string> = {
  "image/png": "image/png",
  "image/jpeg": "image/jpeg",
  "image/webp": "image/webp",
  "image/gif": "image/gif",
};

export function registerThreadRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  opts: SkillManagerOptions = {},
): void {
  const { db, requireSession, sendHttpError } = ctx;

  const requireManager = () => {
    const manager = ctx.threadManager;
    if (!manager) {
      throw Object.assign(new Error("thread executor unavailable"), { statusCode: 503 });
    }
    return manager;
  };

  const GIT_STATUS_CACHE_TTL_MS = 3_000;
  const GIT_STATUS_CACHE_MAX_ENTRIES = 64;
  interface GitStatusCacheEntry {
    at: number;
    payload: GitStatusResponse;
  }
  const gitStatusCache = new Map<string, GitStatusCacheEntry>();

  function invalidateGitStatusCache(workdir?: string): void {
    if (workdir === undefined) {
      gitStatusCache.clear();
      return;
    }
    const prefix = `${normalizePathKey(workdir)}\0`;
    for (const key of gitStatusCache.keys()) {
      if (key.startsWith(prefix)) gitStatusCache.delete(key);
    }
  }

  const gitStatusCacheKey = (workdir: string, baseBranch: string | null): string =>
    `${normalizePathKey(workdir)}\0${baseBranch ?? ""}`;

  app.addHook("preHandler", async (req, reply) => {
    const qIdx = req.url.indexOf("?");
    const pathname = qIdx >= 0 ? req.url.slice(0, qIdx) : req.url;
    const match = /^\/threads\/([^/]+)(\/.*)?$/.exec(pathname);
    if (!match) return;
    let decodedId: string;
    try {
      decodedId = decodeURIComponent(match[1]);
    } catch {
      return;
    }
    if (!parseRemoteThreadId(decodedId)) return;
    const subPath = (match[2] ?? "").replace(/\/+$/, "");
    if (
      subPath === "/transcript" ||
      subPath === "/takeover" ||
      subPath === "/mica" ||
      subPath.startsWith("/mica/") ||
      subPath === "/terminal/resume-session"
    ) {
      return;
    }
    const aggregator = getFederationAggregator(db);
    if (!aggregator) {
      return sendHttpError(reply, 404, "remote thread not found");
    }
    const qs = qIdx >= 0 ? req.url.slice(qIdx) : "";
    const contentType =
      typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : undefined;
    const proxied = await aggregator.proxyRemoteThreadRequest(decodedId, {
      method: req.method,
      subPath,
      queryString: qs,
      body: req.body,
      contentType,
    });
    if (!proxied.isJson) {
      reply.type(proxied.contentType);
    }
    return reply.code(proxied.status).send(proxied.body);
  });

  app.get<{
    Querystring: { project_id?: string; kind?: "managed" | "external"; include_archived?: string };
  }>("/threads", async (req, reply) => {
    const manager = ctx.threadManager;
    const opts = {
      ...(req.query.project_id ? { project_id: resourceId(req.query.project_id) } : {}),
      ...(req.query.kind ? { kind: req.query.kind } : {}),
      ...(req.query.include_archived === "1" || req.query.include_archived === "true"
        ? { includeArchived: true }
        : {}),
    };
    const threads = manager ? manager.listDecoratedThreads(opts) : listThreads(db, opts);
    const aggregator = getFederationAggregator(db);
    const remoteThreads = aggregator ? aggregator.getRemoteThreads() : [];
    return reply.send({ threads: [...threads, ...remoteThreads] });
  });

  app.post<{
    Body: {
      project_id?: number | null;
      workdir?: string;
      name?: string;
      runtime: RuntimeId;
      model?: string | null;
      instructions?: string | null;
      extra_env?: string | null;
      approval_mode?: ApprovalMode;
      use_worktree?: boolean;
      workspace_mode?: WorkspaceCreateMode;
      branch_name?: string | null;
      pr_number?: number | string | null;
      initial_prompt?: string | null;
      agent?: string | null;
      agents?: Record<string, RuntimeAgentDefinition> | null;
      max_budget_usd?: number | null;
      max_turns?: number | null;
      fallback_model?: string | null;
      thinking_display?: string | null;
      additional_dirs?: string[] | null;
      sandbox_enabled?: boolean;
      output_schema?: Record<string, unknown> | null;
      sdk_config?: ThreadSdkConfig | null;
      remote_node_id?: string | null;
    };
  }>("/threads", async (req, reply) => {
    const remoteNodeId =
      typeof req.body?.remote_node_id === "string" ? req.body.remote_node_id.trim() : "";
    if (remoteNodeId) {
      const aggregator = getFederationAggregator(db);
      if (!aggregator) {
        return sendHttpError(reply, 503, "联邦服务未启用，无法新建远程会话");
      }
      const created = await aggregator.createRemoteThread(
        remoteNodeId,
        req.body as unknown as Record<string, unknown>,
      );
      if (!created.ok) {
        return sendHttpError(reply, created.status, created.message);
      }
      return reply.code(201).send({ thread: created.thread });
    }
    const thread = await requireManager().createAndStartThread(req.body);
    return reply.code(201).send({ thread });
  });

  app.get<{ Params: { id: string } }>("/threads/:id", async (req, reply) => {
    const aggregator = getFederationAggregator(db);
    const remote = aggregator?.resolveRemoteThread(req.params.id);
    if (remote) {
      return reply.send({
        thread: remote.thread,
        runs: [],
        pending_approvals: [],
        checkpoints: [],
        queued_run_ids: [],
      });
    }
    const detail = requireManager().getThreadDetail(req.params.id);
    if (!detail) return sendHttpError(reply, 404, "thread not found");
    return reply.send(detail);
  });

  app.delete<{ Params: { id: string }; Querystring: { remove_worktree?: string; close_mica?: string } }>(
    "/threads/:id",
    async (req, reply) => {
      const closeMica = req.query.close_mica === "1" || req.query.close_mica === "true";
      const paneId = closeMica ? (getThread(db, req.params.id)?.mica_pane_id ?? null) : null;
      const ok = await requireManager().deleteThread(req.params.id, {
        removeWorktree: req.query.remove_worktree === "1" || req.query.remove_worktree === "true",
      });
      if (!ok) return sendHttpError(reply, 404, "thread not found");
      let paneClosed = false;
      if (paneId != null) {
        const mica = getMicaBridge(db)?.client();
        if (mica) {
          try {
            await mica.closePane(paneId);
            paneClosed = true;
          } catch (err) {
            if (!(err instanceof MicaCliError && err.code === "bad_target")) {
              logger.warn({ err, paneId }, "mica close on thread delete failed");
            }
          }
        }
      }
      return reply.send({ ok: true, ...(paneClosed ? { pane_closed: true } : {}) });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { after?: string; limit?: string } }>(
    "/threads/:id/events",
    async (req, reply) => {
      if (!getThread(db, req.params.id)) return sendHttpError(reply, 404, "thread not found");
      const after = req.query.after ? Number(req.query.after) : 0;
      const limit = req.query.limit ? Number(req.query.limit) : 400;
      const events = listThreadEvents(db, req.params.id, Number.isFinite(after) ? after : 0, limit);
      return reply.send({ events });
    },
  );

  app.post<{ Params: { id: string } }>("/threads/:id/dismiss", async (req, reply) => {
    const ok = dismissThread(db, req.params.id);
    if (!ok) return sendHttpError(reply, 404, "thread not found or already dismissed");
    return reply.send({ ok: true, id: req.params.id });
  });

  app.post<{
    Params: { id: string };
    Body: {
      prompt?: string;
      delivery_mode?: ManagedDeliveryMode;
      room_id?: number | null;
      attachments?: PromptAttachment[];
      skills?: TurnSkillReference[];
    };
  }>("/threads/:id/prompt", async (req, reply) => {
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    const promptText = typeof req.body?.prompt === "string" ? req.body.prompt.trim() : "";
    const hasAttachments = Array.isArray(req.body?.attachments)
      ? req.body.attachments.length > 0
      : Boolean(req.body?.attachments);
    if (!promptText && !hasAttachments) {
      return sendHttpError(reply, 400, "prompt is required");
    }
    if (hasAttachments && thread.kind !== "managed") {
      return sendHttpError(reply, 400, "外部终端会话不支持图片附件");
    }
    let attachments: PromptAttachment[];
    try {
      attachments = persistPromptAttachments(ctx.dataDir, thread.id, req.body?.attachments);
    } catch (err) {
      return ctx.sendError(reply, err);
    }
    if (!promptText && attachments.length === 0) {
      return sendHttpError(reply, 400, "prompt is required");
    }
    const res = await requireManager().enqueuePrompt(req.params.id, {
      prompt: promptText,
      deliveryMode: req.body?.delivery_mode,
      roomId: req.body?.room_id ?? null,
      attachments,
      ...(Array.isArray(req.body?.skills) ? { skills: req.body.skills } : {}),
    });
    return reply.send(res);
  });

  app.post<{
    Params: { id: string };
    Body: { attachment?: PromptAttachment; attachments?: PromptAttachment[] };
  }>(
    "/threads/:id/attachments",
    { bodyLimit: ATTACHMENT_UPLOAD_BODY_LIMIT },
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      if (thread.kind !== "managed") {
        return sendHttpError(reply, 400, "外部终端会话不支持附件");
      }
      const incoming = Array.isArray(req.body?.attachments)
        ? req.body!.attachments
        : req.body?.attachment
          ? [req.body.attachment]
          : [];
      if (incoming.length !== 1) {
        return sendHttpError(reply, 400, "每次请求请上传一张图片");
      }
      try {
        const stored = persistAttachment(ctx.dataDir, thread.id, incoming[0]);
        try {
          requireManager().pruneOrphanAttachments(thread.id);
        } catch { /* ignore */ }
        return reply.code(201).send({ attachments: [stored] });
      } catch (err) {
        return ctx.sendError(reply, err);
      }
    },
  );

  app.get<{ Params: { id: string; file: string } }>(
    "/threads/:id/attachments/:file",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const file = resolveAttachmentFile(ctx.dataDir, thread.id, req.params.file);
      if (!file) return sendHttpError(reply, 404, "attachment not found");
      let fd: number;
      try {
        fd = openSync(file.path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size <= 0 || stat.size > PROMPT_ATTACHMENT_MAX_BYTES) {
          closeSync(fd);
          return sendHttpError(reply, 404, "attachment not found");
        }
      } catch {
        return sendHttpError(reply, 404, "attachment not found");
      }
      const stream = createReadStream(file.path, { fd });
      stream.on("error", () => reply.raw.destroy());
      return reply
        .type(ATTACHMENT_CONTENT_TYPES[file.mime_type])
        .header("X-Content-Type-Options", "nosniff")
        .header("Content-Security-Policy", "sandbox; default-src 'none'")
        .header("Cross-Origin-Resource-Policy", "same-origin")
        .header("Content-Disposition", "inline")
        .header("Cache-Control", "private, max-age=3600")
        .send(stream);
    },
  );

  app.delete<{ Params: { id: string; file: string } }>(
    "/threads/:id/attachments/:file",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const removed = requireManager().deleteUnsentAttachment(thread.id, req.params.file);
      return reply.send({ ok: true, removed });
    },
  );

  app.get<{ Params: { id: string } }>("/threads/:id/context-usage", async (req, reply) =>
    reply.send(await requireManager().getContextUsage(req.params.id)),
  );

  app.get<{ Params: { id: string } }>("/threads/:id/account", async (req, reply) =>
    reply.send(await requireManager().getThreadAccount(req.params.id)),
  );

  app.post<{ Params: { id: string } }>("/threads/:id/account/reset-credit", async (req, reply) =>
    reply.send(await requireManager().consumeThreadResetCredit(req.params.id)),
  );

  app.post<{
    Params: { id: string };
    Body: {
      target?:
        | { type: "uncommitted" }
        | { type: "base_branch"; branch: string }
        | { type: "commit"; sha: string }
        | { type: "custom"; instructions: string };
      instructions?: string;
    };
  }>("/threads/:id/review", async (req, reply) => {
    const raw = req.body?.target;
    let target: ThreadReviewTarget | null = null;
    if (raw && typeof raw === "object") {
      const rec = raw as Record<string, unknown>;
      if (rec.type === "uncommitted") target = { type: "uncommitted" };
      else if (rec.type === "base_branch" && typeof rec.branch === "string" && rec.branch.trim())
        target = { type: "base_branch", branch: rec.branch.trim() };
      else if (rec.type === "commit" && typeof rec.sha === "string" && rec.sha.trim())
        target = { type: "commit", sha: rec.sha.trim() };
      else if (rec.type === "custom" && typeof rec.instructions === "string" && rec.instructions.trim())
        target = { type: "custom", instructions: rec.instructions.trim() };
    }
    if (!target && typeof req.body?.instructions === "string" && req.body.instructions.trim()) {
      target = { type: "custom", instructions: req.body.instructions.trim() };
    }
    if (!target) return sendHttpError(reply, 400, "target 必须为 uncommitted | base_branch | commit | custom");
    return reply.send(await requireManager().startThreadReview(req.params.id, target));
  });

  app.post<{
    Params: { id: string };
    Body: {
      max_thinking_tokens?: number | null;
      thinking_display?: "summarized" | "omitted" | "highlights" | null;
    };
  }>("/threads/:id/thinking", async (req, reply) => {
    const body = req.body ?? {};
    if (
      body.max_thinking_tokens !== undefined &&
      body.max_thinking_tokens !== null &&
      (typeof body.max_thinking_tokens !== "number" || !Number.isInteger(body.max_thinking_tokens))
    ) {
      return sendHttpError(reply, 400, "max_thinking_tokens 必须为整数或 null");
    }
    if (
      body.thinking_display !== undefined &&
      body.thinking_display !== null &&
      !["summarized", "omitted", "highlights"].includes(body.thinking_display)
    ) {
      return sendHttpError(reply, 400, "thinking_display 必须为 summarized | omitted | highlights 或 null");
    }
    if (body.max_thinking_tokens === undefined && body.thinking_display === undefined) {
      return sendHttpError(reply, 400, "至少提供 max_thinking_tokens 或 thinking_display 之一");
    }
    return reply.send(
      await requireManager().setThreadThinking(req.params.id, {
        ...(body.max_thinking_tokens !== undefined
          ? { max_thinking_tokens: body.max_thinking_tokens }
          : {}),
        ...(body.thinking_display !== undefined
          ? { thinking_display: body.thinking_display }
          : {}),
      }),
    );
  });

  app.post<{
    Params: { id: string };
    Body: { settings?: Record<string, unknown> };
  }>("/threads/:id/flag-settings", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可修改会话配置");
    }
    if (!req.body?.settings || typeof req.body.settings !== "object" || Array.isArray(req.body.settings)) {
      return sendHttpError(reply, 400, "settings 必须为对象");
    }
    return reply.send(
      await requireManager().applyThreadFlagSettings(req.params.id, req.body.settings),
    );
  });

  app.get<{ Params: { id: string } }>("/threads/:id/output-styles", async (req, reply) =>
    reply.send(await requireManager().getThreadOutputStyles(req.params.id)),
  );

  app.post<{ Params: { id: string } }>("/threads/:id/output-styles/reload", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可重载输出风格");
    }
    return reply.send(await requireManager().reloadThreadOutputStyles(req.params.id));
  });

  app.post<{
    Params: { id: string };
    Body: { source?: ThreadSettingsSource; settings?: Record<string, unknown> };
  }>("/threads/:id/settings", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可持久化修改会话设置");
    }
    const source = req.body?.source;
    if (source !== "localSettings" && source !== "userSettings") {
      return sendHttpError(reply, 400, "source 必须为 localSettings 或 userSettings");
    }
    if (!req.body?.settings || typeof req.body.settings !== "object" || Array.isArray(req.body.settings)) {
      return sendHttpError(reply, 400, "settings 必须为对象");
    }
    return reply.send(
      await requireManager().updateThreadRuntimeSettings(req.params.id, source, req.body.settings),
    );
  });

  app.get<{ Params: { id: string }; Querystring: { messages?: string; limit?: string } }>(
    "/threads/:id/provider-session",
    async (req, reply) =>
      reply.send(
        await requireManager().getProviderSessionInfo(req.params.id, {
          includeMessages: req.query.messages === "1" || req.query.messages === "true",
          ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
        }),
      ),
  );

  app.get<{ Params: { id: string } }>("/threads/:id/auth", async (req, reply) =>
    reply.send(await requireManager().getThreadAuthInfo(req.params.id)),
  );

  app.post<{ Params: { id: string }; Body: { method_id?: string; api_key?: string } }>(
    "/threads/:id/auth/login",
    async (req, reply) => {
      if (requireSession(req) !== WEB_CONSOLE_ID) {
        return sendHttpError(reply, 403, "仅桌面/Web 控制台可触发运行时登录");
      }
      const methodId = typeof req.body?.method_id === "string" ? req.body.method_id.trim() : "";
      if (!methodId) return sendHttpError(reply, 400, "method_id is required");
      return reply.send(
        await requireManager().authenticateThread(req.params.id, methodId, {
          ...(typeof req.body?.api_key === "string" ? { apiKey: req.body.api_key } : {}),
        }),
      );
    },
  );

  app.post<{ Params: { id: string }; Body: { login_id?: string } }>(
    "/threads/:id/auth/cancel",
    async (req, reply) => {
      if (requireSession(req) !== WEB_CONSOLE_ID) {
        return sendHttpError(reply, 403, "仅桌面/Web 控制台可取消登录");
      }
      const loginId = typeof req.body?.login_id === "string" ? req.body.login_id.trim() : "";
      if (!loginId) return sendHttpError(reply, 400, "login_id is required");
      return reply.send(await requireManager().cancelThreadAuth(req.params.id, loginId));
    },
  );

  app.post<{ Params: { id: string } }>("/threads/:id/auth/logout", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可触发运行时登出");
    }
    return reply.send(await requireManager().logoutThreadAuth(req.params.id));
  });

  app.post<{
    Params: { id: string };
    Body: { review_id?: string; event?: Record<string, unknown> };
  }>("/threads/:id/guardian/approve", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可放行 Guardian 审查操作");
    }
    return reply.send(
      await requireManager().approveGuardianDeniedAction(req.params.id, {
        ...(typeof req.body?.review_id === "string" ? { reviewId: req.body.review_id } : {}),
        ...(req.body?.event && typeof req.body.event === "object" ? { event: req.body.event } : {}),
      }),
    );
  });

  app.get<{ Params: { id: string }; Querystring: { force_reload?: string } }>(
    "/threads/:id/runtime-skills",
    async (req, reply) =>
      reply.send(
        await requireManager().listThreadRuntimeSkills(
          req.params.id,
          req.query.force_reload === "1" || req.query.force_reload === "true",
        ),
      ),
  );

  app.post<{
    Params: { id: string };
    Body: { path?: string; name?: string; enabled?: unknown };
  }>("/threads/:id/runtime-skills/toggle", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可开关运行时技能");
    }
    if (typeof req.body?.enabled !== "boolean") {
      return sendHttpError(reply, 400, "enabled 必须为布尔值");
    }
    return reply.send(
      await requireManager().setThreadRuntimeSkillEnabled(req.params.id, {
        ...(typeof req.body?.path === "string" ? { path: req.body.path } : {}),
        ...(typeof req.body?.name === "string" ? { name: req.body.name } : {}),
        enabled: req.body.enabled,
      }),
    );
  });

  app.get<{
    Params: { id: string };
    Querystring: { cursor?: string; limit?: string; sort?: string };
  }>("/threads/:id/provider-turns", async (req, reply) =>
    reply.send(
      await requireManager().listThreadProviderTurns(req.params.id, {
        ...(req.query.cursor ? { cursor: req.query.cursor } : {}),
        ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
        ...(req.query.sort === "asc" || req.query.sort === "desc" ? { sortDirection: req.query.sort } : {}),
      }),
    ),
  );

  app.get<{
    Params: { id: string };
    Querystring: { turn_id?: string; cursor?: string; limit?: string; sort?: string };
  }>("/threads/:id/provider-items", async (req, reply) =>
    reply.send(
      await requireManager().listThreadProviderItems(req.params.id, {
        ...(req.query.turn_id ? { turnId: req.query.turn_id } : {}),
        ...(req.query.cursor ? { cursor: req.query.cursor } : {}),
        ...(req.query.limit ? { limit: Number(req.query.limit) } : {}),
        ...(req.query.sort === "asc" || req.query.sort === "desc" ? { sortDirection: req.query.sort } : {}),
      }),
    ),
  );

  app.get<{ Params: { id: string } }>("/threads/:id/codex/config", async (req, reply) =>
    reply.send(await requireManager().readThreadCodexConfig(req.params.id)),
  );

  app.post<{
    Params: { id: string };
    Body: {
      key_path?: string;
      value?: unknown;
      merge_strategy?: "replace" | "upsert";
      edits?: CodexConfigEdit[];
      reload_user_config?: boolean;
    };
  }>("/threads/:id/codex/config", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可修改 Codex 配置");
    }
    const edits: CodexConfigEdit[] = Array.isArray(req.body?.edits)
      ? req.body.edits
      : typeof req.body?.key_path === "string"
        ? [
            {
              key_path: req.body.key_path,
              value: req.body.value,
              merge_strategy: req.body.merge_strategy,
            },
          ]
        : [];
    if (edits.length === 0) {
      return sendHttpError(reply, 400, "edits 或 key_path 不能为空");
    }
    return reply.send(
      await requireManager().writeThreadCodexConfig(
        req.params.id,
        edits,
        req.body?.reload_user_config !== false,
      ),
    );
  });

  app.post<{
    Params: { id: string };
    Body: { enablement?: Record<string, boolean> };
  }>("/threads/:id/codex/experimental-features", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可修改实验特性");
    }
    if (
      !req.body?.enablement ||
      typeof req.body.enablement !== "object" ||
      Array.isArray(req.body.enablement)
    ) {
      return sendHttpError(reply, 400, "enablement 必须为对象");
    }
    return reply.send(
      await requireManager().setThreadExperimentalFeatures(req.params.id, req.body.enablement),
    );
  });

  app.get<{ Params: { id: string } }>("/threads/:id/codex/windows-sandbox", async (req, reply) =>
    reply.send(await requireManager().getThreadWindowsSandbox(req.params.id)),
  );

  app.post<{
    Params: { id: string };
    Body: { mode?: string };
  }>("/threads/:id/codex/windows-sandbox/setup", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可初始化 Windows 沙箱");
    }
    const mode = req.body?.mode;
    if (mode !== "elevated" && mode !== "unelevated") {
      return sendHttpError(reply, 400, "mode 必须为 elevated 或 unelevated");
    }
    return reply.send(await requireManager().startThreadWindowsSandboxSetup(req.params.id, mode));
  });

  app.post<{
    Params: { id: string };
    Body: { server?: string; tool?: string; arguments?: unknown };
  }>("/threads/:id/mcp/tools/call", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可直接调用 MCP 工具");
    }
    const server = typeof req.body?.server === "string" ? req.body.server.trim() : "";
    const tool = typeof req.body?.tool === "string" ? req.body.tool.trim() : "";
    if (!server || !tool) return sendHttpError(reply, 400, "server 和 tool 不能为空");
    return reply.send(
      await requireManager().callThreadMcpTool(req.params.id, server, tool, req.body?.arguments),
    );
  });

  app.get<{ Params: { id: string } }>("/threads/:id/hooks", async (req, reply) =>
    reply.send(await requireManager().listThreadHooks(req.params.id)),
  );

  app.get<{ Params: { id: string }; Querystring: { force_refetch?: string } }>(
    "/threads/:id/codex/plugins",
    async (req, reply) =>
      reply.send(
        await requireManager().listThreadCodexPlugins(
          req.params.id,
          req.query.force_refetch === "1" || req.query.force_refetch === "true",
        ),
      ),
  );

  app.post<{
    Params: { id: string };
    Body: {
      plugin_name?: string;
      marketplace_path?: string | null;
      remote_marketplace_name?: string | null;
    };
  }>("/threads/:id/codex/plugins/install", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可安装 Codex 插件");
    }
    const pluginName = typeof req.body?.plugin_name === "string" ? req.body.plugin_name.trim() : "";
    if (!pluginName) return sendHttpError(reply, 400, "plugin_name is required");
    return reply.send(
      await requireManager().installThreadCodexPlugin(req.params.id, {
        pluginName,
        marketplacePath: req.body?.marketplace_path ?? null,
        remoteMarketplaceName: req.body?.remote_marketplace_name ?? null,
      }),
    );
  });

  app.post<{ Params: { id: string }; Body: { plugin_id?: string } }>(
    "/threads/:id/codex/plugins/uninstall",
    async (req, reply) => {
      if (requireSession(req) !== WEB_CONSOLE_ID) {
        return sendHttpError(reply, 403, "仅桌面/Web 控制台可卸载 Codex 插件");
      }
      const pluginId = typeof req.body?.plugin_id === "string" ? req.body.plugin_id.trim() : "";
      if (!pluginId) return sendHttpError(reply, 400, "plugin_id is required");
      return reply.send(await requireManager().uninstallThreadCodexPlugin(req.params.id, pluginId));
    },
  );

  app.get<{ Params: { id: string } }>("/threads/:id/codex/model-providers", async (req, reply) =>
    reply.send(await requireManager().getCodexModelProviders(req.params.id)),
  );

  app.put<{
    Params: { id: string };
    Body: { provider_id?: string };
  }>("/threads/:id/codex/model-providers/default", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可切换默认模型提供商");
    }
    const providerId = typeof req.body?.provider_id === "string" ? req.body.provider_id.trim() : "";
    if (!providerId) return sendHttpError(reply, 400, "provider_id 不能为空");
    return reply.send(await requireManager().setCodexDefaultModelProvider(req.params.id, providerId));
  });

  app.put<{
    Params: { id: string };
    Body: { settings?: CodexModelProviderPatch };
  }>("/threads/:id/codex/model-providers", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可修改模型提供商配置");
    }
    if (!req.body?.settings || typeof req.body.settings !== "object" || Array.isArray(req.body.settings)) {
      return sendHttpError(reply, 400, "settings 必须为对象");
    }
    return reply.send(
      await requireManager().writeCodexModelProviderConfig(req.params.id, req.body.settings),
    );
  });

  app.put<{ Params: { id: string }; Body: { additional_dirs?: string[] } }>(
    "/threads/:id/additional-dirs",
    async (req, reply) => {
      if (requireSession(req) !== WEB_CONSOLE_ID) {
        return sendHttpError(reply, 403, "仅桌面/Web 控制台可更新附加工作目录");
      }
      if (!Array.isArray(req.body?.additional_dirs)) {
        return sendHttpError(reply, 400, "additional_dirs 必须为数组");
      }
      return reply.send(
        await requireManager().setThreadAdditionalDirectories(req.params.id, req.body.additional_dirs),
      );
    },
  );

  app.put<{ Params: { id: string }; Body: { sdk_config?: Record<string, unknown> } }>(
    "/threads/:id/sdk-config",
    async (req, reply) => {
      if (requireSession(req) !== WEB_CONSOLE_ID) {
        return sendHttpError(reply, 403, "仅桌面/Web 控制台可更新会话 SDK 配置");
      }
      if (!req.body?.sdk_config || typeof req.body.sdk_config !== "object" || Array.isArray(req.body.sdk_config)) {
        return sendHttpError(reply, 400, "sdk_config 必须为对象");
      }
      return reply.send(
        requireManager().updateThreadSdkConfig(req.params.id, req.body.sdk_config),
      );
    },
  );

  app.post<{
    Params: { id: string; requestId: string };
    Body: { action?: string; content?: Record<string, unknown> };
  }>("/threads/:id/elicitations/:requestId/respond", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可响应 Elicitation 请求");
    }
    const action = req.body?.action;
    if (action !== "accept" && action !== "decline" && action !== "cancel") {
      return sendHttpError(reply, 400, "action 必须为 accept | decline | cancel");
    }
    const content =
      req.body?.content && typeof req.body.content === "object" && !Array.isArray(req.body.content)
        ? req.body.content
        : undefined;
    const res = await requireManager().respondElicitation(
      req.params.id,
      req.params.requestId,
      action,
      content,
    );
    if (!res.ok) return sendHttpError(reply, res.status, res.reason);
    return reply.send({ ok: true });
  });

  app.post<{ Params: { id: string } }>("/threads/:id/compact", async (req, reply) =>
    reply.send(await requireManager().compactThread(req.params.id)),
  );

  app.post<{ Params: { id: string } }>("/threads/:id/reinitialize", async (req, reply) =>
    reply.send(await requireManager().reinitializeThread(req.params.id)),
  );

  app.get<{ Params: { id: string } }>("/threads/:id/mcp-servers", async (req, reply) =>
    reply.send(await requireManager().getRuntimeMcpServers(req.params.id)),
  );

  app.post<{ Params: { id: string; name: string } }>(
    "/threads/:id/mcp-servers/:name/reconnect",
    async (req, reply) =>
      reply.send(await requireManager().reconnectRuntimeMcpServer(req.params.id, req.params.name)),
  );

  app.post<{ Params: { id: string; name: string }; Body: { enabled?: unknown } }>(
    "/threads/:id/mcp-servers/:name/toggle",
    async (req, reply) => {
      if (typeof req.body?.enabled !== "boolean") {
        return sendHttpError(reply, 400, "enabled 必须为布尔值");
      }
      return reply.send(
        await requireManager().toggleRuntimeMcpServer(req.params.id, req.params.name, req.body.enabled),
      );
    },
  );

  app.post<{ Params: { id: string } }>("/threads/:id/reload-skills", async (req, reply) =>
    reply.send(await requireManager().reloadRuntimeSkills(req.params.id)),
  );

  app.post<{ Params: { id: string; taskId: string } }>(
    "/threads/:id/tasks/:taskId/stop",
    async (req, reply) =>
      reply.send(await requireManager().stopBackgroundTask(req.params.id, req.params.taskId)),
  );

  app.post<{ Params: { id: string }; Body: { tool_use_id?: string; toolUseId?: string } }>(
    "/threads/:id/tasks/background",
    async (req, reply) => {
      const rawId = req.body?.tool_use_id ?? req.body?.toolUseId;
      const toolUseId = typeof rawId === "string" && rawId.trim() ? rawId.trim() : undefined;
      return reply.send(await requireManager().backgroundThreadTasks(req.params.id, toolUseId));
    },
  );

  app.get<{ Params: { id: string } }>("/threads/:id/agents", async (req, reply) =>
    reply.send(await requireManager().listThreadAgents(req.params.id)),
  );

  app.get<{ Params: { id: string } }>("/threads/:id/subagents", async (req, reply) =>
    reply.send(await requireManager().listThreadSubagents(req.params.id)),
  );

  app.get<{ Params: { id: string; agentId: string } }>(
    "/threads/:id/subagents/:agentId/messages",
    async (req, reply) =>
      reply.send(
        await requireManager().getThreadSubagentMessages(req.params.id, req.params.agentId),
      ),
  );

  app.put<{ Params: { id: string }; Body: { servers?: Record<string, RuntimeMcpServerConfig> } }>(
    "/threads/:id/mcp/servers",
    async (req, reply) => {
      if (requireSession(req) !== WEB_CONSOLE_ID) {
        return sendHttpError(reply, 403, "仅桌面/Web 控制台可动态配置 MCP 服务器");
      }
      if (!req.body?.servers || typeof req.body.servers !== "object" || Array.isArray(req.body.servers)) {
        return sendHttpError(reply, 400, "servers 必须为对象");
      }
      return reply.send(
        await requireManager().setRuntimeMcpServers(req.params.id, req.body.servers),
      );
    },
  );

  app.post<{ Params: { id: string; name: string }; Body: { mode?: unknown } }>(
    "/threads/:id/mcp/servers/:name/permission-mode",
    async (req, reply) => {
      if (requireSession(req) !== WEB_CONSOLE_ID) {
        return sendHttpError(reply, 403, "仅桌面/Web 控制台可修改 MCP 权限模式");
      }
      const mode = req.body?.mode;
      if (mode !== "default" && mode !== "auto" && mode !== null) {
        return sendHttpError(reply, 400, "mode 必须为 default | auto | null");
      }
      return reply.send(
        await requireManager().setRuntimeMcpPermissionMode(req.params.id, req.params.name, mode),
      );
    },
  );

  app.post<{ Params: { id: string; name: string } }>(
    "/threads/:id/mcp/servers/:name/oauth-login",
    async (req, reply) =>
      reply.send(await requireManager().runtimeMcpOauthLogin(req.params.id, req.params.name)),
  );

  app.get<{ Params: { id: string; name: string }; Querystring: { uri?: string } }>(
    "/threads/:id/mcp/servers/:name/resource",
    async (req, reply) => {
      if (!req.query?.uri?.trim()) return sendHttpError(reply, 400, "uri is required");
      return reply.send(
        await requireManager().readRuntimeMcpResource(
          req.params.id,
          req.params.name,
          req.query.uri,
        ),
      );
    },
  );

  app.post<{ Params: { id: string }; Body: { tag?: string | null } }>(
    "/threads/:id/tag",
    async (req, reply) => {
      const tag = req.body?.tag;
      if (tag !== null && typeof tag !== "string") {
        return sendHttpError(reply, 400, "tag 必须为字符串或 null");
      }
      return reply.send({
        thread: await requireManager().tagThread(req.params.id, tag),
      });
    },
  );

  app.post<{ Params: { id: string }; Body: { project_id?: number | null } }>(
    "/threads/:id/adopt",
    async (req, reply) => {
      const existing = getThread(db, req.params.id);
      if (!existing) return sendHttpError(reply, 404, "thread not found");
      const rawProjectId = req.body?.project_id;
      let targetProjectId: number | null = null;
      if (rawProjectId !== undefined && rawProjectId !== null) {
        if (typeof rawProjectId !== "number" || !Number.isInteger(rawProjectId) || rawProjectId <= 0) {
          return sendHttpError(reply, 400, "project_id 必须为正整数或 null");
        }
        if (!getProject(db, rawProjectId)) {
          return sendHttpError(reply, 404, "project not found");
        }
        targetProjectId = rawProjectId;
      }
      const updated = adoptThreadIntoProject(db, existing.id, targetProjectId);
      if (!updated) return sendHttpError(reply, 404, "thread not found");
      const decorated = ctx.threadManager ? ctx.threadManager.decorateThread(updated) : updated;
      publishLiveEvent({
        type: "thread.updated",
        project_id: decorated.project_id,
        thread_id: decorated.id,
        payload: { action: "imported", thread: decorated },
      });
      return reply.send({ thread: decorated });
    },
  );

  app.post<{ Params: { id: string }; Body: { archived?: boolean } }>(
    "/threads/:id/archive",
    async (req, reply) => {
      if (typeof req.body?.archived !== "boolean") {
        return sendHttpError(reply, 400, "archived 必须为布尔值");
      }
      return reply.send({
        thread: await requireManager().setThreadArchived(req.params.id, req.body.archived),
      });
    },
  );

  const GOAL_STATUSES: CodexThreadGoalStatus[] = [
    "active",
    "paused",
    "blocked",
    "usageLimited",
    "budgetLimited",
    "complete",
  ];

  app.get<{ Params: { id: string } }>("/threads/:id/goal", async (req, reply) =>
    reply.send(await requireManager().getThreadGoal(req.params.id)),
  );

  app.put<{
    Params: { id: string };
    Body: { objective?: string | null; status?: CodexThreadGoalStatus | null; token_budget?: number | null };
  }>("/threads/:id/goal", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可修改会话目标");
    }
    const body = req.body ?? {};
    if (
      body.objective !== undefined &&
      body.objective !== null &&
      typeof body.objective !== "string"
    ) {
      return sendHttpError(reply, 400, "objective 必须为字符串或 null");
    }
    if (body.status !== undefined && body.status !== null && !GOAL_STATUSES.includes(body.status)) {
      return sendHttpError(reply, 400, `status 必须为 ${GOAL_STATUSES.join(" | ")} 或 null`);
    }
    if (
      body.token_budget !== undefined &&
      body.token_budget !== null &&
      (typeof body.token_budget !== "number" || !Number.isInteger(body.token_budget) || body.token_budget < 0)
    ) {
      return sendHttpError(reply, 400, "token_budget 必须为非负整数或 null");
    }
    return reply.send(
      await requireManager().setThreadGoal(req.params.id, {
        ...(body.objective !== undefined ? { objective: body.objective } : {}),
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.token_budget !== undefined ? { token_budget: body.token_budget } : {}),
      }),
    );
  });

  app.delete<{ Params: { id: string } }>("/threads/:id/goal", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "仅桌面/Web 控制台可清除会话目标");
    }
    return reply.send(await requireManager().clearThreadGoal(req.params.id));
  });

  app.post<{ Params: { id: string }; Body: { text?: string } }>(
    "/threads/:id/inject",
    async (req, reply) => {
      if (requireSession(req) !== WEB_CONSOLE_ID) {
        return sendHttpError(reply, 403, "仅桌面/Web 控制台可注入上下文");
      }
      if (typeof req.body?.text !== "string" || !req.body.text.trim()) {
        return sendHttpError(reply, 400, "text is required");
      }
      return reply.send(await requireManager().injectThreadContext(req.params.id, req.body.text));
    },
  );

  app.post<{ Params: { id: string }; Body: { num_turns?: number } }>(
    "/threads/:id/revert",
    async (req, reply) =>
      reply.send(
        await requireManager().revertThreadTurns(req.params.id, Number(req.body?.num_turns ?? 1)),
      ),
  );

  app.post<{ Params: { id: string }; Body: { command?: string; timeout_ms?: number | null } }>(
    "/threads/:id/shell",
    async (req, reply) => {
      if (requireSession(req) !== WEB_CONSOLE_ID) {
        return sendHttpError(reply, 403, "仅桌面/Web 控制台可执行会话 Shell 命令");
      }
      if (typeof req.body?.command !== "string" || !req.body.command.trim()) {
        return sendHttpError(reply, 400, "command is required");
      }
      return reply.send(
        await requireManager().threadShellCommand(
          req.params.id,
          req.body.command,
          req.body.timeout_ms ?? null,
        ),
      );
    },
  );

  app.post<{
    Params: { id: string };
    Body: { native_fork?: boolean; up_to_message_id?: string | null; name?: string | null };
  }>("/threads/:id/fork", async (req, reply) =>
    reply.send(
      await requireManager().forkThread(req.params.id, {
        native_fork: req.body?.native_fork,
        up_to_message_id: req.body?.up_to_message_id ?? null,
        name: req.body?.name ?? null,
      }),
    ),
  );

  app.post<{ Params: { id: string }; Body: { user_message_id?: string; dry_run?: boolean } }>(
    "/threads/:id/rewind-files",
    async (req, reply) =>
      reply.send(
        await requireManager().rewindFiles(
          req.params.id,
          req.body?.user_message_id ?? "",
          req.body?.dry_run === true,
        ),
      ),
  );

  app.post<{ Params: { id: string }; Body: { text: string } }>(
    "/threads/:id/steer",
    async (req, reply) => {
      if (!req.body?.text?.trim()) return sendHttpError(reply, 400, "text is required");
      return reply.send(await requireManager().steer(req.params.id, req.body.text.trim()));
    },
  );

  app.post<{ Params: { id: string } }>("/threads/:id/interrupt", async (req, reply) =>
    reply.send(await requireManager().interrupt(req.params.id)),
  );

  app.post<{ Params: { id: string } }>("/threads/:id/stop", async (req, reply) =>
    reply.send({ thread: await requireManager().stopThread(req.params.id) }),
  );

  app.post<{ Params: { id: string } }>("/threads/:id/resume", async (req, reply) =>
    reply.send({ thread: await requireManager().resumeThread(req.params.id) }),
  );

  app.post<{ Params: { id: string }; Body: { model: string } }>(
    "/threads/:id/model",
    async (req, reply) =>
      reply.send(await requireManager().switchModel(req.params.id, req.body?.model ?? "")),
  );

  app.post<{ Params: { id: string }; Body: { approval_mode: ApprovalMode } }>(
    "/threads/:id/approval-mode",
    async (req, reply) => {
      const mode = (typeof req.body?.approval_mode === "string" && req.body.approval_mode.trim()
        ? req.body.approval_mode.trim()
        : "ask") as ApprovalMode;
      return reply.send({ thread: requireManager().setApprovalMode(req.params.id, mode) });
    },
  );

  app.post<{ Params: { id: string }; Body: { name?: string } }>(
    "/threads/:id/name",
    async (req, reply) =>
      reply.send({ thread: requireManager().renameThread(req.params.id, req.body?.name ?? "") }),
  );

  app.post<{
    Params: { id: string };
    Body: {
      target_runtime: RuntimeId;
      model?: string | null;
      name?: string;
      prompt?: string;
      approval_mode?: ApprovalMode;
    };
  }>("/threads/:id/fork-handoff", async (req, reply) =>
    reply.send(await requireManager().forkAndHandoff(req.params.id, req.body)),
  );

  app.post<{
    Params: { id: string; approvalId: string };
    Body: { decision: string; option_id?: string; answers?: Record<string, string | string[]> };
  }>("/threads/:id/approvals/:approvalId", async (req, reply) => {
    if (requireSession(req) !== WEB_CONSOLE_ID) {
      return sendHttpError(reply, 403, "approvals can only be answered by the human console");
    }
    const res = await requireManager().resolveApproval(
      req.params.id,
      resourceId(req.params.approvalId),
      req.body?.decision,
      {
        ...(req.body?.option_id ? { optionId: req.body.option_id } : {}),
        ...(req.body?.answers ? { answers: req.body.answers } : {}),
      },
    );
    if (!res.ok) return sendHttpError(reply, res.status, res.reason);
    return reply.send({ ok: true });
  });

  app.get<{ Querystring: { room_id?: string } }>("/approvals/pending", async (req, reply) => {
    const approvals = listPendingThreadApprovals(db, {
      ...(req.query.room_id ? { roomId: resourceId(req.query.room_id) } : {}),
    });
    return reply.send({ approvals });
  });

  app.post<{ Params: { id: string; checkpointId: string } }>(
    "/threads/:id/checkpoints/:checkpointId/rollback",
    async (req, reply) =>
      reply.send(
        await requireManager().rollbackCheckpoint(req.params.id, resourceId(req.params.checkpointId)),
      ),
  );

  app.get<{ Params: { id: string }; Querystring: { q?: string; limit?: string } }>(
    "/threads/:id/files",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const limit = req.query.limit ? Number(req.query.limit) : 30;
      return reply.send({ files: searchProjectFiles(thread.workdir, req.query.q ?? "", limit) });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { refresh?: string; scope?: string } }>(
    "/threads/:id/git/status",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const rawScope = req.query.scope;
      const scope: GitReviewScope =
        rawScope === "branch" || rawScope === "agent" ? rawScope : "uncommitted";
      if (scope !== "uncommitted") {
        const agentFiles = scope === "agent" ? collectThreadAgentEditedFiles(db, thread) : undefined;
        return reply.send(
          await getGitStatus(thread.workdir, thread.base_branch, { scope, agentFiles }),
        );
      }
      const force = req.query.refresh === "1" || req.query.refresh === "true";
      const cacheKey = gitStatusCacheKey(thread.workdir, thread.base_branch);
      const now = Date.now();
      if (force) {
        invalidateGitStatusCache(thread.workdir);
      } else {
        const cached = gitStatusCache.get(cacheKey);
        if (cached && now - cached.at < GIT_STATUS_CACHE_TTL_MS) {
          return reply.send(cached.payload);
        }
      }
      const payload = await getGitStatus(thread.workdir, thread.base_branch);
      if (gitStatusCache.size >= GIT_STATUS_CACHE_MAX_ENTRIES && !gitStatusCache.has(cacheKey)) {
        const oldestKey = gitStatusCache.keys().next().value;
        if (oldestKey !== undefined) gitStatusCache.delete(oldestKey);
      }
      gitStatusCache.set(cacheKey, { at: Date.now(), payload });
      return reply.send(payload);
    },
  );

  app.get<{ Params: { id: string }; Querystring: { path?: string; scope?: string } }>(
    "/threads/:id/git/diff",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const rawScope = req.query.scope;
      const scope: GitReviewScope =
        rawScope === "branch" || rawScope === "agent" ? rawScope : "uncommitted";
      const agentFiles = scope === "agent" ? collectThreadAgentEditedFiles(db, thread) : undefined;
      return reply.send(
        await getGitDiff(thread.workdir, req.query.path ?? null, {
          scope,
          baseBranch: thread.base_branch,
          agentFiles,
        }),
      );
    },
  );

  app.post<{ Params: { id: string }; Body: { question?: string } }>(
    "/threads/:id/side-question",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const question = typeof req.body?.question === "string" ? req.body.question : "";
      try {
        const res = await askThreadSideQuestion(db, thread, question);
        return reply.send(res);
      } catch (err) {
        const status =
          typeof (err as { statusCode?: unknown })?.statusCode === "number"
            ? (err as { statusCode: number }).statusCode
            : 500;
        return sendHttpError(
          reply,
          status,
          err instanceof Error ? err.message : "旁路提问执行失败",
        );
      }
    },
  );

  app.post<{ Params: { id: string } }>("/threads/:id/git/merge", async (req, reply) => {
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    if (!thread.worktree_path || !thread.worktree_branch) {
      return sendHttpError(reply, 400, "该 Agent 直连项目主目录，无需执行 Worktree 分支合并");
    }
    const project = thread.project_id ? getProject(db, thread.project_id) : null;
    if (!project) return sendHttpError(reply, 400, "找不到所属项目目录");
    const targetBranch = thread.base_branch || project.default_branch || "main";
    const result = await mergeWorktreeBack(
      project.root_path,
      thread.worktree_path,
      thread.worktree_branch,
      targetBranch,
    );
    if (result.ok) {
      invalidateGitStatusCache(thread.workdir);
      invalidateGitStatusCache(project.root_path);
      publishLiveEvent({
        type: "git.dirty",
        project_id: project.id,
        thread_id: thread.id,
        payload: { reason: "worktree_merged", result },
      });
    }
    return reply.send(result);
  });

  app.post<{ Params: { id: string }; Body: { paths?: string[]; staged: boolean } }>(
    "/threads/:id/git/stage",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const status = await stageGitFiles(thread.workdir, req.body?.paths ?? null, Boolean(req.body?.staged));
      invalidateGitStatusCache(thread.workdir);
      publishLiveEvent({
        type: "git.dirty",
        project_id: thread.project_id,
        thread_id: thread.id,
        payload: { reason: "staged_updated" },
      });
      return reply.send(status);
    },
  );

  app.post<{ Params: { id: string }; Body: { patch?: string; unstage?: boolean } }>(
    "/threads/:id/git/stage-hunk",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const result = await stageGitHunk(thread.workdir, req.body?.patch ?? "", Boolean(req.body?.unstage));
      invalidateGitStatusCache(thread.workdir);
      if (result.ok) {
        publishLiveEvent({
          type: "git.dirty",
          project_id: thread.project_id,
          thread_id: thread.id,
          payload: { reason: "hunk_staged" },
        });
      }
      return reply.send(result);
    },
  );

  app.post<{ Params: { id: string }; Body: { patch?: string } }>(
    "/threads/:id/git/revert-hunk",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const result = await revertGitHunk(thread.workdir, req.body?.patch ?? "");
      invalidateGitStatusCache(thread.workdir);
      if (result.ok) {
        publishLiveEvent({
          type: "git.dirty",
          project_id: thread.project_id,
          thread_id: thread.id,
          payload: { reason: "hunk_reverted" },
        });
      }
      return reply.send(result);
    },
  );

  app.post<{ Params: { id: string }; Body: { path?: string } }>(
    "/threads/:id/git/revert-file",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const result = await revertGitFile(thread.workdir, req.body?.path ?? "");
      invalidateGitStatusCache(thread.workdir);
      if (result.ok) {
        publishLiveEvent({
          type: "git.dirty",
          project_id: thread.project_id,
          thread_id: thread.id,
          payload: { reason: "file_reverted" },
        });
      }
      return reply.send(result);
    },
  );

  app.post<{ Params: { id: string }; Body: { message: string } }>(
    "/threads/:id/git/commit",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const result = await commitGitChanges(thread.workdir, req.body?.message ?? "");
      invalidateGitStatusCache(thread.workdir);
      if (result.ok) {
        publishLiveEvent({
          type: "git.dirty",
          project_id: thread.project_id,
          thread_id: thread.id,
          payload: { reason: "committed", result },
        });
      }
      return reply.send(result);
    },
  );

  app.post<{ Params: { id: string } }>("/threads/:id/git/push", async (req, reply) => {
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    const result = await pushGitBranch(thread.workdir);
    invalidateGitStatusCache(thread.workdir);
    return reply.send(result);
  });

  async function loadPulls(directory: string, projectId: number | null, limit: number, number?: number) {
    const pulls = await listGitPrs(directory, limit + 1, number);
    const workspaces = listThreads(db, { project_id: projectId ?? undefined, kind: "managed" })
      .filter(t => t.worktree_path && existsSync(t.worktree_path));
    return {
      directory,
      more: pulls.length > limit,
      pulls: pulls.slice(0, limit).map(pr => {
        const workspace = workspaces.find(t => t.pr_url === pr.url ||
          (!t.pr_url && projectId && t.worktree_path?.replace(/\\/g, "/").includes("/.conflux-worktrees/pr-" + pr.number + "-")));
        return { ...pr, workspaceId: workspace?.id };
      }),
    };
  }

  app.get<{ Params: { id: string }; Querystring: { limit?: string } }>(
    "/threads/:id/git/pulls", async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const project = thread.project_id ? getProject(db, thread.project_id) : null;
      const limit = Math.max(1, Math.min(5000, Math.floor(Number(req.query.limit) || 100)));
      try {
        const result = await loadPulls(project?.root_path ?? thread.workdir, thread.project_id, limit);
        return reply.send({ ...result, more: limit < 5000 && result.more });
      } catch {
        return sendHttpError(reply, 502, "无法读取 PR，请检查仓库和 GitHub CLI 登录状态");
      }
    },
  );

  app.get<{ Params: { id: string; number: string } }>(
    "/projects/:id/git/pulls/:number", async (req, reply) => {
      const project = getProject(db, Number(req.params.id));
      if (!project) return sendHttpError(reply, 404, "project not found");
      if (!/^[1-9]\d*$/.test(req.params.number)) return sendHttpError(reply, 400, "无效的 PR 编号");
      try {
        const result = await loadPulls(project.root_path, project.id, 1, Number(req.params.number));
        return reply.send(result.pulls[0]);
      } catch {
        return sendHttpError(reply, 502, "无法读取 PR，请检查仓库、编号和 GitHub CLI 登录状态");
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { number?: string } }>("/threads/:id/git/pr-detail", async (req, reply) => {
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    if (req.query.number) {
      if (!/^[1-9]\d*$/.test(req.query.number)) return sendHttpError(reply, 400, "无效的 PR 编号");
      return reply.send(await getPrDetail(thread.workdir, null, undefined, Number(req.query.number)));
    }
    const detail = await getPrDetail(thread.workdir, thread.worktree_branch);
    if (detail.pr?.url && detail.pr.url !== thread.pr_url) {
      updateThread(db, thread.id, { pr_url: detail.pr.url });
    }
    return reply.send(detail);
  });

  app.post<{
    Params: { id: string };
    Body: { title?: string; body?: string; draft?: boolean };
  }>("/threads/:id/git/pr", async (req, reply) => {
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    const branch = thread.worktree_branch || (await getCurrentBranch(thread.workdir));
    if (!branch) {
      return sendHttpError(reply, 400, "当前工作区不在有效的 Git 分支上，无法创建 PR");
    }
    const project = thread.project_id ? getProject(db, thread.project_id) : null;
    const targetBranch = thread.base_branch || project?.default_branch || "main";
    const result = await createWorktreePr(thread.workdir, branch, targetBranch, req.body ?? {});
    if (result.ok && result.pr_url) {
      const updated = updateThread(db, thread.id, { pr_url: result.pr_url });
      if (updated) {
        publishLiveEvent({
          type: "thread.updated",
          project_id: updated.project_id,
          thread_id: updated.id,
          payload: { action: "pr_linked", thread: requireManager().decorateThread(updated) },
        });
      }
    }
    return reply.send(result);
  });

  const sendWorktreeDirty = (reply: FastifyReply, dirtyCount: number | null): FastifyReply =>
    reply.code(409).send({
      code: "WORKTREE_DIRTY",
      message:
        dirtyCount !== null
          ? `Worktree 有 ${dirtyCount} 个文件未提交，清理将丢弃这些改动`
          : "无法确认 Worktree 是否有未提交改动，清理可能丢弃这些改动",
      ...(dirtyCount !== null ? { dirty_count: dirtyCount } : {}),
    });

  app.post<{
    Params: { id: string };
    Body: { method?: "squash" | "merge" | "rebase"; cleanup_worktree?: boolean; force?: boolean };
  }>("/threads/:id/git/pr/merge", async (req, reply) => {
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    const wantsCleanup = Boolean(req.body?.cleanup_worktree && thread.worktree_path);
    if (wantsCleanup && req.body?.force !== true) {
      try {
        const dirtyCount = await countWorktreeDirtyFiles(thread.worktree_path!);
        if (dirtyCount > 0) return sendWorktreeDirty(reply, dirtyCount);
      } catch (err) {
        if (err instanceof WorktreeDirtyError) return sendWorktreeDirty(reply, err.dirtyCount);
        throw err;
      }
    }
    let result = await mergeGitPr(thread.workdir, {
      method: req.body?.method ?? "squash",
      deleteBranch: Boolean(thread.worktree_path),
    });
    invalidateGitStatusCache(thread.workdir);
    if (result.ok) {
      if (wantsCleanup) {
        let retained: string | null = null;
        if (req.body?.force !== true) {
          try {
            const newlyDirty = await countWorktreeDirtyFiles(thread.worktree_path!);
            if (newlyDirty > 0) retained = `Worktree 有 ${newlyDirty} 个文件未提交，已保留 Worktree`;
          } catch {
            retained = "Worktree 状态无法确认，已保留 Worktree";
          }
        }
        if (retained) {
          result = { ...result, message: `${result.message}；${retained}` };
        } else {
          await requireManager().cleanupThreadWorktree(thread.id, { force: true });
        }
      }
      publishLiveEvent({
        type: "git.dirty",
        project_id: thread.project_id,
        thread_id: thread.id,
        payload: { reason: "pr_merged", result },
      });
    }
    return reply.send(result);
  });

  app.post<{ Params: { id: string }; Body: { force?: boolean } }>(
    "/threads/:id/worktree/cleanup",
    async (req, reply) => {
      try {
        const thread = await requireManager().cleanupThreadWorktree(req.params.id, {
          force: req.body?.force === true,
        });
        return reply.send({ thread });
      } catch (err) {
        if (err instanceof WorktreeDirtyError) return sendWorktreeDirty(reply, err.dirtyCount);
        throw err;
      }
    },
  );

  app.patch<{ Params: { id: string }; Body: ThreadSetupUpdateRequest }>(
    "/threads/:id/setup",
    async (req, reply) => {
      try {
        const thread = await requireManager().updateThreadSetup(req.params.id, req.body ?? {});
        invalidateGitStatusCache();
        return reply.send({ thread });
      } catch (err) {
        if (err instanceof WorktreeDirtyError) return sendWorktreeDirty(reply, err.dirtyCount);
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string }; Body: ThreadPromoteWorktreeRequest }>(
    "/threads/:id/promote-worktree",
    async (req, reply) => {
      try {
        const thread = await requireManager().promoteThreadWorktree(req.params.id, {
          branch_name: req.body?.branch_name ?? null,
          carry_changes: req.body?.carry_changes === true,
        });
        invalidateGitStatusCache();
        return reply.send({ thread });
      } catch (err) {
        if (err instanceof WorktreeDirtyError) return sendWorktreeDirty(reply, err.dirtyCount);
        throw err;
      }
    },
  );

  app.post<{ Params: { id: string }; Body: { command: string } }>(
    "/threads/:id/terminal/exec",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const result = await execWorkspaceCommand(thread.workdir, req.body?.command ?? "");
      return reply.send(result);
    },
  );

  app.post<{ Params: { id: string } }>(
    "/threads/:id/terminal/open-system",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const result = await openDefaultSystemTerminal(thread.workdir);
      return reply.send(result);
    },
  );

  // Unified single-session terminal handoff: pause the managed runtime (if
  // live) and resume the SAME provider session inside a native OS terminal.
  app.post<{ Params: { id: string } }>(
    "/threads/:id/terminal/resume-session",
    async (req, reply) => {
      const denied = rejectNonLoopback(req, reply, "终端恢复仅允许本机操作");
      if (denied) return denied;
      if (parseRemoteThreadId(req.params.id)) {
        return sendHttpError(reply, 400, "远程会话请在所属节点的终端中恢复");
      }
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");

      // A live managed runtime holds the provider session lock: stop it first
      // (history is preserved, the thread is only paused) so the native
      // terminal can resume the same session id without contention.
      const manager = ctx.threadManager;
      let pausedManaged = false;
      if (thread.kind === "managed" && manager?.isLive(thread.id)) {
        await manager.stopThread(thread.id);
        pausedManaged = true;
      }

      const providerSessionId =
        thread.provider_thread_id?.trim() || thread.external_session_id?.trim() || null;
      const base = {
        ok: true as const,
        runtime: thread.runtime,
        provider_session_id: providerSessionId,
        workdir: thread.workdir,
      };

      let resumeCommand: { display: string; file: string; args: string[] } | null = null;
      let skipReason = "会话还没有可恢复的 CLI 会话 ID";
      if (providerSessionId) {
        if (thread.runtime === "antigravity" && isAntigravityIdeSession(thread)) {
          skipReason = "Antigravity IDE 会话不支持 CLI 原地恢复";
        } else {
          try {
            resumeCommand = buildResumeSessionCommand(thread.runtime, providerSessionId);
          } catch (err) {
            return ctx.sendError(reply, err);
          }
        }
      }

      if (resumeCommand) {
        const launched = await openSystemTerminalWithCommand(thread.workdir, resumeCommand).catch(
          () => null,
        );
        if (launched) {
          if (pausedManaged) {
            const refreshed = manager ? getThread(db, thread.id) : null;
            if (refreshed) {
              publishLiveEvent({
                type: "thread.updated",
                project_id: refreshed.project_id,
                thread_id: refreshed.id,
                payload: {
                  action: "terminal_handoff",
                  thread: manager ? manager.decorateThread(refreshed) : refreshed,
                },
              });
            }
          }
          return reply.send({
            ...base,
            launched: true,
            terminal: launched.terminal,
            command: resumeCommand.display,
            handed_off_to_terminal: true,
            fallback_reason: null,
          } satisfies TerminalResumeSessionResponse);
        }
      }

      // The resume command could not run (headless host) or does not exist:
      // still open the workspace terminal so the user can paste the exact
      // command manually, and always return the copyable command.
      try {
        const bare = await openDefaultSystemTerminal(thread.workdir);
        return reply.send({
          ...base,
          launched: bare.ok,
          terminal: bare.terminal,
          command: resumeCommand?.display ?? "",
          handed_off_to_terminal: false,
          fallback_reason: resumeCommand
            ? `无法自动执行恢复命令，请在终端中粘贴执行：${resumeCommand.display}`
            : skipReason,
        } satisfies TerminalResumeSessionResponse);
      } catch (err) {
        return reply.send({
          ...base,
          launched: false,
          terminal: "",
          command: resumeCommand?.display ?? "",
          handed_off_to_terminal: false,
          fallback_reason:
            (err instanceof Error ? err.message : String(err)) ||
            (resumeCommand ? "无法启动系统终端" : skipReason),
        } satisfies TerminalResumeSessionResponse);
      }
    },
  );

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    "/threads/:id/fs/tree",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      return reply.send({ entries: listWorkspaceDirectory(thread.workdir, req.query.path ?? "") });
    },
  );

  app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
    "/threads/:id/fs/read",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      if (!req.query.path?.trim()) return sendHttpError(reply, 400, "path is required");
      return reply.send(readWorkspaceFile(thread.workdir, req.query.path));
    },
  );

  app.put<{ Params: { id: string }; Body: { preview_url: string | null } }>(
    "/threads/:id/preview",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const nextUrl = req.body?.preview_url?.trim() || null;
      const updated = updateThread(db, thread.id, { preview_url: nextUrl });
      if (!updated) return sendHttpError(reply, 404, "thread not found");
      const decorated = requireManager().decorateThread(updated);
      publishLiveEvent({
        type: "thread.updated",
        project_id: decorated.project_id,
        thread_id: decorated.id,
        payload: { action: "preview_updated", thread: decorated },
      });
      return reply.send({ thread: decorated });
    },
  );

  app.get<{ Params: { id: string } }>("/threads/:id/preview/detect", async (req, reply) => {
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    const detected = await detectLocalPreviewUrls();
    return reply.send({ detected, saved_url: thread.preview_url ?? null });
  });

  app.get<{
    Params: { id: string };
    Querystring: { cursor?: string; before?: string; limit?: string };
  }>("/threads/:id/transcript", async (req, reply) => {
    const cursor = req.query.cursor ? Number(req.query.cursor) : 0;
    const before = req.query.before ? Number(req.query.before) : 0;
    const limit = req.query.limit ? Number(req.query.limit) : 400;
    const safeLimit = Number.isFinite(limit) ? limit : 400;
    const aggregator = getFederationAggregator(db);
    if (parseRemoteThreadId(req.params.id) && aggregator) {
      const remoteRes = await aggregator.fetchRemoteTranscript(
        req.params.id,
        Number.isFinite(cursor) && cursor > 0 ? cursor : 0,
        safeLimit,
      );
      if (!remoteRes) return sendHttpError(reply, 502, "远程节点 transcript 拉取失败");
      return reply.send(remoteRes);
    }
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    const coordinator = getDiscoveryCoordinator(db);
    coordinator?.markThreadActive(thread.id);

    if (Number.isFinite(before) && before > 0) {
      const res = readTranscriptBefore(
        {
          thread_id: thread.id,
          runtime: thread.runtime,
          transcript_path: thread.transcript_path ?? null,
        },
        before,
        { limit: safeLimit },
      );
      return reply.send(res);
    }

    const res = readTranscript(
      {
        thread_id: thread.id,
        runtime: thread.runtime,
        transcript_path: thread.transcript_path ?? null,
      },
      {
        cursor: Number.isFinite(cursor) && cursor > 0 ? cursor : 0,
        limit: safeLimit,
      },
    );
    coordinator?.markThreadActive(thread.id, res.next_cursor);
    if (thread.transcript_path && !pendingTranscriptIndexSyncs.has(thread.id)) {
      pendingTranscriptIndexSyncs.add(thread.id);
      const syncInput = {
        thread_id: thread.id,
        runtime: thread.runtime,
        transcript_path: thread.transcript_path,
      };
      setImmediate(() => {
        try {
          syncThreadTranscriptIndex(db, syncInput);
        } catch (err) {
          logger.debug({ err, threadId: syncInput.thread_id }, "transcript index sync skipped");
        } finally {
          pendingTranscriptIndexSyncs.delete(syncInput.thread_id);
        }
      });
    }
    return reply.send(res);
  });

  app.get<{ Querystring: { q?: string; thread_id?: string; limit?: string } }>(
    "/transcripts/search",
    async (req, reply) => {
      const q = (req.query.q ?? "").trim();
      const limit = req.query.limit ? Number(req.query.limit) : 30;
      const result = searchTranscripts(db, q, {
        ...(req.query.thread_id ? { threadId: req.query.thread_id } : {}),
        limit: Number.isFinite(limit) ? limit : 30,
      });
      return reply.send(result);
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: { format?: string; include_tools?: string; include_thinking?: string; limit?: string; raw?: string };
  }>("/threads/:id/export", async (req, reply) => {
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    const limit = req.query.limit ? Number(req.query.limit) : 300;
    const exported = exportThreadAsMarkdown(db, thread, {
      includeTools: req.query.include_tools !== "0" && req.query.include_tools !== "false",
      includeThinking: req.query.include_thinking === "1" || req.query.include_thinking === "true",
      limit: Number.isFinite(limit) ? limit : 300,
    });
    if (req.query.raw === "1" || req.query.raw === "true") {
      return reply.type("text/markdown; charset=utf-8").send(exported.markdown);
    }
    return reply.send(exported);
  });

  app.get<{
    Querystring: {
      q?: string;
      runtime?: string;
      limit?: string;
      dir?: string;
      include_recent?: string;
      catalog?: string;
      days?: string;
    };
  }>("/threads/archive", async (req, reply) => {
    const coordinator = getDiscoveryCoordinator(db);
    if (!coordinator) return reply.send({ sessions: [], has_more: false });
    const limit = req.query.limit ? Number(req.query.limit) : 50;
    const days = req.query.days ? Number(req.query.days) : undefined;
    const includeRecent =
      req.query.include_recent === "1" || req.query.include_recent === "true";
    const result = await coordinator.searchArchivedSessionsPage(
      req.query.q ?? "",
      req.query.runtime,
      Number.isFinite(limit) ? limit : 50,
      {
        ...(req.query.dir ? { dir: req.query.dir } : {}),
        ...(includeRecent ? { includeRecent: true } : {}),
        catalog: req.query.catalog === "1",
        ...(typeof days === "number" && Number.isFinite(days) && days > 0 ? { days } : {}),
      },
    );
    return reply.send({ sessions: result.sessions, has_more: result.has_more });
  });

  app.post<{
    Body: { runtime: RuntimeId; external_session_id: string; ensure_project?: boolean };
  }>("/threads/archive/import", async (req, reply) => {
    const coordinator = getDiscoveryCoordinator(db);
    if (!coordinator) return sendHttpError(reply, 503, "discovery unavailable");
    if (!req.body?.external_session_id?.trim()) {
      return sendHttpError(reply, 400, "external_session_id is required");
    }
    const thread = await coordinator.importArchivedSession({
      runtime: req.body.runtime,
      external_session_id: req.body.external_session_id.trim(),
      ensure_project: Boolean(req.body.ensure_project),
    });
    if (!thread) return sendHttpError(reply, 404, "archived session not found");
    const manager = ctx.threadManager;
    const decorated = manager ? manager.decorateThread(thread) : thread;
    publishLiveEvent({
      type: "thread.updated",
      project_id: decorated.project_id,
      thread_id: decorated.id,
      payload: { action: "archive_imported", thread: decorated },
    });
    return reply.code(201).send({ thread: decorated });
  });

  app.get("/settings/takeover", async (_req, reply) => {
    const coordinator = getDiscoveryCoordinator(db);
    const mode = coordinator
      ? coordinator.getTakeoverMode()
      : getSetting(db, "takeover_mode") === "worktree_fork"
        ? "worktree_fork"
        : "resume_wait";
    return reply.send({ takeover_mode: mode });
  });

  app.put<{ Body: { takeover_mode?: TakeoverMode } }>("/settings/takeover", async (req, reply) => {
    const denied = rejectNonLoopback(req, reply, "接管模式修改仅允许本机操作");
    if (denied) return denied;
    const mode = req.body?.takeover_mode;
    if (mode !== "resume_wait" && mode !== "worktree_fork") {
      return sendHttpError(reply, 400, "takeover_mode must be resume_wait | worktree_fork");
    }
    const coordinator = getDiscoveryCoordinator(db);
    if (coordinator) {
      coordinator.setTakeoverMode(mode);
    } else {
      setSetting(db, "takeover_mode", mode);
    }
    return reply.send({ takeover_mode: mode });
  });

  app.post<{ Params: { id: string }; Body: { prompt?: string; mode?: TakeoverMode } }>(
    "/threads/:id/takeover",
    async (req, reply) => {
      const aggregator = getFederationAggregator(db);
      if (parseRemoteThreadId(req.params.id) && aggregator) {
        const remoteRes = await aggregator.remoteTakeover(req.params.id, {
          prompt: req.body?.prompt ?? "",
          mode: req.body?.mode,
        });
        if (!remoteRes.ok) {
          if (remoteRes.status === 409) {
            return reply.code(409).send({
              code: "SESSION_LOCKED",
              message: remoteRes.reason,
              lock: remoteRes.lock ?? null,
            });
          }
          return sendHttpError(reply, remoteRes.status, remoteRes.reason);
        }
        return reply.send(remoteRes);
      }
      const coordinator = getDiscoveryCoordinator(db);
      if (!coordinator) return sendHttpError(reply, 503, "discovery unavailable");
      const res = await coordinator.takeover(req.params.id, {
        prompt: req.body?.prompt ?? "",
        mode: req.body?.mode,
      });
      if (!res.ok) {
        if (res.status === 409) {
          return reply.code(409).send({
            code: "SESSION_LOCKED",
            message: res.reason,
            lock: res.lock ?? null,
          });
        }
        return sendHttpError(reply, res.status, res.reason);
      }
      return reply.send(res);
    },
  );

  app.get<{ Params: { id: string } }>("/threads/:id/commands", async (req, reply) => {
    const thread = getThread(db, req.params.id);
    if (!thread) return sendHttpError(reply, 404, "thread not found");
    const manager = ctx.threadManager;
    const [liveRuntimeCommands, liveRuntimeSkills] = await Promise.all([
      manager ? manager.listLiveRuntimeCommands(thread.id) : Promise.resolve([]),
      manager && thread.runtime === "codex"
        ? manager
            .listThreadRuntimeSkills(thread.id)
            .then((res) => (res.supported ? res.skills : undefined))
            .catch(() => undefined)
        : Promise.resolve(undefined),
    ]);
    return reply.send(
      listThreadSlashCommands(db, thread, {
        homeDir: opts.homeDir,
        liveRuntimeCommands,
        liveRuntimeSkills,
      }),
    );
  });

  app.post<{ Params: { id: string }; Body: { command?: string; args?: string } }>(
    "/threads/:id/commands/execute",
    async (req, reply) => {
      const thread = getThread(db, req.params.id);
      if (!thread) return sendHttpError(reply, 404, "thread not found");
      const cmd = req.body?.command?.trim() ?? "";
      if (!cmd) return sendHttpError(reply, 400, "command is required");
      const result = await requireManager().executeNativeSlashCommand(
        thread.id,
        cmd,
        req.body?.args ?? "",
      );
      return reply.send(result);
    },
  );
}
