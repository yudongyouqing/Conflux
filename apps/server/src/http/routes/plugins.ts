import type { FastifyInstance } from "fastify";
import type {
  CreatePluginThemeRequest,
  TogglePluginRequest,
  UpdatePluginThemeRequest,
} from "@conflux/shared";
import {
  createThemePlugin,
  deletePlugin,
  listPluginInventory,
  togglePluginEnabled,
  updatePluginTheme,
  type PluginManagerOptions,
} from "../../core/plugins.js";
import type { ServerContext } from "../context.js";

export function registerPluginRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  opts: PluginManagerOptions = {},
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
      return togglePluginEnabled(db, req.params.id ?? "", body, opts);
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
