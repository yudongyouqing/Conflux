import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import type {
  CreatePluginThemeRequest,
  PluginCommandRunRequest,
  PluginCommandRunResponse,
  TogglePluginRequest,
  TrustPluginRequest,
  UpdatePluginSettingsRequest,
  UpdatePluginThemeRequest,
} from "@conflux/shared";
import {
  createThemePlugin,
  deletePlugin,
  findDiscoveredPlugin,
  installPluginFromMarketplace,
  listPluginCommands,
  listPluginInventory,
  listPluginMarketplace,
  listPluginViews,
  resolveConfinedBackdropAsset,
  resolveConfinedViewAsset,
  resolvePluginForAction,
  togglePluginEnabled,
  trustPlugin,
  updatePluginTheme,
  type PluginManagerOptions,
} from "../../core/plugins.js";
import { getToolRegistry, type ToolRegistry } from "../../core/tools.js";
import { getThread } from "../../core/threads/store.js";
import type { ExtensionHost } from "../../core/extension-host.js";
import type { PluginSecretsStore } from "../../core/plugin-secrets.js";
import { publishLiveEvent } from "../../core/event-bus.js";
import { logger } from "../../log.js";
import type { ServerContext } from "../context.js";

export interface PluginRoutesOptions extends PluginManagerOptions {
  extensionHost?: ExtensionHost | null;
  secrets?: PluginSecretsStore | null;
  toolRegistry?: ToolRegistry | null;
}

