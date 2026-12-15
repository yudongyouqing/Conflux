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
  listPluginCommands,
  listPluginInventory,
  listPluginViews,
  resolveConfinedViewAsset,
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
import type { ServerContext } from "../context.js";

export interface PluginRoutesOptions extends PluginManagerOptions {
  /** Owning server's Extension Host; absent in contexts that never run executable plugins. */
  extensionHost?: ExtensionHost | null;
  /** Owning server's encrypted settings store (required for /settings endpoints). */
  secrets?: PluginSecretsStore | null;
  /** Owning server's registry for toolName-bound command execution. */
  toolRegistry?: ToolRegistry | null;
}

export function registerPluginRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  opts: PluginRoutesOptions = {},
): void {
  const { db } = ctx;

  app.get("/plugins", async () => {
    return listPluginInventory(db, opts);
  });

  app.post("/plugins/rescan", async () => {
    return listPluginInventory(db, opts);
  });

  // ---- Plugin commands: aggregation + execution ----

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
      // No registered handler: fall back to the manifest-bound toolName.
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
      // Handler failures surface as an ok:false envelope so the palette can
      // show the plugin's error message instead of a transport error.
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

  // ---- Plugin views: aggregation, declarative render, web-component assets ----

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

  // Path-confined ESM asset serving for web-component views (trusted enabled plugins only).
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
      // Bring the Extension Host in line: activate on enable, deactivate on disable.
      if (opts.extensionHost) {
        await opts.extensionHost.syncPlugin(result.plugin.id);
      }
      return result;
    },
  );

  // Workspace trust approval for project-local executable plugins.
  app.post<{ Params: { id: string }; Body: TrustPluginRequest }>(
    "/plugins/:id/trust",
    async (req, reply) => {
      const body = req.body ?? ({} as TrustPluginRequest);
      if (typeof body.trusted !== "boolean") {
        return ctx.sendHttpError(reply, 400, "trusted 必须是布尔值");
      }
      const result = trustPlugin(db, req.params.id ?? "", body, opts);
      // Sync on BOTH trust grant and trust revocation so revoking trust
      // immediately deactivates the running plugin and unregisters its tools.
      if (opts.extensionHost) {
        await opts.extensionHost.syncPlugin(result.plugin.id);
      }
      return result;
    },
  );

  // Hot reload: deactivate, re-import the ESM entry with a cache buster, re-activate.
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

  // Masked settings view: secret values are never returned (configured/source only).
  app.get<{ Params: { id: string } }>("/plugins/:id/settings", async (req, reply) => {
    const found = findDiscoveredPlugin(db, req.params.id ?? "", opts);
    if (!found) return ctx.sendHttpError(reply, 404, `plugin not found: ${req.params.id}`);
    if (!opts.secrets) return ctx.sendHttpError(reply, 503, "插件设置存储未初始化");
    return opts.secrets.listSettingsView(db, found.entry.id, found.manifest?.contributes?.settings ?? []);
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
      const result = opts.secrets.updateSettings(db, pluginId, defs, body.values ?? {});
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

  app.delete<{ Params: { id: string } }>("/plugins/:id", async (req) => {
    const pluginId = req.params.id ?? "";
    if (opts.extensionHost) {
      await opts.extensionHost.deactivatePlugin(pluginId);
    }
    return deletePlugin(db, pluginId, opts);
  });
}
