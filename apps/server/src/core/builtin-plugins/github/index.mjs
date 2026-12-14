/**
 * Reference executable plugin: GitHub PR tools (`github.list_prs` read +
 * `github.comment_pr` write) authored against @conflux/plugin-sdk.
 *
 * This file is shipped pre-bundled (standard ESM, no transpile step) and is
 * loaded by the Conflux Extension Host worker. All privileged capabilities —
 * network fetch, secrets, git remote discovery — go through the
 * host-mediated PluginContext so manifest permissions stay enforceable.
 */
import { definePlugin } from "@conflux/plugin-sdk";

/** Resolve owner/repo: explicit input > plugin setting > workspace origin remote. */
async function resolveOwnerRepo(input, ctx) {
  if (typeof input.owner === "string" && input.owner.trim() && typeof input.repo === "string" && input.repo.trim()) {
    return `${input.owner.trim()}/${input.repo.trim()}`;
  }
  const fallback = await ctx.settings.get("defaultOwnerRepo");
  if (typeof fallback === "string" && /^[\w.-]+\/[\w.-]+$/.test(fallback.trim())) {
    return fallback.trim();
  }
  const fromRemote = await ctx.workspace.getGitRemoteRepo();
  if (fromRemote) return fromRemote;
  throw new Error("无法确定目标仓库：请传入 owner/repo，或配置 defaultOwnerRepo，或在 git 工作区内调用");
}

async function resolveApiBase(ctx) {
  const base = await ctx.settings.get("apiBaseUrl");
  return typeof base === "string" && base.trim() ? base.trim().replace(/\/+$/, "") : "https://api.github.com";
}

async function authHeaders(ctx) {
  const token = await ctx.secrets.get("token");
  const headers = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
  };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}

function summarizePull(pr) {
  return {
    number: pr.number,
    title: pr.title,
    state: pr.state,
    draft: pr.draft === true,
    user: typeof pr.user?.login === "string" ? pr.user.login : null,
    head: typeof pr.head?.ref === "string" ? pr.head.ref : null,
    base: typeof pr.base?.ref === "string" ? pr.base.ref : null,
    url: typeof pr.html_url === "string" ? pr.html_url : null,
    updated_at: typeof pr.updated_at === "string" ? pr.updated_at : null,
  };
}

export default definePlugin({
  id: "conflux.github",
  name: "GitHub 工具",
  version: "1.0.0",
  description: "列出 PR 并发表 PR 评论，经由 Conflux 审批/审计管道，可暴露给 MCP。",
  permissions: ["network:https://api.github.com", "secrets:read", "workspace:git-remote"],
  tools: [
    {
      name: "github.list_prs",
      title: "列出 GitHub Pull Requests",
      description: "列出仓库的 Pull Requests（只读）。",
      riskLevel: "read",
      exposeToMcp: true,
      inputSchema: {
        type: "object",
        properties: {
          owner: { type: "string", maxLength: 100 },
          repo: { type: "string", maxLength: 100 },
          state: { enum: ["open", "closed", "all"] },
          limit: { type: "integer", minimum: 1, maximum: 100 },
        },
        additionalProperties: false,
      },
      async handler(input, ctx) {
        const base = await resolveApiBase(ctx);
        const target = await resolveOwnerRepo(input, ctx);
        const state = input.state === "closed" || input.state === "all" ? input.state : "open";
        const limit = typeof input.limit === "number" ? Math.min(Math.max(1, input.limit), 100) : 20;
        const query = new URLSearchParams({ state, per_page: String(limit) });
        const res = await ctx.http.fetch(`${base}/repos/${target}/pulls?${query.toString()}`, {
          headers: await authHeaders(ctx),
        });
        if (!res.ok) {
          return {
            error: `GitHub API ${res.status}：${res.bodyText.slice(0, 300)}`,
          };
        }
        let pulls;
        try {
          pulls = JSON.parse(res.bodyText);
        } catch {
          return { error: "GitHub API 返回了无法解析的响应体" };
        }
        if (!Array.isArray(pulls)) return { error: "GitHub API 返回了非数组的 PR 列表" };
        const items = pulls.map(summarizePull);
        return {
          output: { repository: target, state, count: items.length, pulls: items },
          textSummary: `${target} 共 ${items.length} 条 ${state} PR`,
        };
      },
    },
    {
      name: "github.comment_pr",
      title: "评论 GitHub Pull Request",
      description: "在指定 PR 下发表一条评论（写入级，需审批）。",
      riskLevel: "write",
      exposeToMcp: true,
      inputSchema: {
        type: "object",
        required: ["number", "body"],
        properties: {
          owner: { type: "string", maxLength: 100 },
          repo: { type: "string", maxLength: 100 },
          number: { type: "integer", minimum: 1 },
          body: { type: "string", minLength: 1, maxLength: 60000 },
        },
        additionalProperties: false,
      },
      async handler(input, ctx) {
        if (typeof input.number !== "number" || !Number.isInteger(input.number) || input.number < 1) {
          return { error: "number 必须是正整数 PR 编号" };
        }
        if (typeof input.body !== "string" || !input.body.trim()) {
          return { error: "body 必须是非空评论内容" };
        }
        const base = await resolveApiBase(ctx);
        const target = await resolveOwnerRepo(input, ctx);
        const res = await ctx.http.fetch(`${base}/repos/${target}/issues/${input.number}/comments`, {
          method: "POST",
          headers: {
            ...(await authHeaders(ctx)),
            "content-type": "application/json",
          },
          body: JSON.stringify({ body: input.body }),
        });
        if (!res.ok) {
          return { error: `GitHub API ${res.status}：${res.bodyText.slice(0, 300)}` };
        }
        let created;
        try {
          created = JSON.parse(res.bodyText);
        } catch {
          created = null;
        }
        const url = typeof created?.html_url === "string" ? created.html_url : null;
        return {
          output: { repository: target, number: input.number, comment_url: url },
          textSummary: `已在 ${target}#${input.number} 发表评论`,
        };
      },
    },
  ],
});