export function registerPluginRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  opts: PluginRoutesOptions = {},
): void {
  const { db } = ctx;

  const syncPluginQuietly = async (pluginId: string, phase: string): Promise<void> => {
    if (!opts.extensionHost) return;
    try {
      await opts.extensionHost.syncPlugin(pluginId);
    } catch (err) {
      logger.warn({ err, pluginId }, `post-${phase} plugin host sync failed (action already committed)`);
    }
  };

  // 完整目录：manifest 声明式外观贡献 + 激活中的可执行插件运行时注册的外观贡献。
  app.get("/plugins", async () => {
    const inventory = listPluginInventory(db, opts);
    if (!opts.extensionHost) {
      return inventory;
    }
    const runtimeThemeIds = new Set(inventory.themes.map((t) => t.id));
    const runtimeSkinIds = new Set(inventory.skins.map((s) => s.id));
    const runtimeBackdropIds = new Set(inventory.backdrops.map((b) => b.id));
    inventory.themes.push(
      ...opts.extensionHost.activeAppearanceThemes().filter((t) => !runtimeThemeIds.has(t.id)),
    );
    inventory.skins.push(
      ...opts.extensionHost.activeAppearanceSkins().filter((s) => !runtimeSkinIds.has(s.id)),
    );
    inventory.backdrops.push(
      ...opts.extensionHost.activeAppearanceBackdrops().filter((b) => !runtimeBackdropIds.has(b.id)),
    );
    return inventory;
  });

  // 插件市场目录：预装外观包（主题包/皮肤包/背景包）的浏览与恢复安装入口。
  app.get("/plugins/marketplace", async () => {
    return listPluginMarketplace(db, opts);
  });

  app.post<{ Params: { id: string } }>("/plugins/marketplace/:id/install", async (req, reply) => {
    try {
      return installPluginFromMarketplace(db, req.params.id ?? "", opts);
    } catch (err) {
      const status = (err as { statusCode?: unknown })?.statusCode;
      if (typeof status === "number" && status >= 400 && status < 600) {
        return ctx.sendHttpError(reply, status, (err as Error).message);
      }
      throw err;
    }
  });

  // 插件背景资源服务：只服务（启用插件的）背景贡献声明过的资源路径，
  // 严格受限在插件目录内，扩展名白名单 + 大小上限 + SVG 消毒在服务时再核一遍。
  app.get<{ Params: { id: string; "*": string } }>(
    "/plugins/:id/assets/*",
    async (req, reply) => {
      const pluginId = req.params.id ?? "";
      let asset = (req.params["*"] ?? "").trim();
      try {
        asset = decodeURIComponent(asset);
      } catch {
        return ctx.sendHttpError(reply, 400, "asset 路径不是合法的编码路径");
      }
      if (!pluginId || !asset) {
        return ctx.sendHttpError(reply, 400, "plugin id 与 asset 路径不能为空");
      }
      const found = findDiscoveredPlugin(db, pluginId, opts);
      if (!found) {
        return ctx.sendHttpError(reply, 404, `plugin not found: ${pluginId}`);
      }
      const manifestAssets = new Set(
        (found.manifest?.contributes?.backdrops ?? []).map((b) => b.asset),
      );
      const runtimeAssets = new Set(
        opts.extensionHost ? opts.extensionHost.activeAppearanceBackdropAssets(pluginId) : [],
      );
      if (!manifestAssets.has(asset) && !runtimeAssets.has(asset)) {
        return ctx.sendHttpError(reply, 404, `背景资源未在插件背景贡献中声明：${asset}`);
      }
      if (!found.entry.enabled || !found.entry.valid) {
        return ctx.sendHttpError(reply, 403, `插件未启用或清单无效：${pluginId}`);
      }
      const confined = resolveConfinedBackdropAsset(found.entry.dir, asset);
      if (!confined.path) {
        const message = confined.issues.map((i) => i.message).join("；");
        return ctx.sendHttpError(reply, 400, message || "背景资源无法安全解析");
      }
      let content: Buffer;
      try {
        content = readFileSync(confined.path);
      } catch {
        return ctx.sendHttpError(reply, 404, `背景资源读取失败：${asset}`);
      }
      reply.header("content-type", confined.mime);
      reply.header("content-length", String(content.length));
      reply.header("X-Content-Type-Options", "nosniff");
      reply.header("Content-Security-Policy", "sandbox");
      reply.header("Content-Disposition", "inline");
      reply.header("Cache-Control", "public, max-age=31536000, immutable");
      reply.send(content);
    },
  );

  app.post("/plugins/rescan", async () => {
    return listPluginInventory(db, opts);
  });

  app.get("/plugins/commands", async () => {
    return { commands: listPluginCommands(db, opts) };
  });

  app.post<{
    Params: { id: string; name: string };
    Body: PluginCommandRunRequest;
  }>("/plugins/:id/commands/:name/run", async (req, reply) => {
    const pluginId = req.params.id ?? "";
    const commandName = (req.params.name ?? "").trim();
    if (!commandName) return ctx.sendHttpError(reply, 400, "command name is required");
    if (!opts.extensionHost) {
      return ctx.sendHttpError(reply, 503, "扩展宿主未初始化，无法执行插件命令");
    }
    const found = findDiscoveredPlugin(db, pluginId, opts);
    if (!found) return ctx.sendHttpError(reply, 404, `plugin not found: ${pluginId}`);
    const command = found.manifest?.contributes?.commands?.find((c) => c.name === commandName);
    if (!command) {
      return ctx.sendHttpError(reply, 404, `command not found: ${pluginId}/${commandName}`);
    }
    if (!found.entry.enabled || !found.entry.valid) {
      return ctx.sendHttpError(reply, 403, `插件未启用或清单无效：${pluginId}`);
    }

    const body = req.body ?? ({} as PluginCommandRunRequest);
    const args = typeof body.args === "string" ? body.args : "";
    const threadId =
      typeof body.thread_id === "string" && body.thread_id.trim() ? body.thread_id.trim() : null;
    const workdir = threadId ? getThread(db, threadId)?.workdir ?? null : null;

    const base = { plugin_id: pluginId, command: commandName };
    try {
      const result = await opts.extensionHost.invokeCommand(pluginId, commandName, args, {
        workdir,
        threadId,
      });
      const res: PluginCommandRunResponse = {
        ...base,
        mode: "handler",
        ok: !(typeof result?.error === "string" && result.error),
        output: result?.output ?? null,
        message: typeof result?.message === "string" ? result.message : (result?.error ?? null),
      };
      return res;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (/COMMAND_NOT_FOUND/.test(message) && command.toolName) {
        const registry = opts.toolRegistry ?? getToolRegistry();
        if (!registry) return ctx.sendHttpError(reply, 503, "工具注册表未初始化");
        const trimmed = args.trim();
        let input: Record<string, unknown> = {};
        if (trimmed) {
          try {
            const parsed = JSON.parse(trimmed) as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              input = parsed as Record<string, unknown>;
            } else {
              input = { args: trimmed };
            }
          } catch {
            input = { args: trimmed };
          }
        }
        const toolRes = await registry.invoke(command.toolName, input, {
          callerKind: "command",
          threadId,
        });
        const res: PluginCommandRunResponse = {
          ...base,
          mode: "tool",
          ok: toolRes.status === "succeeded",
          output: toolRes.output,
          message:
            toolRes.status === "succeeded"
              ? toolRes.output_summary
              : `${toolRes.error_code ?? "TOOL_FAILED"}: ${toolRes.error_message ?? toolRes.status}`,
        };
        return res;
      }
      if (/PLUGIN_NOT_ACTIVE/.test(message)) {
        return ctx.sendHttpError(reply, 409, message);
      }
      const status = (err as { statusCode?: unknown })?.statusCode;
      if (typeof status === "number" && status >= 400 && status < 600) {
        return ctx.sendHttpError(reply, status, message);
      }
      const res: PluginCommandRunResponse = {
        ...base,
        mode: "handler",
        ok: false,
        output: null,
        message,
      };
      return res;
    }
  });

  app.get("/plugins/views", async () => {
    return { views: listPluginViews(db, opts) };
  });

  app.get<{ Params: { id: string; viewId: string }; Querystring: { workdir?: string } }>(
    "/plugins/:id/views/:viewId/render",
    async (req, reply) => {
      const pluginId = req.params.id ?? "";
      const viewId = (req.params.viewId ?? "").trim();
      if (!viewId) return ctx.sendHttpError(reply, 400, "view id is required");
      if (!opts.extensionHost) {
        return ctx.sendHttpError(reply, 503, "扩展宿主未初始化，无法渲染插件视图");
      }
      const found = findDiscoveredPlugin(db, pluginId, opts);
      if (!found) return ctx.sendHttpError(reply, 404, `plugin not found: ${pluginId}`);
      const view = found.manifest?.contributes?.views?.find((v) => v.id === viewId);
      if (!view) return ctx.sendHttpError(reply, 404, `view not found: ${pluginId}/${viewId}`);
      if (view.renderer !== "declarative") {
        return ctx.sendHttpError(reply, 400, `视图 ${viewId} 不是 declarative 渲染器`);
      }
      if (!found.entry.enabled || !found.entry.valid) {
        return ctx.sendHttpError(reply, 403, `插件未启用或清单无效：${pluginId}`);
      }
      const workdir = req.query.workdir?.trim() ? req.query.workdir.trim() : null;
      try {
        const model = await opts.extensionHost.renderView(pluginId, viewId, { workdir });
        return { plugin_id: pluginId, view_id: viewId, model };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (/PLUGIN_NOT_ACTIVE/.test(message)) {
          return ctx.sendHttpError(reply, 409, message);
        }
        const status = (err as { statusCode?: unknown })?.statusCode;
        if (typeof status === "number" && status >= 400 && status < 600) {
          return ctx.sendHttpError(reply, status, message);
        }
        throw err;
      }
    },
  );

  app.get<{ Params: { id: string; viewId: string } }>(
    "/plugins/:id/views/:viewId/asset",
    async (req, reply) => {
      const pluginId = req.params.id ?? "";
      const viewId = (req.params.viewId ?? "").trim();
      const found = findDiscoveredPlugin(db, pluginId, opts);
      if (!found) return ctx.sendHttpError(reply, 404, `plugin not found: ${pluginId}`);
      const view = found.manifest?.contributes?.views?.find((v) => v.id === viewId);
      if (!view) return ctx.sendHttpError(reply, 404, `view not found: ${pluginId}/${viewId}`);
      if (view.renderer !== "web-component") {
        return ctx.sendHttpError(reply, 400, `视图 ${viewId} 未声明 web-component 渲染器`);
      }
      if (!found.entry.enabled || !found.entry.valid) {
        return ctx.sendHttpError(reply, 403, `插件未启用或清单无效：${pluginId}`);
      }
      if (found.entry.trust_required && !found.entry.trusted) {
        return ctx.sendHttpError(reply, 403, `项目本地插件未通过工作区信任审批：${pluginId}`);
      }
      if (!view.uiFile) {
        return ctx.sendHttpError(reply, 400, `视图 ${viewId} 缺少 uiFile`);
      }
      const confined = resolveConfinedViewAsset(found.entry.dir, view.uiFile);
      if (!confined.path) {
        return ctx.sendHttpError(reply, 400, confined.error ?? "uiFile 无法安全解析");
      }
      let content: string;
      try {
        content = readFileSync(confined.path, "utf8");
      } catch {
        return ctx.sendHttpError(reply, 404, `uiFile 读取失败：${view.uiFile}`);
      }
      reply.header("content-type", "text/javascript; charset=utf-8");
      reply.header("cache-control", "no-store");
      return reply.send(content);
    },
  );

  app.post<{ Params: { id: string }; Body: TogglePluginRequest }>(
    "/plugins/:id/toggle",
    async (req, reply) => {
      const body = req.body ?? ({} as TogglePluginRequest);
      if (typeof body.enabled !== "boolean") {
        return ctx.sendHttpError(reply, 400, "enabled 必须是布尔值");
      }
      const result = togglePluginEnabled(db, req.params.id ?? "", body, opts);
      await syncPluginQuietly(result.plugin.id, "toggle");
      return result;
    },
  );

  app.post<{ Params: { id: string }; Body: TrustPluginRequest }>(
    "/plugins/:id/trust",
    async (req, reply) => {
      const body = req.body ?? ({} as TrustPluginRequest);
      if (typeof body.trusted !== "boolean") {
        return ctx.sendHttpError(reply, 400, "trusted 必须是布尔值");
      }
      const result = trustPlugin(db, req.params.id ?? "", body, opts);
      await syncPluginQuietly(result.plugin.id, "trust");
      return result;
    },
  );

  app.post<{ Params: { id: string } }>("/plugins/:id/reload", async (req, reply) => {
    if (!opts.extensionHost) {
      return ctx.sendHttpError(reply, 503, "扩展宿主未初始化，无法热重载");
    }
    try {
      const { reloaded, registered_tools } = await opts.extensionHost.reloadPlugin(req.params.id ?? "");
      const found = findDiscoveredPlugin(db, req.params.id ?? "", opts);
      return { plugin: found?.entry ?? null, reloaded, registered_tools };
    } catch (err) {
      const status = (err as { statusCode?: unknown })?.statusCode;
      if (typeof status === "number" && status >= 400 && status < 600) {
        return ctx.sendHttpError(reply, status, (err as Error).message);
      }
      throw err;
    }
  });

  app.get<{ Params: { id: string } }>("/plugins/:id/settings", async (req, reply) => {
    const found = findDiscoveredPlugin(db, req.params.id ?? "", opts);
    if (!found) return ctx.sendHttpError(reply, 404, `plugin not found: ${req.params.id}`);
    if (!opts.secrets) return ctx.sendHttpError(reply, 503, "插件设置存储未初始化");
    return opts.secrets.listSettingsView(
      db,
      found.entry.id,
      found.manifest?.contributes?.settings ?? [],
      found.entry.scope,
    );
  });

  app.put<{ Params: { id: string }; Body: UpdatePluginSettingsRequest }>(
    "/plugins/:id/settings",
    async (req, reply) => {
      const pluginId = req.params.id ?? "";
      const found = findDiscoveredPlugin(db, pluginId, opts);
      if (!found) return ctx.sendHttpError(reply, 404, `plugin not found: ${pluginId}`);
      if (!opts.secrets) return ctx.sendHttpError(reply, 503, "插件设置存储未初始化");
      const defs = found.manifest?.contributes?.settings ?? [];
      const body = req.body ?? ({} as UpdatePluginSettingsRequest);
      const result = opts.secrets.updateSettings(db, pluginId, defs, body.values ?? {}, found.entry.scope);
      publishLiveEvent({
        type: "plugin.updated",
        payload: { plugin_id: pluginId, action: "settings_updated" },
      });
      return result;
    },
  );

  app.post<{ Body: CreatePluginThemeRequest }>("/plugins/themes/create", async (req) => {
    return createThemePlugin(db, req.body ?? ({} as CreatePluginThemeRequest), opts);
  });

  app.put<{ Params: { id: string }; Body: UpdatePluginThemeRequest }>(
    "/plugins/:id/theme",
    async (req) => {
      return updatePluginTheme(db, req.params.id ?? "", req.body ?? ({} as UpdatePluginThemeRequest), opts);
    },
  );

  app.delete<{ Params: { id: string }; Querystring: { scope?: string; project_id?: string } }>(
    "/plugins/:id",
    async (req) => {
      const pluginId = req.params.id ?? "";
      const selection: { scope?: string; project_id?: number } = {};
      if (req.query?.scope) selection.scope = req.query.scope;
      if (req.query?.project_id !== undefined && req.query.project_id !== "") {
        selection.project_id = /^\d+$/.test(req.query.project_id)
          ? Number(req.query.project_id)
          : Number.NaN;
      }

      const target = resolvePluginForAction(db, pluginId, opts, selection, "delete");

      const active = opts.extensionHost ? opts.extensionHost.activePluginSlot(pluginId) : null;
      const activeIsTarget =
        active !== null &&
        active.scope === target.scope &&
        (active.projectId ?? null) === (target.projectId ?? null);
      if (opts.extensionHost && activeIsTarget) {
        await opts.extensionHost.deactivatePlugin(pluginId);
      }

      let result: { deleted: string };
      try {
        result = deletePlugin(db, pluginId, opts, selection);
      } catch (err) {
        await syncPluginQuietly(pluginId, "failure");
        throw err;
      }

      await syncPluginQuietly(pluginId, "delete");
      return result;
    },
  );
}
