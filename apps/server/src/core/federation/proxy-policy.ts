import { remoteThreadId } from "./types.js";

const GET_EXACT_SUBPATHS = new Set([
  "",
  "/events",
  "/files",
  "/fs/tree",
  "/fs/read",
  "/git/status",
  "/git/diff",
  "/git/pulls",
  "/git/prs",
  "/git/pr-detail",
  "/context-usage",
  "/account",
  "/auth",
  "/goal",
  "/output-styles",
  "/commands",
  "/preview/detect",
  "/agents",
  "/subagents",
  "/tasks",
  "/tasks/background",
  "/mcp-servers",
  "/mcp/servers",
  "/mcp/resources",
  "/skills",
  "/runtime-skills",
  "/hooks",
]);

const POST_EXACT_SUBPATHS = new Set([
  "/prompt",
  "/attachments",
  "/interrupt",
  "/resume",
  "/model",
  "/approval-mode",
  "/call-mode",
  "/name",
  "/tag",
  "/archive",
  "/thinking",
  "/output-styles/reload",
  "/commands/execute",
  "/compact",
  "/fork",
  "/revert",
  "/rewind-files",
  "/side-question",
  "/git/stage",
  "/git/stage-hunk",
  "/git/revert-hunk",
  "/git/revert-file",
  "/git/commit",
  "/git/push",
  "/git/merge",
  "/git/pr",
  "/git/pr/merge",
  "/worktree/cleanup",
  "/terminal/exec",
  "/review",
]);

const PUT_EXACT_SUBPATHS = new Set(["/preview"]);

/**
 * Proxy operations that run a caller-supplied shell command directly on this
 * host (`/terminal/exec` is the only one; other mutations are agent-mediated
 * behind their own approval flow or Git-scoped). Served only when this peer
 * configured a non-empty `federation_secret`: the local UI reaches them
 * directly through `/threads/:id/*`, so refusing them over the federation
 * proxy closes unauthenticated remote shell execution on this path. The
 * regular local API keeps its documented trust-the-LAN model under 0.0.0.0.
 */
const SECRET_REQUIRED_POST_SUBPATHS = new Set(["/terminal/exec"]);

const SINGLE_ATTACHMENT_RE = /^\/attachments\/[A-Za-z0-9._-]+$/;
const APPROVAL_ID_RE = /^\/approvals\/\d+$/;
const ELICITATION_ID_RE = /^\/elicitations\/[A-Za-z0-9._-]+$/;

export interface RemoteProxyPolicyVerdict {
  allowed: boolean;
  reason?: string;
}

/**
 * Strict allowlist for proxying `/threads/remote::<node>::<id><subPath>` across
 * federation peers. Blocks path traversal, arbitrary server routes, and
 * host-local desktop actions such as popping open a GUI terminal window on the
 * remote machine.
 */
export function isAllowedRemoteThreadSubpath(
  method: string,
  rawSubPath: string,
): RemoteProxyPolicyVerdict {
  const upper = method.toUpperCase();
  const subPath = rawSubPath.replace(/\/+$/, "");

  if (
    subPath.includes("..") ||
    subPath.includes("\\") ||
    /%2e/i.test(subPath) ||
    /%2f/i.test(subPath) ||
    /%5c/i.test(subPath)
  ) {
    return { allowed: false, reason: "非法的远程会话路径" };
  }

  if (subPath === "/terminal/open-system") {
    return {
      allowed: false,
      reason: "远程会话不支持在对方电脑打开系统终端窗口",
    };
  }

  if (upper === "GET") {
    if (GET_EXACT_SUBPATHS.has(subPath) || SINGLE_ATTACHMENT_RE.test(subPath)) {
      return { allowed: true };
    }
    return { allowed: false, reason: `远程会话暂不支持 GET ${subPath || "/"}` };
  }

  if (upper === "POST") {
    if (
      POST_EXACT_SUBPATHS.has(subPath) ||
      APPROVAL_ID_RE.test(subPath) ||
      ELICITATION_ID_RE.test(subPath)
    ) {
      return { allowed: true };
    }
    return { allowed: false, reason: `远程会话暂不支持 POST ${subPath || "/"}` };
  }

  if (upper === "PUT") {
    if (PUT_EXACT_SUBPATHS.has(subPath)) {
      return { allowed: true };
    }
    return { allowed: false, reason: `远程会话暂不支持 PUT ${subPath || "/"}` };
  }

  if (upper === "DELETE") {
    if (subPath === "" || SINGLE_ATTACHMENT_RE.test(subPath)) {
      return { allowed: true };
    }
    return { allowed: false, reason: `远程会话暂不支持 DELETE ${subPath || "/"}` };
  }

  return { allowed: false, reason: `远程会话不支持方法 ${upper}` };
}

/**
 * Whether this proxy operation is high-risk enough to require a non-empty
 * `federation_secret` on the serving peer before it may execute. Normalized
 * exactly like the allowlist above so the two verdicts can never disagree on
 * the same request.
 */
export function requiresFederationSecret(method: string, rawSubPath: string): boolean {
  if (method.toUpperCase() !== "POST") return false;
  return SECRET_REQUIRED_POST_SUBPATHS.has(rawSubPath.replace(/\/+$/, ""));
}

function rewriteAttachmentUrl(url: string, rawThreadId: string, namespacedId: string): string {
  const rawPrefix = `/threads/${rawThreadId}/attachments/`;
  const encPrefix = `/threads/${encodeURIComponent(rawThreadId)}/attachments/`;
  const targetPrefix = `/threads/${encodeURIComponent(namespacedId)}/attachments/`;
  if (url.startsWith(rawPrefix)) {
    return `${targetPrefix}${url.slice(rawPrefix.length)}`;
  }
  if (url.startsWith(encPrefix)) {
    return `${targetPrefix}${url.slice(encPrefix.length)}`;
  }
  return url;
}

function looksLikeThreadObject(obj: Record<string, unknown>, rawThreadId: string): boolean {
  return (
    obj.id === rawThreadId &&
    typeof obj.runtime === "string" &&
    typeof obj.state === "string" &&
    typeof obj.workdir === "string"
  );
}

/**
 * Rewrites raw remote thread IDs and attachment URLs in JSON payloads back into
 * the local `remote::<nodeId>::<rawThreadId>` namespace so the web workbench
 * routes every follow-up call cleanly through the local server proxy.
 */
export function rewriteRemoteThreadPayload(
  value: unknown,
  nodeId: string,
  rawThreadId: string,
  hostname: string,
  depth = 0,
): unknown {
  if (depth > 8 || value === null || typeof value !== "object") {
    return value;
  }
  const namespacedId = remoteThreadId(nodeId, rawThreadId);
  if (Array.isArray(value)) {
    return value.map((item) =>
      rewriteRemoteThreadPayload(item, nodeId, rawThreadId, hostname, depth + 1),
    );
  }
  const rec = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (k === "thread_id" && v === rawThreadId) {
      out[k] = namespacedId;
    } else if (k === "url" && typeof v === "string") {
      out[k] = rewriteAttachmentUrl(v, rawThreadId, namespacedId);
    } else {
      out[k] = rewriteRemoteThreadPayload(v, nodeId, rawThreadId, hostname, depth + 1);
    }
  }
  if (looksLikeThreadObject(rec, rawThreadId)) {
    out.id = namespacedId;
    out.remote_node_id = nodeId;
    out.remote_thread_id = rawThreadId;
    if (!out.host) out.host = hostname;
  }
  return out;
}
