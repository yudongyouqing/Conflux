import type { FastifyInstance } from "fastify";
import type { DeploySkillRequest, ToggleSkillRequest } from "@conflux/shared";
import {
  deleteSkillDeployment,
  deploySkillCopy,
  listSkillInventory,
  readSkillContent,
  toggleSkillDeployment,
  writeSkillContent,
  type SkillManagerOptions,
} from "../../core/skills.js";
import type { ServerContext } from "../context.js";

export function registerSkillRoutes(
  app: FastifyInstance,
  ctx: ServerContext,
  opts: SkillManagerOptions = {},
): void {
  const { db } = ctx;

  app.get("/skills", async () => {
    return listSkillInventory(db, opts);
  });

  app.get<{ Querystring: { path?: string } }>("/skills/content", async (req) => {
    return readSkillContent(db, req.query.path ?? "", opts);
  });

  app.put<{ Body: { skill_file?: string; content?: string } }>("/skills/content", async (req) => {
    const body = req.body ?? {};
    return writeSkillContent(db, body.skill_file ?? "", typeof body.content === "string" ? body.content : "", opts);
  });

  app.post<{ Body: DeploySkillRequest }>("/skills/deploy", async (req) => {
    return deploySkillCopy(db, req.body ?? ({} as DeploySkillRequest), opts);
  });

  app.post<{ Body: ToggleSkillRequest }>("/skills/toggle", async (req) => {
    return toggleSkillDeployment(db, req.body ?? ({} as ToggleSkillRequest), opts);
  });

  app.delete<{ Body: { skill_dir?: string } }>("/skills/deployment", async (req) => {
    return deleteSkillDeployment(db, req.body?.skill_dir ?? "", opts);
  });
}
