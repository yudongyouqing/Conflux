import { resolve } from "node:path";
import type {
  AgentThread,
  RuntimeId,
  RuntimeSkillInfo,
  SkillAgent,
  SkillScope,
  SlashCommandItem,
  ThreadCommandsResponse,
} from "@conflux/shared";
import type { DB } from "./db.js";
import { listSkillInventory, type SkillManagerOptions } from "./skills.js";
import { listPluginCommands } from "./plugins.js";

export interface RuntimeReportedCommand {
  name: string;
  description?: string;
  argumentHint?: string;
}

export interface ListThreadCommandsOptions extends SkillManagerOptions {
  liveRuntimeCommands?: RuntimeReportedCommand[];
  liveRuntimeSkills?: RuntimeSkillInfo[];
}

function mapRuntimeSkillScope(scope: string | undefined): SkillScope {
  const normalized = (scope ?? "").trim().toLowerCase();
  if (normalized === "repo" || normalized === "project") return "project";
  return "global";
}

function normPath(p: string | null | undefined): string {
  if (!p) return "";
  const r = resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? r.toLowerCase() : r;
}

function runtimeBuiltins(runtime: RuntimeId): SlashCommandItem[] {
  if (runtime === "codex") {
    return [
      {
        name: "compact",
        description: "压缩当前 Codex 会话上下文（原生 RPC）",
        source: "runtime",
        native_rpc: true,
      },
      {
        name: "review",
        description: "触发 Codex 原生代码 Review（原生 RPC）",
        argument_hint: "[聚焦说明]",
        source: "runtime",
        native_rpc: true,
      },
      {
        name: "plan",
        description: "让 Agent 先制定实现计划再修改代码",
        argument_hint: "[任务描述]",
        source: "runtime",
      },
    ];
  }
  if (runtime === "claude") {
    return [
      {
        name: "compact",
        description: "压缩当前 Claude 对话上下文",
        argument_hint: "[保留重点]",
        source: "runtime",
      },
      {
        name: "review",
        description: "对当前分支或变更发起代码审查",
        argument_hint: "[范围]",
        source: "runtime",
      },
      {
        name: "plan",
        description: "先规划方案并在确认后执行",
        argument_hint: "[目标]",
        source: "runtime",
      },
      {
        name: "cost",
        description: "查看当前 Claude 会话 Token 与消耗",
        source: "runtime",
      },
    ];
  }
  return [
    {
      name: "plan",
      description: "先制定分步计划再动手",
      argument_hint: "[目标]",
      source: "runtime",
    },
  ];
}

const HOST_COMMANDS: SlashCommandItem[] = [
  {
    name: "export",
    description: "导出当前会话为 Markdown 交接文档并复制",
    source: "host",
  },
  {
    name: "fork",
    description: "原地接力：把上下文交给另一个模型/运行时继续",
    source: "host",
  },
  {
    name: "model",
    description: "切换当前托管线程的模型",
    argument_hint: "[model-id]",
    source: "host",
  },
  {
    name: "clear",
    description: "清空输入框或准备新会话上下文",
    source: "host",
  },
];

function runtimeToSkillAgent(runtime: RuntimeId): SkillAgent | null {
  if (runtime === "claude" || runtime === "codex" || runtime === "antigravity") {
    return runtime;
  }
  return null;
}

/**
 * Aggregate runtime-native commands, enabled local skills matching the thread's
 * runtime and project (reusing Skill Manager's inventory), commands contributed
 * by enabled executable plugins, and Conflux host commands.
 */
