import type { FastifyInstance } from "fastify";
import type {
  CreatePluginThemeRequest,
  TogglePluginRequest,
  TrustPluginRequest,
  UpdatePluginSettingsRequest,
  UpdatePluginThemeRequest,
} from "@conflux/shared";
import {
  createThemePlugin,
  deletePlugin,
  findDiscoveredPlugin,
  listPluginInventory,
  togglePluginEnabled,
  trustPlugin,
  updatePluginTheme,
  type PluginManagerOptions,
} from "../../core/plugins.js";
import type { ExtensionHost } from "../../core/extension-host.js";
import type { PluginSecretsStore } from "../../core/plugin-secrets.js";
import { publishLiveEvent } from "../../core/event-bus.js";
import type { ServerContext } from "../context.js";

export interface PluginRoutesOptions extends PluginManagerOptions {
  /** Owning server's Extension Host; absent in contexts that never run executable plugins. */
  extensionHost?: ExtensionHost | null;
  /** Owning server's encrypted settings store (required for /settings endpoints). */
  secrets?: PluginSecretsStore | null;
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
      if (body.trusted && opts.extensionHost) {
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
    return deletePlugin(db, req.params.id ?? "", opts);
  });
}
