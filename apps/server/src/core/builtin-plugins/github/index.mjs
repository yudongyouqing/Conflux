/**
 * Reference executable plugin: GitHub PR tools (`github.list_prs` read +
 * `github.comment_pr` write) authored against @conflux/plugin-sdk, plus the
 * `github-pr` command, the `github.prs` declarative view, and a read-only
 * `tool.executed` hook subscription.
 *
 * This file is shipped pre-bundled (standard ESM, no transpile step) and is
 * loaded by the Conflux Extension Host worker. All privileged capabilities —
 * network fetch, secrets, git remote discovery — go through the
 * host-mediated PluginContext so manifest permissions stay enforceable.
 */
import { definePlugin } from "@conflux/plugin-sdk";

const GITHUB_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/;

function validateSegment(value, label) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || !GITHUB_SEGMENT_RE.test(trimmed)) {
    throw new Error(`${label} 包含非法字符（仅允许字母、数字、._-，且不能为 . 或 ..）`);
  }
  return encodeURIComponent(trimmed);
}

function parseOwnerRepoPair(raw) {
  const parts = String(raw ?? "").trim().split("/");
  if (parts.length !== 2) return null;
  const owner = validateSegment(parts[0], "owner");
  const repo = validateSegment(parts[1], "repo");
  return `${owner}/${repo}`;
}

/** Resolve owner/repo: explicit input > plugin setting > workspace origin remote. */
async function resolveOwnerRepo(input, ctx, workdir) {
  const hasOwner = typeof input.owner === "string" && input.owner.trim() !== "";
  const hasRepo = typeof input.repo === "string" && input.repo.trim() !== "";
  if (hasOwner || hasRepo) {
    if (!hasOwner || !hasRepo) {
      throw new Error("owner 和 repo 必须同时提供");
    }
    const owner = validateSegment(input.owner, "owner");
    const repo = validateSegment(input.repo, "repo");
    return `${owner}/${repo}`;
  }
  const fallback = await ctx.settings.get("defaultOwnerRepo");
  if (typeof fallback === "string" && fallback.trim()) {
    const parsed = parseOwnerRepoPair(fallback);
    if (parsed) return parsed;
  }
  const fromRemote = await ctx.workspace.getGitRemoteRepo(workdir);
  if (fromRemote) {
    const parsed = parseOwnerRepoPair(fromRemote);
    if (parsed) return parsed;
  }
  throw new Error("无法确定目标仓库：请传入 owner/repo，或配置 defaultOwnerRepo，或在 git 工作区内调用");
}

/** Shared PR fetch used by the tool, the command, and the declarative view. */
async function fetchPulls(input, ctx, workdir) {
  const base = await resolveApiBase(ctx);
  const target = await resolveOwnerRepo(input, ctx, workdir);
  const state = input.state === "closed" || input.state === "all" ? input.state : "open";
  const limit = typeof input.limit === "number" ? Math.min(Math.max(1, input.limit), 100) : 20;
  const query = new URLSearchParams({ state, per_page: String(limit) });
  const res = await ctx.http.fetch(`${base}/repos/${target}/pulls?${query.toString()}`, {
    headers: await authHeaders(ctx),
  });
  if (!res.ok) {
    return { error: `GitHub API ${res.status}：${res.bodyText.slice(0, 300)}` };
  }
  let pulls;
  try {
    pulls = JSON.parse(res.bodyText);
  } catch {
    return { error: "GitHub API 返回了无法解析的响应体" };
  }
  if (!Array.isArray(pulls)) return { error: "GitHub API 返回了非数组的 PR 列表" };
  return { repository: target, state, count: pulls.length, pulls: pulls.map(summarizePull) };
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
  async activate(ctx) {
    ctx.log.info("github plugin activated (tools + command + view + hooks)");

    // `/github-pr` slash & palette command: raw args may carry `owner/repo`.
    ctx.commands.register("github-pr", async (args) => {
      const input = {};
      const trimmed = typeof args === "string" ? args.trim() : "";
      if (/^[\w.-]+\/[\w.-]+$/.test(trimmed)) {
        const [owner, repo] = trimmed.split("/");
        input.owner = owner;
        input.repo = repo;
      }
      const result = await fetchPulls(input, ctx);
      if (result.error) return { error: result.error };
      const lines = result.pulls
        .map((pr) => `#${pr.number} ${pr.title}${pr.draft ? "（草稿）" : ""}`)
        .join("\n");
      return {
        message: `${result.repository} 共 ${result.count} 条 ${result.state} PR${lines ? `：\n${lines}` : ""}`,
        output: result,
      };
    });

    // `github.prs` declarative view: zero-JS model rendered natively by Conflux.
    ctx.views.register("github.prs", async ({ workdir }) => {
      const result = await fetchPulls({}, ctx, workdir);
      if (result.error) {
        return {
          title: "GitHub Pull Requests",
          sections: [{ type: "empty", message: `GitHub 视图加载失败：${result.error}` }],
        };
      }
      const sections = [
        {
          type: "kv",
          title: "仓库",
          entries: [
            { key: "仓库", value: result.repository },
            { key: "状态过滤", value: result.state },
            { key: "PR 数量", value: String(result.count) },
          ],
        },
      ];
      if (result.pulls.length === 0) {
        sections.push({ type: "empty", message: "当前仓库没有匹配的 Pull Requests" });
      } else {
        sections.push({
          type: "list",
          title: "Pull Requests",
          items: result.pulls.map((pr) => ({
            label: `#${pr.number} ${pr.title}`,
            description: `${pr.user ?? "未知作者"} · ${pr.head ?? "?"} → ${pr.base ?? "?"}`,
            ...(pr.draft ? { badge: "草稿" } : {}),
            ...(pr.url ? { href: pr.url } : {}),
          })),
        });
      }
      return {
        title: "GitHub Pull Requests",
        subtitle: `${result.repository} · ${result.count} 条 ${result.state} PR`,
        sections,
        actions: [{ id: "refresh", label: "刷新", command: "github-pr" }],
      };
    });

    // Read-only hook: log tool executions routed through the Conflux gateway.
    ctx.hooks.on("tool.executed", (hook) => {
      const p = hook.payload ?? {};
      ctx.log.debug(`hook tool.executed: ${p.tool_name ?? "unknown"} -> ${p.status ?? "?"}`);
    });
  },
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
        const result = await fetchPulls(input, ctx);
        if (result.error) return { error: result.error };
        return {
          output: {
            repository: result.repository,
            state: result.state,
            count: result.count,
            pulls: result.pulls,
          },
          textSummary: `${result.repository} 共 ${result.count} 条 ${result.state} PR`,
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
        if (typeof input.number !== "number" || !Number.isSafeInteger(input.number) || input.number < 1) {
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
