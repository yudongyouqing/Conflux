/**
 * Git branch name rules for the custom Worktree branch input.
 *
 * This file mirrors `normalizeGitBranchName` / `validateGitBranchName` in
 * `apps/server/src/core/git-worktree.ts` rule-for-rule (verified against real
 * `git check-ref-format --branch`): frontend and backend must reject exactly
 * the same names so a value accepted here is accepted by the server, and vice
 * versa. Both sides also reject per-segment trailing dots — legal for git
 * refs, but Windows cannot create the ref directory, so `git worktree add`
 * would fail with raw English stderr. Change both copies together.
 */

const MAX_CUSTOM_BRANCH_NAME_LENGTH = 120;

/** Trim and collapse whitespace to hyphens — identical to the server-side normalization. */
export function normalizeGitBranchName(raw: string): string {
  return raw.trim().replace(/\s+/g, "-");
}

/** Returns null when the name is valid; otherwise a short user-facing reason. */
export function validateGitBranchName(raw: string): string | null {
  const name = normalizeGitBranchName(raw);
  if (!name) return "分支名不能为空";
  if (name.length > MAX_CUSTOM_BRANCH_NAME_LENGTH)
    return `分支名最长 ${MAX_CUSTOM_BRANCH_NAME_LENGTH} 个字符`;
  if (name.startsWith("-")) return "分支名不能以 - 开头";
  if (name === "@") return "@ 不能单独用作分支名";
  if (name === "HEAD") return "HEAD 是 Git 保留名，不能用作分支名";
  if (name.startsWith("refs/")) return "分支名无需 refs/ 前缀，直接输入名称即可";
  if (name.startsWith("/") || name.endsWith("/") || name.includes("//"))
    return "分支名不能以 / 开头或结尾，也不能包含 //";
  if (name.includes("..")) return "分支名不能包含连续的 ..";
  if (name.endsWith(".")) return "分支名不能以 . 结尾";
  if (name.includes("@{")) return "分支名不能包含 @{";
  for (const ch of name) {
    const code = ch.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f || "~^:?*[\\".includes(ch)) {
      return "分支名不能包含 ~ ^ : ? * [ \\ 或控制字符";
    }
  }
  for (const segment of name.split("/")) {
    if (segment.startsWith(".")) return "分支名的每一段都不能以 . 开头";
    if (segment.endsWith(".")) return "分支名的每一段都不能以 . 结尾";
    if (segment.endsWith(".lock")) return "分支名的每一段都不能以 .lock 结尾";
  }
  return null;
}