export function listThreadSlashCommands(
  db: DB,
  thread: Pick<AgentThread, "id" | "runtime" | "project_id" | "workdir">,
  opts: ListThreadCommandsOptions = {},
): ThreadCommandsResponse {
  const byName = new Map<string, SlashCommandItem>();
  const addCommand = (item: SlashCommandItem) => {
    const cleanName = item.name.replace(/^\/+/, "").trim();
    if (!cleanName) return;
    const key = cleanName.toLowerCase();
    if (!byName.has(key)) {
      byName.set(key, { ...item, name: cleanName });
    }
  };

  // 1. Live SDK-reported commands take highest priority for runtime parity.
  for (const live of opts.liveRuntimeCommands ?? []) {
    if (!live.name?.trim()) continue;
    addCommand({
      name: live.name,
      description: live.description?.trim() || "运行时原生命令",
      ...(live.argumentHint?.trim() ? { argument_hint: live.argumentHint.trim() } : {}),
      source: "runtime",
    });
  }

  // 2. Runtime built-ins
  for (const builtin of runtimeBuiltins(thread.runtime)) {
    addCommand(builtin);
  }

  // 3. Enabled local skills scoped to this thread's runtime + project (plus shared/global),
  // supplemented with live runtime-reported skills (e.g. Codex `skills/list`).
  const attachSkill = (item: {
    name: string;
    description: string;
    scope: SkillScope;
    skill_path: string;
  }) => {
    const cleanName = item.name.replace(/^\/+/, "").trim();
    const cleanPath = item.skill_path.trim();
    if (!cleanName || !cleanPath) return;
    const key = cleanName.toLowerCase();
    const existing = byName.get(key);
    if (!existing) {
      byName.set(key, {
        name: cleanName,
        description: item.description || "本机已启用 Skill",
        argument_hint: "[参数或说明]",
        source: "skill",
        scope: item.scope,
        skill_path: cleanPath,
      });
      return;
    }
    if (!existing.skill_path) {
      byName.set(key, { ...existing, skill_path: cleanPath });
    }
  };

  const disabledLiveSkills = new Set<string>();
  for (const liveSkill of opts.liveRuntimeSkills ?? []) {
    const name = liveSkill.name?.trim();
    if (!name) continue;
    if (liveSkill.enabled === false) {
      disabledLiveSkills.add(name.toLowerCase());
      continue;
    }
    if (!liveSkill.path?.trim()) continue;
    attachSkill({
      name,
      description: liveSkill.description?.trim() || "运行时已启用 Skill",
      scope: mapRuntimeSkillScope(liveSkill.scope),
      skill_path: liveSkill.path,
    });
  }

  const targetAgent = runtimeToSkillAgent(thread.runtime);
  const threadWorkdirKey = normPath(thread.workdir);
  const inventory = listSkillInventory(db, { homeDir: opts.homeDir });
  for (const entry of inventory.skills) {
    if (disabledLiveSkills.has(entry.skill_name.trim().toLowerCase())) continue;
    const matchingDeployments = entry.deployments.filter((d) => {
      if (!d.enabled) return false;
      const agentOk = d.agent === "shared" || (targetAgent !== null && d.agent === targetAgent);
      if (!agentOk) return false;
      if (d.scope === "global") return true;
      if (thread.project_id !== null && d.project_id === thread.project_id) return true;
      if (d.project_root && threadWorkdirKey && normPath(d.project_root) === threadWorkdirKey) {
        return true;
      }
      return false;
    });
    if (matchingDeployments.length === 0) continue;
    const preferred =
      matchingDeployments.find((d) => d.scope === "project") ?? matchingDeployments[0];
    attachSkill({
      name: entry.skill_name,
      description: entry.description || "本机已启用 Skill",
      scope: preferred.scope,
      skill_path: preferred.skill_file,
    });
  }

  // 4. Commands contributed by enabled executable plugins (`slashCommand !== false`).
  for (const pluginCommand of listPluginCommands(db, { homeDir: opts.homeDir })) {
    if (!pluginCommand.slash_command) continue;
    addCommand({
      name: pluginCommand.name,
      description: pluginCommand.description?.trim() || pluginCommand.title,
      ...(pluginCommand.argument_hint?.trim()
        ? { argument_hint: pluginCommand.argument_hint.trim() }
        : {}),
      source: "plugin",
      plugin_id: pluginCommand.plugin_id,
    });
  }

  // 5. Conflux host commands
  for (const hostCmd of HOST_COMMANDS) {
    addCommand(hostCmd);
  }

  return {
    thread_id: thread.id,
    runtime: thread.runtime,
    commands: Array.from(byName.values()),
  };
}
