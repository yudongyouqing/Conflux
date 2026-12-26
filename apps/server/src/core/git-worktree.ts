import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  appendFileSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  GitActionResult,
  GitCommitResult,
  GitCreatePrResult,
  GitDiffResponse,
  GitFileChange,
  GitMergeResult,
  GitPushResult,
  GitReviewScope,
  GitStatusResponse,
  PrCheckItem,
  PrSummary,
  PrDetailResponse,
  PrMergeResult,
  PrReviewComment,
} from "@conflux/shared";
import { logger } from "../log.js";
import {
  classifyRealpath,
  isPathOutsideRoot,
  isRelativeEscape,
  isUnsafePathFragment,
} from "./path-confine.js";

const MAX_DIFF_CHARS = 120_000;
const MAX_UNTRACKED_PREVIEW_BYTES = 64 * 1024;
const WINDOWS_GIT_FALLBACK = "C:\\Program Files\\Git\\cmd\\git.exe";
const WINDOWS_GH_FALLBACK = "C:\\Program Files\\GitHub CLI\\gh.exe";

let cachedGitBin: string | null = null;
let cachedGhBin: string | null | undefined = undefined;

export function resolveGhBinary(override?: string | null): string | null {
  const explicit = override?.trim() || process.env.GH_PATH?.trim();
  // An explicit path that exists on disk wins without a subprocess probe.
  // When it does not exist, fall through to candidate discovery instead of
  // returning the dead path — a bare command name (e.g. "gh" on PATH) is
  // probed like any other candidate so PATH lookups keep working. Discovery
  // with an explicit value never reads the shared cache (writes still go
  // through), so a stale negative result can never starve the probe.
  if (explicit && existsSync(explicit)) return explicit;
  if (!explicit && cachedGhBin !== undefined) return cachedGhBin;
  const defaults =
    process.platform === "win32"
      ? ["gh", WINDOWS_GH_FALLBACK, "C:\\Program Files (x86)\\GitHub CLI\\gh.exe"]
      : ["gh"];
  const candidates = explicit ? [explicit, ...defaults.filter((c) => c !== explicit)] : defaults;
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
      cachedGhBin = bin;
      return cachedGhBin;
    } catch {
      // try next candidate
    }
  }
  cachedGhBin = null;
  return null;
}

/** Resolve a runnable git binary, supporting Windows hosts where git is not on PowerShell PATH. */
export function resolveGitBinary(): string {
  if (cachedGitBin) return cachedGitBin;
  const envPath = process.env.GIT_PATH?.trim();
  if (envPath && existsSync(envPath)) {
    cachedGitBin = envPath;
    return cachedGitBin;
  }
  const candidates =
    process.platform === "win32"
      ? ["git", WINDOWS_GIT_FALLBACK, "C:\\Program Files (x86)\\Git\\cmd\\git.exe"]
      : ["git"];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
      cachedGitBin = bin;
      return cachedGitBin;
    } catch {
      // try next candidate
    }
  }
  cachedGitBin = "git";
  return cachedGitBin;
}

interface SubprocessResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

/**
 * Async execFile with the exact semantics the old `execFileSync` calls had:
 * no shell, `windowsHide`, utf8 stdout/stderr, `timeout` (kill + error), and
 * `maxBuffer` enforcement. `input` (the stdin patch for `git apply`) is piped
 * through `child.stdin`; an EPIPE from a child that exits before reading is
 * swallowed on the stream so the exec callback's real exit error surfaces
 * instead of an unhandled stream error.
 */
function execFileP(
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs: number;
    maxBuffer: number;
    input?: string;
  },
): Promise<SubprocessResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        encoding: "utf8",
        windowsHide: true,
        timeout: opts.timeoutMs,
        maxBuffer: opts.maxBuffer,
        ...(opts.input !== undefined
          ? { stdio: ["pipe", "pipe", "pipe"] as const }
          : { stdio: ["ignore", "pipe", "pipe"] as const }),
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as { stdout?: string | Buffer; stderr?: string | Buffer };
          const out = typeof e.stdout === "string" ? e.stdout : (e.stdout?.toString("utf8") ?? stdout);
          const errOut =
            typeof e.stderr === "string" ? e.stderr : (e.stderr?.toString("utf8") ?? stderr);
          rejectPromise(
            Object.assign(err, { stdout: out, stderr: errOut }) as Error & {
              stdout: string;
              stderr: string;
            },
          );
          return;
        }
        resolvePromise({ ok: true, stdout, stderr });
      },
    );
    if (opts.input !== undefined && child.stdin) {
      // A fast-exiting child (bad patch) closes stdin before the write lands;
      // the exec callback still reports the nonzero exit, so the EPIPE is
      // expected — anything else gets logged, never silently discarded.
      child.stdin.on("error", (err) => {
        if ((err as NodeJS.ErrnoException).code !== "EPIPE") {
          logger.warn({ err, cmd }, "git stdin write failed; relying on exit status");
        }
      });
      child.stdin.end(opts.input);
    }
  });
}

async function runGit(
  cwd: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; allowFailure?: boolean; timeoutMs?: number; input?: string } = {},
): Promise<SubprocessResult> {
  const git = resolveGitBinary();
  try {
    return await execFileP(git, args, {
      cwd,
      env: opts.env,
      timeoutMs: opts.timeoutMs ?? 15_000,
      maxBuffer: 16 * 1024 * 1024,
      ...(opts.input !== undefined ? { input: opts.input } : {}),
    });
  } catch (err: unknown) {
    const e = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const stdout = typeof e.stdout === "string" ? e.stdout : (e.stdout?.toString("utf8") ?? "");
    const stderr =
      typeof e.stderr === "string" ? e.stderr : (e.stderr?.toString("utf8") ?? e.message ?? "");
    if (opts.allowFailure) return { ok: false, stdout, stderr };
    throw Object.assign(new Error(`git ${args[0]} failed: ${stderr.trim() || stdout.trim()}`), {
      statusCode: 400,
    });
  }
}

/** Normalize a filesystem path for consistent comparison (case-insensitive on Windows). */
export function normalizePathKey(dir: string): string {
  const resolved = resolve(dir).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// ---- isGitRepo short-TTL cache ----
// `git rev-parse` probes fire on nearly every Git route and on each agent-turn
// checkpoint; a 5s cache keyed by the normalized directory removes the repeat
// subprocesses. Entries are only trusted while the directory's own `.git`
// entry signature (kind + mtime) still matches, so `git init` after a negative
// check or `.git` deletion after a positive one forces an immediate re-probe.
const GIT_REPO_CACHE_TTL_MS = 5_000;
const GIT_REPO_CACHE_MAX_ENTRIES = 500;

interface GitRepoCacheEntry {
  at: number;
  isRepo: boolean;
  gitStamp: string | null;
}

const gitRepoCache = new Map<string, GitRepoCacheEntry>();

function gitEntryStamp(dir: string): string | null {
  try {
    const st = statSync(join(dir, ".git"));
    return `${st.isDirectory() ? "dir" : "file"}:${Math.trunc(st.mtimeMs)}`;
  } catch {
    return null;
  }
}

function cacheGitRepo(key: string, isRepo: boolean, stamp: string | null): void {
  // Concurrent probes of the same dir can resolve out of order (e.g. a timed
  // out probe finishing last): never let a stale answer overwrite a fresher
  // one that landed inside the TTL window.
  const existing = gitRepoCache.get(key);
  if (existing && Date.now() - existing.at < GIT_REPO_CACHE_TTL_MS) return;
  if (gitRepoCache.size >= GIT_REPO_CACHE_MAX_ENTRIES && !gitRepoCache.has(key)) {
    const oldestKey = gitRepoCache.keys().next().value;
    if (oldestKey !== undefined) gitRepoCache.delete(oldestKey);
  }
  gitRepoCache.set(key, { at: Date.now(), isRepo, gitStamp: stamp });
}

/** Drop cached repo probes (tests mutate directories between assertions). */
export function clearIsGitRepoCache(): void {
  gitRepoCache.clear();
}

export async function isGitRepo(dir: string): Promise<boolean> {
  // A missing directory is never cached: it can appear (with `.git`) at any
  // moment, and a `null` stamp would then match the stale negative entry.
  if (!existsSync(dir)) {
    gitRepoCache.delete(normalizePathKey(dir));
    return false;
  }
  const key = normalizePathKey(dir);
  const stamp = gitEntryStamp(dir);
  const cached = gitRepoCache.get(key);
  if (cached && Date.now() - cached.at < GIT_REPO_CACHE_TTL_MS && cached.gitStamp === stamp) {
    return cached.isRepo;
  }
  const res = await runGit(dir, ["rev-parse", "--is-inside-work-tree"], { allowFailure: true });
  const isRepo = res.ok && res.stdout.trim() === "true";
  cacheGitRepo(key, isRepo, stamp);
  return isRepo;
}

export async function getGitTopLevel(dir: string): Promise<string | null> {
  if (!existsSync(dir)) return null;
  const res = await runGit(dir, ["rev-parse", "--show-toplevel"], { allowFailure: true });
  return res.ok && res.stdout.trim() ? resolve(res.stdout.trim()) : null;
}

export async function getCurrentBranch(dir: string): Promise<string | null> {
  // No isGitRepo pre-probe here: callers that verified the repo already hold
  // the cached answer, and in a non-repo `rev-parse` simply fails (allowFailure)
  // and returns null — one subprocess instead of two in the common path.
  const res = await runGit(dir, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFailure: true });
  if (!res.ok) return null;
  const name = res.stdout.trim();
  return name && name !== "HEAD" ? name : null;
}

export async function getDefaultBranch(dir: string): Promise<string | null> {
  if (!(await isGitRepo(dir))) return null;
  const sym = await runGit(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], {
    allowFailure: true,
  });
  if (sym.ok && sym.stdout.trim()) {
    return sym.stdout.trim().replace(/^origin\//, "");
  }
  return getCurrentBranch(dir);
}

async function ensureWorktreeExcluded(projectRoot: string): Promise<void> {
  const gitCommon = await runGit(projectRoot, ["rev-parse", "--git-common-dir"], { allowFailure: true });
  if (!gitCommon.ok || !gitCommon.stdout.trim()) return;
  const commonDir = resolve(projectRoot, gitCommon.stdout.trim());
  const infoDir = join(commonDir, "info");
  const excludeFile = join(infoDir, "exclude");
  try {
    mkdirSync(infoDir, { recursive: true });
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, "utf8") : "";
    if (!existing.split(/\r?\n/).some((line) => line.trim() === ".conflux-worktrees/")) {
      const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
      appendFileSync(excludeFile, `${prefix}.conflux-worktrees/\n`, "utf8");
    }
  } catch (err) {
    logger.warn({ err, excludeFile }, "failed to write .git/info/exclude");
  }
}

export function slugifyWorktreeName(name: string): string {
  const cleaned = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  const suffix = randomUUID().slice(0, 6);
  return cleaned ? `${cleaned}-${suffix}` : `agent-${suffix}`;
}

export interface CreatedWorktree {
  worktreePath: string;
  branch: string;
  baseBranch: string;
}

const MAX_CUSTOM_BRANCH_NAME_LENGTH = 120;

/**
 * Trim and collapse whitespace to hyphens — the exact normalization applied to
 * user-supplied worktree branch names before they reach `git worktree add -b`.
 * `apps/web/src/git-branch.ts` mirrors this function and the validator below;
 * keep both copies rule-for-rule identical.
 */
export function normalizeGitBranchName(raw: string): string {
  return raw.trim().replace(/\s+/g, "-");
}

/**
 * Validate a custom worktree branch name in pure JS against Git's
 * `check-ref-format --branch` rules (probed against real git): rejects
 * option-like leading `-`, invalid ref syntax (`..`, `//`, `@{`, `~`, `^`,
 * `:`, `?`, `*`, `[`, `\`, control chars), dot/`.lock` edge cases, reserved
 * names (`HEAD`, bare `@`), and the confusing `refs/` prefix — before any git
 * subprocess is spawned, so users get a clean Chinese 400 instead of raw git
 * stderr. Per-segment trailing dots are also rejected: `git check-ref-format`
 * accepts them, but Windows cannot create the ref directory (`refs/heads/a./b`)
 * and `git worktree add` would fail with raw English stderr. Returns null when
 * valid; otherwise a short user-facing reason.
 */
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

/**
 * Create an isolated git worktree under `<projectRoot>/.conflux-worktrees/<slug>`
 * on branch `conflux/<slug>` from HEAD, excluding `.conflux-worktrees/` via
 * `.git/info/exclude` so the repository's `.gitignore` stays untouched.
 */
export async function createWorktree(
  projectRoot: string,
  nameHint: string,
  customBranchName?: string | null,
): Promise<CreatedWorktree> {
  const customName = customBranchName?.trim();
  // Validate before spawning any git subprocess: a leading-dash or malformed
  // name would otherwise be parsed as a `git worktree add` option or surface
  // as raw English git stderr in the UI, and could poison `worktree_branch`.
  if (customName) {
    const issue = validateGitBranchName(customName);
    if (issue) {
      throw Object.assign(new Error(`无效的分支名：${issue}`), { statusCode: 400 });
    }
  }
  if (!(await isGitRepo(projectRoot))) {
    throw Object.assign(new Error("当前项目目录不是 Git 仓库，无法创建独立 Worktree"), {
      statusCode: 400,
    });
  }
  const headCheck = await runGit(projectRoot, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
  if (!headCheck.ok) {
    throw Object.assign(new Error("当前 Git 仓库尚无任何提交（HEAD 不存在），无法创建 Worktree"), {
      statusCode: 400,
    });
  }
  await ensureWorktreeExcluded(projectRoot);
  const baseBranch = (await getCurrentBranch(projectRoot)) ?? "HEAD";
  const slug = slugifyWorktreeName(customName || nameHint);
  const branch = customName ? normalizeGitBranchName(customName) : `conflux/${slug}`;
  const containerDir = join(projectRoot, ".conflux-worktrees");
  mkdirSync(containerDir, { recursive: true });
  const worktreePath = join(containerDir, slug);
  const existingBranch = await runGit(projectRoot, ["rev-parse", "--verify", `refs/heads/${branch}`], {
    allowFailure: true,
  });
  if (existingBranch.ok) {
    await runGit(projectRoot, ["worktree", "add", worktreePath, branch]);
  } else {
    await runGit(projectRoot, ["worktree", "add", "-b", branch, worktreePath, "HEAD"]);
  }
  return { worktreePath, branch, baseBranch };
}

// Copy tracked diffs and untracked files from sourceDir into a fresh worktree without mutating sourceDir.
export async function carryUncommittedChanges(
  sourceDir: string,
  worktreePath: string,
): Promise<number> {
  const tracked = await runGit(
    sourceDir,
    ["-c", "core.quotepath=false", "diff", "--binary", "HEAD"],
    { allowFailure: true },
  );
  if (!tracked.ok) {
    throw Object.assign(
      new Error(`读取未提交改动失败：${(tracked.stderr || tracked.stdout).trim().slice(0, 200)}`),
      { statusCode: 400 },
    );
  }
  let carried = 0;
  if (tracked.stdout.trim()) {
    const applied = await runGit(worktreePath, ["apply", "--whitespace=nowarn", "-"], {
      allowFailure: true,
      input: tracked.stdout.endsWith("\n") ? tracked.stdout : `${tracked.stdout}\n`,
    });
    if (!applied.ok) {
      throw Object.assign(
        new Error(`未提交改动无法完整带入 Worktree：${(applied.stderr || applied.stdout).trim().slice(0, 200)}`),
        { statusCode: 409 },
      );
    }
    carried++;
  }
  const status = await getGitStatus(sourceDir);
  for (const file of status.files.filter((f) => f.status === "untracked")) {
    const src = resolve(sourceDir, file.path);
    const dest = resolve(worktreePath, file.path);
    if (isPathOutsideRoot(sourceDir, src) || isPathOutsideRoot(worktreePath, dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    carried++;
  }
  return carried;
}

/**
 * PR checkout mode: fetch an existing GitHub PR into a dedicated worktree
 * under `.conflux-worktrees/pr-<number>` and return its branch & PR URL.
 */
export async function checkoutPrWorktree(
  projectRoot: string,
  prNumberInput: number | string,
  ghPath?: string,
): Promise<CreatedWorktree & { prUrl: string | null }> {
  if (!(await isGitRepo(projectRoot))) {
    throw Object.assign(new Error("当前项目目录不是 Git 仓库，无法检出 PR"), { statusCode: 400 });
  }
  const rawNumber = String(prNumberInput).trim().replace(/^#/, "");
  const prNum = Number(rawNumber);
  if (!/^[1-9]\d*$/.test(rawNumber) || !Number.isSafeInteger(prNum)) {
    throw Object.assign(new Error("请输入合法的 PR 编号（例如 42）"), { statusCode: 400 });
  }
  await ensureWorktreeExcluded(projectRoot);

  let baseBranch = (await getDefaultBranch(projectRoot)) ?? (await getCurrentBranch(projectRoot)) ?? "main";
  let prUrl: string | null = null;
  let localBranch = `pr-${prNum}`;
  const ghBin = resolveGhBinary(ghPath);
  if (ghBin) {
    const view = await runGh(projectRoot, ghBin, [
      "pr",
      "view",
      String(prNum),
      "--json",
      "headRefName,baseRefName,url",
      ...(await originArgs(projectRoot)),
    ]);
    if (view.ok) {
      try {
        const parsed = JSON.parse(view.stdout) as {
          headRefName?: string;
          baseRefName?: string;
          url?: string;
        };
        if (parsed.baseRefName) baseBranch = parsed.baseRefName;
        if (parsed.url) prUrl = parsed.url;
        if (parsed.headRefName) {
          // The PR author (forge side) controls this name, and it is stored as
          // `worktree_branch` for later bare-argv use by push / gh. Keep
          // option-like or malformed refnames out of the column; the worktree
          // itself always sits on the locally generated fetchBranch anyway.
          if (validateGitBranchName(parsed.headRefName) === null) {
            localBranch = parsed.headRefName;
          } else {
            logger.warn(
              { prNum, headRefName: parsed.headRefName },
              "PR head branch name rejected by branch validation; using fallback label",
            );
          }
        }
      } catch {
        // fallback to pr-<num>
      }
    }
  }

  const fetchBranch = `pr-${prNum}-${randomUUID().slice(0, 4)}`;
  const fetchRes = await runGit(
    projectRoot,
    ["fetch", "origin", `pull/${prNum}/head:refs/heads/${fetchBranch}`],
    { allowFailure: true, timeoutMs: 30_000 },
  );
  if (!fetchRes.ok) {
    throw Object.assign(
      new Error(`拉取 PR #${prNum} 失败：${(fetchRes.stderr || fetchRes.stdout).trim()}`),
      { statusCode: 400 },
    );
  }

  const containerDir = join(projectRoot, ".conflux-worktrees");
  mkdirSync(containerDir, { recursive: true });
  const worktreePath = join(containerDir, `pr-${prNum}-${randomUUID().slice(0, 4)}`);
  await runGit(projectRoot, ["worktree", "add", worktreePath, fetchBranch]);
  return {
    worktreePath,
    branch: localBranch || fetchBranch,
    baseBranch,
    prUrl,
  };
}

function assertSafeRelativeGitPath(workdir: string, relPath: string): string {
  const trimmed = relPath.trim();
  if (!trimmed) throw Object.assign(new Error("path is required"), { statusCode: 400 });
  if (isUnsafePathFragment(trimmed)) {
    throw Object.assign(new Error(`invalid path outside workspace: ${relPath}`), { statusCode: 400 });
  }
  const resolved = resolve(workdir, trimmed);
  const rel = relative(resolve(workdir), resolved);
  if (isRelativeEscape(rel) || rel === "") {
    throw Object.assign(new Error(`invalid path outside workspace: ${relPath}`), { statusCode: 400 });
  }
  return trimmed;
}

export async function stageGitFiles(
  workdir: string,
  paths: string[] | null,
  staged: boolean,
): Promise<GitStatusResponse> {
  if (!(await isGitRepo(workdir))) {
    throw Object.assign(new Error("当前目录不是 Git 仓库"), { statusCode: 400 });
  }
  if (!paths || paths.length === 0) {
    if (staged) {
      await runGit(workdir, ["add", "-A", "--", ".", ":!.conflux-worktrees"]);
    } else {
      await runGit(workdir, ["reset", "HEAD"], { allowFailure: true });
    }
    return getGitStatus(workdir);
  }
  const safePaths = paths.map((p) => assertSafeRelativeGitPath(workdir, p));
  if (staged) {
    await runGit(workdir, ["add", "--", ...safePaths]);
  } else {
    const res = await runGit(workdir, ["reset", "HEAD", "--", ...safePaths], { allowFailure: true });
    if (!res.ok) {
      // Unborn HEAD fallback
      await runGit(workdir, ["rm", "--cached", "--", ...safePaths], { allowFailure: true });
    }
  }
  return getGitStatus(workdir);
}

const MAX_HUNK_PATCH_BYTES = 256 * 1024;

function assertSafeHunkPatch(workdir: string, rawPatch: string): string {
  const body = rawPatch.endsWith("\n") ? rawPatch : `${rawPatch}\n`;
  if (!body.trim() || !body.includes("@@ ")) {
    throw Object.assign(new Error("无效的 Hunk 补丁内容"), { statusCode: 400 });
  }
  if (Buffer.byteLength(body, "utf8") > MAX_HUNK_PATCH_BYTES) {
    throw Object.assign(new Error("Hunk 补丁过大（上限 256 KB）"), { statusCode: 400 });
  }
  const root = resolve(workdir);
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("--- ") && !line.startsWith("+++ ")) continue;
    const rawTarget = line.slice(4).split("\t")[0].trim().replace(/^"(.*)"$/, "$1");
    if (!rawTarget || rawTarget === "/dev/null") continue;
    const stripped = rawTarget.replace(/^[ab]\//, "");
    if (isUnsafePathFragment(stripped)) {
      throw Object.assign(new Error(`非法的补丁目标路径: ${rawTarget}`), { statusCode: 400 });
    }
    const resolved = resolve(root, stripped);
    const rel = relative(root, resolved);
    if (!rel || isRelativeEscape(rel)) {
      throw Object.assign(new Error(`非法的补丁目标路径: ${rawTarget}`), { statusCode: 400 });
    }
  }
  return body;
}

/** Stage or unstage a single unified diff hunk patch against the Git index. */
export async function stageGitHunk(
  workdir: string,
  patch: string,
  unstage = false,
): Promise<GitActionResult> {
  if (!(await isGitRepo(workdir))) {
    throw Object.assign(new Error("当前目录不是 Git 仓库"), { statusCode: 400 });
  }
  const body = assertSafeHunkPatch(workdir, patch);
  const args = ["apply", "--cached", "--unidiff-zero", ...(unstage ? ["--reverse"] : []), "-"];
  const res = await runGit(workdir, args, { allowFailure: true, input: body });
  if (!res.ok) {
    return {
      ok: false,
      message: (res.stderr || res.stdout).trim() || (unstage ? "取消暂存代码块失败" : "暂存代码块失败"),
    };
  }
  return {
    ok: true,
    message: unstage ? "已取消暂存该代码块" : "已暂存该代码块",
    status: await getGitStatus(workdir),
  };
}

/** Revert a single unified diff hunk from the working tree. */
export async function revertGitHunk(workdir: string, patch: string): Promise<GitActionResult> {
  if (!(await isGitRepo(workdir))) {
    throw Object.assign(new Error("当前目录不是 Git 仓库"), { statusCode: 400 });
  }
  const body = assertSafeHunkPatch(workdir, patch);
  // Try reversing both index & working tree first (handles staged hunks cleanly),
  // then fall back to working-tree-only reverse for unstaged hunks.
  let res = await runGit(workdir, ["apply", "--reverse", "--index", "--unidiff-zero", "-"], {
    allowFailure: true,
    input: body,
  });
  if (!res.ok) {
    res = await runGit(workdir, ["apply", "--reverse", "--unidiff-zero", "-"], {
      allowFailure: true,
      input: body,
    });
  }
  if (!res.ok) {
    return {
      ok: false,
      message: (res.stderr || res.stdout).trim() || "还原该代码块失败",
    };
  }
  return {
    ok: true,
    message: "已还原该代码块",
    status: await getGitStatus(workdir),
  };
}

/** Discard working-tree & staged modifications for a single file (or remove untracked file). */
export async function revertGitFile(workdir: string, relPath: string): Promise<GitActionResult> {
  if (!(await isGitRepo(workdir))) {
    throw Object.assign(new Error("当前目录不是 Git 仓库"), { statusCode: 400 });
  }
  const safePath = assertSafeRelativeGitPath(workdir, relPath);
  const full = resolve(workdir, safePath);
  const status = await getGitStatus(workdir);
  const entry = status.files.find((f) => f.path === safePath);
  if (entry?.status === "untracked") {
    if (existsSync(full)) {
      rmSync(full, { recursive: true, force: true });
    }
    return {
      ok: true,
      message: `已删除未跟踪文件 ${safePath}`,
      status: await getGitStatus(workdir),
    };
  }
  await runGit(workdir, ["reset", "HEAD", "--", safePath], { allowFailure: true });
  const checkoutRes = await runGit(workdir, ["checkout", "HEAD", "--", safePath], { allowFailure: true });
  if (!checkoutRes.ok) {
    const rmRes = await runGit(workdir, ["rm", "-f", "--", safePath], { allowFailure: true });
    if (!rmRes.ok) {
      return {
        ok: false,
        message: (checkoutRes.stderr || rmRes.stderr).trim() || `还原文件 ${safePath} 失败`,
      };
    }
  }
  return {
    ok: true,
    message: `已还原 ${safePath}`,
    status: await getGitStatus(workdir),
  };
}

export async function commitGitChanges(workdir: string, message: string): Promise<GitCommitResult> {
  if (!(await isGitRepo(workdir))) {
    throw Object.assign(new Error("当前目录不是 Git 仓库"), { statusCode: 400 });
  }
  const msg = message.trim();
  if (!msg) {
    throw Object.assign(new Error("请输入 Commit 提交信息"), { statusCode: 400 });
  }
  const stagedCheck = await runGit(workdir, ["diff", "--cached", "--quiet"], { allowFailure: true });
  if (stagedCheck.ok) {
    // Nothing explicitly staged yet — stage all workspace changes except .conflux-worktrees
    const status = await getGitStatus(workdir);
    if (!status.dirty) {
      return { ok: false, commit_sha: null, message: "工作区没有可提交的改动" };
    }
    await runGit(workdir, ["add", "-A", "--", ".", ":!.conflux-worktrees"]);
  }

  const hasName = (await runGit(workdir, ["config", "user.name"], { allowFailure: true })).stdout.trim();
  const hasEmail = (await runGit(workdir, ["config", "user.email"], { allowFailure: true })).stdout.trim();
  const commitArgs = [
    ...(!hasName ? ["-c", "user.name=Conflux"] : []),
    ...(!hasEmail ? ["-c", "user.email=conflux@local"] : []),
    "commit",
    "-m",
    msg,
  ];
  const res = await runGit(workdir, commitArgs, { allowFailure: true });
  if (!res.ok) {
    return {
      ok: false,
      commit_sha: null,
      message: (res.stderr || res.stdout).trim() || "git commit 失败",
    };
  }
  const sha = (await runGit(workdir, ["rev-parse", "--short", "HEAD"], { allowFailure: true })).stdout.trim();
  return {
    ok: true,
    commit_sha: sha || null,
    message: sha ? `已提交 ${sha}：${msg}` : `已提交：${msg}`,
  };
}

export async function pushGitBranch(workdir: string): Promise<GitPushResult> {
  if (!(await isGitRepo(workdir))) {
    throw Object.assign(new Error("当前目录不是 Git 仓库"), { statusCode: 400 });
  }
  const branch = await getCurrentBranch(workdir);
  if (!branch) {
    return { ok: false, branch: null, message: "当前处于游离 HEAD 状态，无法推送分支" };
  }
  const res = await runGit(workdir, ["push", "-u", "origin", branch], {
    allowFailure: true,
    timeoutMs: 30_000,
  });
  if (!res.ok) {
    return {
      ok: false,
      branch,
      message: `推送失败：${(res.stderr || res.stdout).trim().slice(0, 300)}`,
    };
  }
  return { ok: true, branch, message: `已推送分支 ${branch} 到 origin` };
}

function parsePorcelainStatus(output: string): GitFileChange[] {
  const files: GitFileChange[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 3) continue;
    const x = rawLine[0];
    const y = rawLine[1];
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(" -> ")) {
      filePath = filePath.split(" -> ").pop()!.trim();
    }
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    if (filePath.startsWith(".conflux-worktrees/") || filePath === ".conflux-worktrees") {
      continue;
    }
    let status: GitFileChange["status"] = "modified";
    if (x === "?" && y === "?") status = "untracked";
    else if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D"))
      status = "conflicted";
    else if (x === "A" || y === "A") status = "added";
    else if (x === "D" || y === "D") status = "deleted";
    else if (x === "R" || y === "R") status = "renamed";
    const staged = x !== " " && x !== "?";
    files.push({ path: filePath, status, staged });
  }
  return files;
}

function countUntrackedLines(workdir: string, relPath: string): number | undefined {
  const root = resolve(workdir);
  const full = resolve(root, relPath);
  if (isPathOutsideRoot(root, full) || !existsSync(full)) return undefined;
  if (classifyRealpath(root, full) !== "inside") {
    logger.debug({ workdir, relPath }, "untracked path failed realpath confinement; line count suppressed");
    return undefined;
  }
  try {
    const st = statSync(full);
    if (!st.isFile() || st.size > MAX_UNTRACKED_PREVIEW_BYTES) return undefined;
    const content = readFileSync(full, "utf8");
    if (content.includes("\u0000")) return undefined;
    if (content.length === 0) return 0;
    return content.replace(/\r?\n$/, "").split(/\r?\n/).length;
  } catch {
    return undefined;
  }
}

function parseNumstatOutput(stdout: string): Map<string, { additions: number; deletions: number }> {
  const statMap = new Map<string, { additions: number; deletions: number }>();
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const add = Number.parseInt(parts[0], 10);
    const del = Number.parseInt(parts[1], 10);
    const rawPath = parts[parts.length - 1];
    if (Number.isFinite(add) && Number.isFinite(del) && rawPath) {
      statMap.set(rawPath, { additions: add, deletions: del });
    }
  }
  return statMap;
}

async function resolveCompareBaseRef(
  workdir: string,
  currentBranch: string | null,
  baseBranch: string | null,
): Promise<{ ref: string; mergeBase: string } | null> {
  const candidates: string[] = [];
  if (baseBranch) {
    candidates.push(baseBranch, `origin/${baseBranch}`);
  }
  candidates.push("origin/dev", "dev", "origin/main", "main", "origin/master", "master");
  const seen = new Set<string>();
  for (const ref of candidates) {
    const trimmed = ref.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    if (currentBranch && trimmed === currentBranch) continue;
    const verify = await runGit(workdir, ["rev-parse", "--verify", "--quiet", trimmed], { allowFailure: true });
    if (!verify.ok || !verify.stdout.trim()) continue;
    const mb = await runGit(workdir, ["merge-base", trimmed, "HEAD"], { allowFailure: true });
    if (mb.ok && mb.stdout.trim()) {
      return { ref: trimmed, mergeBase: mb.stdout.trim() };
    }
  }
  return null;
}

function parseNameStatusOutput(stdout: string): GitFileChange[] {
  const files: GitFileChange[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 2) continue;
    const code = parts[0][0] ?? "M";
    const filePath = parts.length >= 3 ? parts[2] : parts[1];
    if (!filePath) continue;
    let status: GitFileChange["status"] = "modified";
    if (code === "A") status = "added";
    else if (code === "D") status = "deleted";
    else if (code === "R" || code === "C") status = "renamed";
    else if (code === "U") status = "conflicted";
    files.push({ path: filePath, status, staged: false });
  }
  return files;
}

function sumDiffTotals(files: GitFileChange[]): { total_additions: number; total_deletions: number } {
  let total_additions = 0;
  let total_deletions = 0;
  for (const f of files) {
    if (typeof f.additions === "number" && Number.isFinite(f.additions)) total_additions += f.additions;
    if (typeof f.deletions === "number" && Number.isFinite(f.deletions)) total_deletions += f.deletions;
  }
  return { total_additions, total_deletions };
}

export async function getGitStatus(
  workdir: string,
  baseBranch: string | null = null,
  opts?: { scope?: GitReviewScope; agentFiles?: string[] },
): Promise<GitStatusResponse> {
  const scope: GitReviewScope = opts?.scope ?? "uncommitted";
  if (!(await isGitRepo(workdir))) {
    return {
      is_git_repo: false,
      branch: null,
      base_branch: baseBranch,
      worktree_path: null,
      dirty: false,
      files: [],
      scope,
      total_additions: 0,
      total_deletions: 0,
    };
  }
  const branch = await getCurrentBranch(workdir);
  const statusRes = await runGit(workdir, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall"], {
    allowFailure: true,
  });
  const uncommittedFiles = statusRes.ok ? parsePorcelainStatus(statusRes.stdout) : [];

  // Enrich with numstat additions/deletions for tracked changes + untracked line counts.
  const numstatRes = await runGit(workdir, ["-c", "core.quotepath=false", "diff", "HEAD", "--numstat"], {
    allowFailure: true,
  });
  if (numstatRes.ok && numstatRes.stdout) {
    const statMap = parseNumstatOutput(numstatRes.stdout);
    for (const f of uncommittedFiles) {
      const st = statMap.get(f.path);
      if (st) {
        f.additions = st.additions;
        f.deletions = st.deletions;
      }
    }
  }
  for (const f of uncommittedFiles) {
    if (f.status === "untracked" && f.additions === undefined) {
      const count = countUntrackedLines(workdir, f.path);
      if (count !== undefined) {
        f.additions = count;
        f.deletions = 0;
      }
    }
  }

  let ahead: number | undefined;
  let behind: number | undefined;
  if (baseBranch && branch && branch !== baseBranch) {
    const lr = await runGit(workdir, ["rev-list", "--left-right", "--count", `${baseBranch}...HEAD`], {
      allowFailure: true,
    });
    if (lr.ok) {
      const [bStr, aStr] = lr.stdout.trim().split(/\s+/);
      const b = Number.parseInt(bStr ?? "", 10);
      const a = Number.parseInt(aStr ?? "", 10);
      if (Number.isFinite(a)) ahead = a;
      if (Number.isFinite(b)) behind = b;
    }
  }

  let files = uncommittedFiles;
  let compareBase: string | null = null;

  if (scope === "branch" || scope === "agent") {
    const resolvedBase = await resolveCompareBaseRef(workdir, branch, baseBranch);
    if (resolvedBase) {
      compareBase = resolvedBase.ref;
      const ns = await runGit(
        workdir,
        ["-c", "core.quotepath=false", "diff", "--name-status", resolvedBase.mergeBase],
        { allowFailure: true },
      );
      const branchFiles = ns.ok ? parseNameStatusOutput(ns.stdout) : [];
      const bNum = await runGit(
        workdir,
        ["-c", "core.quotepath=false", "diff", "--numstat", resolvedBase.mergeBase],
        { allowFailure: true },
      );
      if (bNum.ok && bNum.stdout) {
        const statMap = parseNumstatOutput(bNum.stdout);
        for (const f of branchFiles) {
          const st = statMap.get(f.path);
          if (st) {
            f.additions = st.additions;
            f.deletions = st.deletions;
          }
        }
      }
      const seenPaths = new Set(branchFiles.map((f) => f.path));
      for (const uf of uncommittedFiles) {
        if (uf.status === "untracked" && !seenPaths.has(uf.path)) {
          branchFiles.push({ ...uf });
        }
      }
      files = branchFiles;
    }

    if (scope === "agent") {
      const allowed = new Set(
        (opts?.agentFiles ?? [])
          .map((p) => p.replace(/\\/g, "/").replace(/^\.\//, ""))
          .filter((p) => p && !isUnsafePathFragment(p)),
      );
      if (allowed.size === 0) {
        files = [];
      } else {
        const byPath = new Map(files.map((f) => [f.path.replace(/\\/g, "/"), f]));
        const matched: GitFileChange[] = [];
        for (const rel of allowed) {
          const existing = byPath.get(rel);
          if (existing) {
            matched.push(existing);
          } else {
            const full = resolve(workdir, rel);
            if (!isPathOutsideRoot(workdir, full) && existsSync(full)) {
              matched.push({ path: rel, status: "modified", staged: false });
            }
          }
        }
        files = matched;
      }
    }
  }

  const { total_additions, total_deletions } = sumDiffTotals(files);

  return {
    is_git_repo: true,
    branch,
    base_branch: baseBranch,
    worktree_path: workdir,
    dirty: uncommittedFiles.length > 0,
    files,
    scope,
    ...(compareBase ? { compare_base: compareBase } : {}),
    total_additions,
    total_deletions,
    ...(ahead !== undefined ? { ahead } : {}),
    ...(behind !== undefined ? { behind } : {}),
    gh_available: resolveGhBinary() !== null,
  };
}

function buildUntrackedDiff(workdir: string, relPath: string): string {
  const root = resolve(workdir);
  const full = resolve(root, relPath);
  if (isPathOutsideRoot(root, full) || !existsSync(full)) return "";
  if (classifyRealpath(root, full) !== "inside") {
    logger.debug({ workdir, relPath }, "untracked path failed realpath confinement; preview suppressed");
    return "";
  }
  try {
    const st = statSync(full);
    if (!st.isFile()) return "";
    if (st.size > MAX_UNTRACKED_PREVIEW_BYTES) {
      return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n+[file too large to preview: ${st.size} bytes]\n`;
    }
    const content = readFileSync(full, "utf8");
    if (content.includes("\u0000")) {
      return `diff --git a/${relPath} b/${relPath}\nBinary file ${relPath} added\n`;
    }
    const lines = content.split(/\r?\n/);
    const body = lines.map((l) => `+${l}`).join("\n");
    return `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
  } catch {
    return "";
  }
}

export async function getGitDiff(
  workdir: string,
  targetPath?: string | null,
  opts?: { scope?: GitReviewScope; baseBranch?: string | null; agentFiles?: string[] },
): Promise<GitDiffResponse> {
  const scope: GitReviewScope = opts?.scope ?? "uncommitted";
  if (!(await isGitRepo(workdir))) {
    return { path: targetPath ?? null, diff: "", truncated: false, scope };
  }
  const branch = await getCurrentBranch(workdir);
  const resolvedBase =
    scope === "branch" || scope === "agent"
      ? await resolveCompareBaseRef(workdir, branch, opts?.baseBranch ?? null)
      : null;
  const diffRef = resolvedBase?.mergeBase ?? "HEAD";

  if (targetPath) {
    const root = resolve(workdir);
    const resolvedTarget = resolve(root, targetPath);
    const rel = relative(root, resolvedTarget);
    // Absolute-path rejection is load-bearing: on Windows, relative() across
    // drives returns the absolute target (e.g. D:\secret.txt) which does not
    // start with "..". Null bytes and Windows-style raw fragments are refused
    // up front on every host; verified symlink escapes are rejected the same
    // way; a missing path is allowed through so tracked-file deletions still
    // diff. An unverifiable realpath (I/O hiccup, delete race) does NOT throw
    // here — the tracked diff still serves, and the untracked preview
    // fallback below refuses to read unverified filesystem state.
    if (
      isUnsafePathFragment(targetPath) ||
      isRelativeEscape(rel) ||
      (existsSync(resolvedTarget) && classifyRealpath(root, resolvedTarget) === "escape")
    ) {
      throw Object.assign(new Error("invalid diff path outside workdir"), { statusCode: 400 });
    }
    const tracked = await runGit(
      workdir,
      ["-c", "core.quotepath=false", "diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", diffRef, "--", targetPath],
      { allowFailure: true },
    );
    let diff = tracked.ok ? tracked.stdout : "";
    if (!diff.trim()) {
      diff = buildUntrackedDiff(workdir, targetPath);
    }
    const truncated = diff.length > MAX_DIFF_CHARS;
    return {
      path: targetPath,
      diff: truncated ? diff.slice(0, MAX_DIFF_CHARS) : diff,
      truncated,
      scope,
    };
  }

  if (scope === "agent") {
    const paths = (opts?.agentFiles ?? [])
      .map((p) => p.replace(/\\/g, "/").replace(/^\.\//, ""))
      .filter((p) => p && !isUnsafePathFragment(p) && !isPathOutsideRoot(workdir, p))
      .slice(0, 64);
    if (paths.length === 0) {
      return { path: null, diff: "", truncated: false, scope };
    }
    const tracked = await runGit(
      workdir,
      ["-c", "core.quotepath=false", "diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", diffRef, "--", ...paths],
      { allowFailure: true },
    );
    let combined = tracked.ok ? tracked.stdout : "";
    const status = await getGitStatus(workdir);
    const untrackedSet = new Set(status.files.filter((f) => f.status === "untracked").map((f) => f.path));
    for (const p of paths) {
      if (untrackedSet.has(p) && combined.length < MAX_DIFF_CHARS) {
        combined += (combined && !combined.endsWith("\n") ? "\n" : "") + buildUntrackedDiff(workdir, p);
      }
    }
    const truncated = combined.length > MAX_DIFF_CHARS;
    return {
      path: null,
      diff: truncated ? combined.slice(0, MAX_DIFF_CHARS) : combined,
      truncated,
      scope,
    };
  }

  const headCheck =
    scope === "branch" && resolvedBase
      ? { ok: true }
      : await runGit(workdir, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
  const tracked = headCheck.ok
    ? await runGit(workdir, ["-c", "core.quotepath=false", "diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", diffRef], { allowFailure: true })
    : await runGit(workdir, ["-c", "core.quotepath=false", "diff", "--no-color", "--src-prefix=a/", "--dst-prefix=b/"], { allowFailure: true });
  let combined = tracked.ok ? tracked.stdout : "";

  const status = await getGitStatus(workdir);
  for (const file of status.files) {
    if (file.status === "untracked" && combined.length < MAX_DIFF_CHARS) {
      combined += (combined && !combined.endsWith("\n") ? "\n" : "") + buildUntrackedDiff(workdir, file.path);
    }
  }
  const truncated = combined.length > MAX_DIFF_CHARS;
  return {
    path: null,
    diff: truncated ? combined.slice(0, MAX_DIFF_CHARS) : combined,
    truncated,
    scope,
  };
}

/**
 * Merge a worktree branch cleanly back into the project's base branch.
 * Refuses if the main working tree has uncommitted changes; on merge conflict
 * automatically runs `git merge --abort` and returns the conflicted file list.
 */
export async function mergeWorktreeBack(
  projectRoot: string,
  worktreePath: string,
  worktreeBranch: string,
  targetBranch: string,
): Promise<GitMergeResult> {
  if (!(await isGitRepo(projectRoot))) {
    throw Object.assign(new Error("项目目录不是 Git 仓库"), { statusCode: 400 });
  }
  // Auto-commit uncommitted worktree changes onto the worktree branch so nothing is lost.
  const wtStatus = await getGitStatus(worktreePath);
  if (wtStatus.dirty) {
    await runGit(worktreePath, ["add", "-A"]);
    await runGit(worktreePath, [
      "-c",
      "user.name=Conflux",
      "-c",
      "user.email=conflux@local",
      "commit",
      "-m",
      `feat(conflux): apply changes from ${basename(worktreePath)}`,
    ]);
  }

  const mainStatus = await getGitStatus(projectRoot);
  if (mainStatus.dirty) {
    throw Object.assign(
      new Error("主工作区存在未提交改动，请先提交或暂存后再合并 Worktree 分支"),
      { statusCode: 409 },
    );
  }

  const currentMainBranch = await getCurrentBranch(projectRoot);
  if (targetBranch && targetBranch !== "HEAD" && currentMainBranch !== targetBranch) {
    await runGit(projectRoot, ["checkout", targetBranch]);
  }

  const mergeRes = await runGit(
    projectRoot,
    [
      "-c",
      "user.name=Conflux",
      "-c",
      "user.email=conflux@local",
      "merge",
      "--no-ff",
      worktreeBranch,
      "-m",
      `Merge branch '${worktreeBranch}' into ${targetBranch}`,
    ],
    { allowFailure: true },
  );

  if (!mergeRes.ok) {
    const conflictRes = await runGit(projectRoot, ["diff", "--name-only", "--diff-filter=U"], {
      allowFailure: true,
    });
    const conflicts = conflictRes.ok
      ? conflictRes.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    await runGit(projectRoot, ["merge", "--abort"], { allowFailure: true });
    return {
      ok: false,
      merged_branch: worktreeBranch,
      target_branch: targetBranch,
      conflicts,
      message:
        conflicts.length > 0
          ? `合并发生冲突（已自动中止并恢复主分支），冲突文件：${conflicts.join(", ")}`
          : `合并失败（已自动中止）：${(mergeRes.stderr || mergeRes.stdout).trim()}`,
    };
  }

  return {
    ok: true,
    merged_branch: worktreeBranch,
    target_branch: targetBranch,
    message: `已将 ${worktreeBranch} 合并回 ${targetBranch}`,
  };
}

async function runGh(
  cwd: string,
  ghBin: string,
  args: string[],
): Promise<SubprocessResult> {
  const isNodeScript = /\.(?:cjs|mjs|js)$/i.test(ghBin);
  const cmd = isNodeScript ? process.execPath : ghBin;
  const cmdArgs = isNodeScript ? [ghBin, ...args] : args;
  try {
    return await execFileP(cmd, cmdArgs, {
      cwd,
      timeoutMs: 30_000,
      maxBuffer: 1024 * 1024,
    });
  } catch (err) {
    const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string };
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : e.stdout?.toString("utf8") ?? "",
      stderr:
        typeof e.stderr === "string"
          ? e.stderr
          : e.stderr?.toString("utf8") ?? e.message ?? "gh command failed",
    };
  }
}

/**
 * Lightweight PR creation: auto-commit worktree changes if dirty,
 * push branch to origin, and delegate PR lookup/creation to local `gh` CLI.
 */
export async function createWorktreePr(
  worktreePath: string,
  worktreeBranch: string,
  baseBranch: string,
  opts: { title?: string; body?: string; draft?: boolean; ghPath?: string } = {},
): Promise<GitCreatePrResult> {
  const ghBin = resolveGhBinary(opts.ghPath);
  if (!ghBin) {
    return {
      ok: false,
      branch: worktreeBranch,
      base_branch: baseBranch,
      pr_url: null,
      message: "未检测到 GitHub CLI (gh)，请先安装并执行 gh auth login。",
    };
  }

  const wtStatus = await getGitStatus(worktreePath);
  if (wtStatus.dirty) {
    await runGit(worktreePath, ["add", "-A"]);
    await runGit(worktreePath, [
      "-c",
      "user.name=Conflux",
      "-c",
      "user.email=conflux@local",
      "commit",
      "-m",
      opts.title?.trim() || `feat(conflux): ${basename(worktreePath)}`,
    ]);
  }

  const pushRes = await runGit(worktreePath, ["push", "-u", "origin", worktreeBranch], {
    allowFailure: true,
    timeoutMs: 30_000,
  });
  if (!pushRes.ok) {
    return {
      ok: false,
      branch: worktreeBranch,
      base_branch: baseBranch,
      pr_url: null,
      message: `推送分支失败：${(pushRes.stderr || pushRes.stdout).trim().slice(0, 300)}`,
    };
  }

  const existingRes = await runGh(worktreePath, ghBin, ["pr", "view", worktreeBranch, "--json", "url"]);
  if (existingRes.ok) {
    try {
      const parsed = JSON.parse(existingRes.stdout) as { url?: unknown };
      if (typeof parsed.url === "string" && parsed.url.startsWith("http")) {
        return {
          ok: true,
          branch: worktreeBranch,
          base_branch: baseBranch,
          pr_url: parsed.url,
          existing: true,
          message: `已推送最新提交并更新已有 PR`,
        };
      }
    } catch {
      // fall through to creation
    }
  }

  const createArgs = ["pr", "create", "--base", baseBranch, "--head", worktreeBranch];
  if (opts.title?.trim()) {
    createArgs.push("--title", opts.title.trim(), "--body", opts.body?.trim() ?? "");
  } else {
    createArgs.push("--fill");
  }
  if (opts.draft) createArgs.push("--draft");

  const createRes = await runGh(worktreePath, ghBin, createArgs);
  if (!createRes.ok) {
    return {
      ok: false,
      branch: worktreeBranch,
      base_branch: baseBranch,
      pr_url: null,
      message: `创建 PR 失败：${(createRes.stderr || createRes.stdout).trim().slice(0, 300)}`,
    };
  }

  const urlMatch = createRes.stdout.match(/https?:\/\/\S+/);
  const prUrl = urlMatch ? urlMatch[0].trim() : null;
  return {
    ok: true,
    branch: worktreeBranch,
    base_branch: baseBranch,
    pr_url: prUrl,
    existing: false,
    message: prUrl ? "已推送分支并创建 PR" : "已执行 gh pr create",
  };
}

function normalizeCheckStatus(raw: Record<string, unknown>): PrCheckItem["status"] {
  const conclusion = String(raw.conclusion ?? raw.state ?? "").toUpperCase();
  const status = String(raw.status ?? "").toUpperCase();
  if (["SUCCESS", "NEUTRAL", "SKIPPED", "PASS"].includes(conclusion)) return "pass";
  if (
    ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "ERROR", "STARTUP_FAILURE", "FAIL"].includes(
      conclusion,
    )
  ) {
    return "fail";
  }
  if (["IN_PROGRESS", "QUEUED", "PENDING", "EXPECTED", "WAITING"].includes(status || conclusion)) {
    return "pending";
  }
  return "pending";
}

/** Use the checkout remote even when gh has selected an upstream fork as its default. */
async function originArgs(workdir: string): Promise<string[]> {
  const remote = await runGit(workdir, ["remote", "get-url", "origin"], { allowFailure: true });
  const match = remote.stdout.trim().match(/(?:https?:\/\/|ssh:\/\/|^)(?:[^/@]+@)?([\w.-]+)[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?$/i);
  return match ? ["--repo", match[1] + "/" + match[2]] : [];
}

export async function listGitPrs(workdir: string, limit: number, number?: number): Promise<PrSummary[]> {
  const gh = resolveGhBinary();
  if (!gh) throw new Error("请安装 GitHub CLI 并执行 gh auth login");
  const fields = "number,title,state,url,headRefName,baseRefName,isDraft,updatedAt";
  const args = number ? ["pr", "view", String(number)] : ["pr", "list", "--state", "all", "--limit", String(limit)];
  const script = /\.[cm]?js$/i.test(gh);
  const { stdout } = await promisify(execFile)(script ? process.execPath : gh,
    [...(script ? [gh] : []), ...args, ...(await originArgs(workdir)), "--json", fields],
    { cwd: workdir, windowsHide: true, timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
  const data = JSON.parse(stdout);
  return number ? [data] : data;
}

/**
 * Full PR Detail inspection via local `gh`: fetches PR metadata, CI checks
 * (`statusCheckRollup`), and review/issue comments so the user can review checks
 * and send comments directly to the active Agent with one click.
 */
export async function getPrDetail(
  workdir: string,
  branchOverride?: string | null,
  ghPath?: string,
  number?: number,
): Promise<PrDetailResponse> {
  const ghBin = resolveGhBinary(ghPath);
  if (!ghBin) {
    return {
      gh_available: false,
      pr: null,
      message: "未检测到 GitHub CLI (gh)，请先安装并执行 gh auth login。",
    };
  }
  if (!(await isGitRepo(workdir))) {
    return { gh_available: true, pr: null, message: "当前目录不是 Git 仓库" };
  }

  const branch = branchOverride?.trim() || (await getCurrentBranch(workdir));
  const args = [
    "pr",
    "view",
    ...(number ? [String(number), ...(await originArgs(workdir))] : branch ? [branch] : []),
    "--json",
    "number,title,state,url,headRefName,baseRefName,isDraft,statusCheckRollup,comments,reviews",
  ];
  const view = await runGh(workdir, ghBin, args);
  if (!view.ok) {
    return {
      gh_available: true,
      pr: null,
      message: number ? "无法加载该 PR 的详情" : branch ? `分支 ${branch} 尚未关联 Pull Request` : "当前分支尚未关联 Pull Request",
    };
  }

  try {
    const data = JSON.parse(view.stdout) as {
      number: number;
      title: string;
      state: string;
      url: string;
      headRefName: string;
      baseRefName: string;
      isDraft?: boolean;
      statusCheckRollup?: Array<Record<string, unknown>>;
      comments?: Array<{
        id?: string;
        author?: { login?: string };
        body?: string;
        createdAt?: string;
        url?: string;
      }>;
      reviews?: Array<{
        id?: string;
        author?: { login?: string };
        body?: string;
        submittedAt?: string;
        state?: string;
      }>;
    };

    const checks: PrCheckItem[] = (data.statusCheckRollup ?? []).map((item, idx) => ({
      name: String(item.name ?? item.context ?? `check-${idx + 1}`),
      status: normalizeCheckStatus(item),
      duration: null,
      url: typeof item.detailsUrl === "string"
        ? item.detailsUrl
        : typeof item.targetUrl === "string"
          ? item.targetUrl
          : null,
      description: typeof item.description === "string" ? item.description : null,
    }));

    const comments: PrReviewComment[] = [];
    // Inline diff review comments via gh api (best-effort)
    const inlineRes = await runGh(workdir, ghBin, [
      "api",
      `repos/${new URL(data.url).pathname.split("/").slice(1, 3).join("/")}/pulls/${data.number}/comments`,
    ]);
    if (inlineRes.ok) {
      try {
        const inlineList = JSON.parse(inlineRes.stdout) as Array<{
          id?: number;
          user?: { login?: string };
          path?: string;
          line?: number;
          original_line?: number;
          body?: string;
          created_at?: string;
          html_url?: string;
        }>;
        if (Array.isArray(inlineList)) {
          for (const c of inlineList) {
            if (!c.body?.trim()) continue;
            comments.push({
              id: `inline-${c.id ?? comments.length}`,
              author: c.user?.login ? `@${c.user.login}` : "@reviewer",
              path: c.path ?? null,
              line: c.line ?? c.original_line ?? null,
              body: c.body.trim(),
              created_at: c.created_at ?? null,
              url: c.html_url ?? null,
            });
          }
        }
      } catch {
        // ignore inline comment parse error
      }
    }

    for (const r of data.reviews ?? []) {
      if (!r.body?.trim()) continue;
      comments.push({
        id: `review-${r.id ?? comments.length}`,
        author: r.author?.login ? `@${r.author.login}` : "@reviewer",
        path: null,
        line: null,
        body: r.body.trim(),
        created_at: r.submittedAt ?? null,
        url: data.url,
      });
    }

    for (const c of data.comments ?? []) {
      if (!c.body?.trim()) continue;
      comments.push({
        id: `comment-${c.id ?? comments.length}`,
        author: c.author?.login ? `@${c.author.login}` : "@reviewer",
        path: null,
        line: null,
        body: c.body.trim(),
        created_at: c.createdAt ?? null,
        url: c.url ?? data.url,
      });
    }

    return {
      gh_available: true,
      pr: {
        number: data.number,
        title: data.title,
        state: data.state,
        url: data.url,
        head_branch: data.headRefName,
        base_branch: data.baseRefName,
        is_draft: Boolean(data.isDraft),
        checks,
        comments,
      },
      message: null,
    };
  } catch {
    return { gh_available: true, pr: null, message: "解析 gh pr view 输出失败" };
  }
}

export async function mergeGitPr(
  workdir: string,
  opts: { method?: "squash" | "merge" | "rebase"; deleteBranch?: boolean; ghPath?: string } = {},
): Promise<PrMergeResult> {
  const ghBin = resolveGhBinary(opts.ghPath);
  if (!ghBin) {
    return { ok: false, message: "未检测到 GitHub CLI (gh)" };
  }
  const flag =
    opts.method === "merge" ? "--merge" : opts.method === "rebase" ? "--rebase" : "--squash";
  const args = ["pr", "merge", flag, ...(opts.deleteBranch ? ["--delete-branch"] : [])];
  const res = await runGh(workdir, ghBin, args);
  if (!res.ok) {
    return {
      ok: false,
      message: `合并 PR 失败：${(res.stderr || res.stdout).trim().slice(0, 300)}`,
    };
  }
  return { ok: true, message: "已通过 gh pr merge 合并 PR" };
}

export async function cleanupWorktree(
  projectRoot: string,
  worktreePath: string,
  branchName?: string | null,
  force = true,
): Promise<void> {
  if ((await isGitRepo(projectRoot)) && existsSync(worktreePath)) {
    const args = ["worktree", "remove", ...(force ? ["--force"] : []), worktreePath];
    const res = await runGit(projectRoot, args, { allowFailure: true });
    if (!res.ok) {
      logger.warn(
        { worktreePath, stderr: res.stderr.trim().slice(0, 200) },
        "git worktree remove failed; falling back to directory delete",
      );
      rmSync(worktreePath, { recursive: true, force: true });
      await runGit(projectRoot, ["worktree", "prune"], { allowFailure: true });
    }
  } else if (existsSync(worktreePath)) {
    rmSync(worktreePath, { recursive: true, force: true });
  }
  if (await isGitRepo(projectRoot)) {
    const prune = await runGit(projectRoot, ["worktree", "prune"], { allowFailure: true });
    if (!prune.ok) {
      logger.warn(
        { projectRoot, stderr: prune.stderr.trim().slice(0, 200) },
        "git worktree prune failed after cleanup",
      );
    }
    if (branchName && branchName.startsWith("conflux/")) {
      const del = await runGit(projectRoot, ["branch", "-D", branchName], { allowFailure: true });
      if (!del.ok) {
        logger.warn(
          { projectRoot, branchName, stderr: del.stderr.trim().slice(0, 200) },
          "branch deletion failed after worktree cleanup; branch may linger",
        );
      }
    }
  }
}

/**
 * Refusal thrown when a destructive worktree operation targets a dirty tree
 * without an explicit `force`. Carries the machine-readable `WORKTREE_DIRTY`
 * code plus the dirty file count (null when dirtiness could not be verified)
 * so HTTP routes can answer with a structured 409 instead of the generic
 * conflict body — both shapes expose the same force escape hatch in the UI.
 */
export class WorktreeDirtyError extends Error {
  readonly statusCode = 409;
  readonly code = "WORKTREE_DIRTY";
  readonly dirtyCount: number | null;

  constructor(dirtyCount: number | null, detail?: string) {
    super(
      dirtyCount !== null
        ? `Worktree 有 ${dirtyCount} 个文件未提交，已阻止清理以保护未提交改动`
        : `无法确认 Worktree 是否有未提交改动，已拒绝清理${detail ? `（${detail}）` : ""}`,
    );
    this.name = "WorktreeDirtyError";
    this.dirtyCount = dirtyCount;
  }
}

/**
 * Count uncommitted files (staged, unstaged, untracked; `.conflux-worktrees/`
 * excluded) in a working directory. Fails CLOSED: when the directory exists
 * but `git status` cannot run (stale index.lock, corrupted index, dubious
 * ownership, non-repo), it throws `WorktreeDirtyError` with a null count
 * instead of reporting 0 — crashed-git states correlate with exactly the dirty
 * trees this guard exists to protect, so an unverifiable worktree must never
 * be treated as clean. A missing directory has nothing left to protect and
 * reports 0.
 */
export async function countWorktreeDirtyFiles(workdir: string): Promise<number> {
  if (!existsSync(workdir)) return 0;
  const res = await runGit(workdir, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-uall"], {
    allowFailure: true,
  });
  if (!res.ok) {
    throw new WorktreeDirtyError(
      null,
      `git status 失败：${(res.stderr || res.stdout).trim().slice(0, 200) || "无输出"}`,
    );
  }
  return parsePorcelainStatus(res.stdout).length;
}

export interface CheckpointSnapshot {
  refName: string;
  treeSha: string;
  commitSha: string;
}

/**
 * Create an invisible Git snapshot of the entire working tree (tracked + untracked)
 * using a throwaway GIT_INDEX_FILE. Leaves the user's staging area, HEAD, git log,
 * and git stash 100% untouched.
 */
export async function createInvisibleCheckpoint(
  workdir: string,
  threadId: string,
  runId: number | string,
): Promise<CheckpointSnapshot | null> {
  if (!(await isGitRepo(workdir))) return null;
  const headRes = await runGit(workdir, ["rev-parse", "--verify", "HEAD"], { allowFailure: true });
  if (!headRes.ok || !headRes.stdout.trim()) return null;
  const headSha = headRes.stdout.trim();

  const tempIndex = join(tmpdir(), `conflux-idx-${randomUUID()}.index`);
  const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
  try {
    // Seed temporary index from HEAD, then capture full working tree minus .conflux-worktrees.
    await runGit(workdir, ["read-tree", headSha], { env });
    await runGit(workdir, ["add", "-A", "--", ".", ":!.conflux-worktrees"], { env, allowFailure: true });
    const treeRes = await runGit(workdir, ["write-tree"], { env });
    const treeSha = treeRes.stdout.trim();
    if (!treeSha) return null;

    const commitRes = await runGit(
      workdir,
      [
        "-c",
        "user.name=Conflux Checkpoint",
        "-c",
        "user.email=checkpoint@conflux.local",
        "commit-tree",
        treeSha,
        "-p",
        headSha,
        "-m",
        `conflux invisible checkpoint ${threadId}/${runId}`,
      ],
      { env },
    );
    const commitSha = commitRes.stdout.trim();
    const safeThread = threadId.replace(/[^A-Za-z0-9._-]/g, "_");
    const refName = `refs/conflux/checkpoints/${safeThread}/${runId}`;
    await runGit(workdir, ["update-ref", refName, commitSha]);
    return { refName, treeSha, commitSha };
  } catch (err) {
    logger.warn({ err, workdir, threadId, runId }, "invisible checkpoint creation skipped");
    return null;
  } finally {
    rmSync(tempIndex, { force: true });
  }
}

/**
 * Restore a working directory exactly to a previously captured invisible checkpoint,
 * removing untracked files added after the checkpoint while preserving `.git` and
 * `.conflux-worktrees/` and leaving `HEAD` / `git log` / `git stash` untouched.
 */
export async function rollbackToCheckpoint(workdir: string, refName: string): Promise<void> {
  if (!(await isGitRepo(workdir))) {
    throw Object.assign(new Error("工作目录不是 Git 仓库，无法回滚快照"), { statusCode: 400 });
  }
  const verify = await runGit(workdir, ["rev-parse", "--verify", refName], { allowFailure: true });
  if (!verify.ok) {
    throw Object.assign(new Error(`快照引用不存在：${refName}`), { statusCode: 404 });
  }
  const snapCommit = verify.stdout.trim();
  const snapTree = (await runGit(workdir, ["rev-parse", `${snapCommit}^{tree}`])).stdout.trim();

  // Compute files present now (excluding .conflux-worktrees) vs files in the snapshot tree.
  const statusNow = await getGitStatus(workdir);
  const currentUntracked = statusNow.files
    .filter((f) => f.status === "untracked")
    .map((f) => f.path);

  const snapListRes = await runGit(workdir, ["ls-tree", "-r", "--name-only", snapTree]);
  const snapFiles = new Set(
    snapListRes.stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  );

  // Remove untracked files created after the checkpoint.
  for (const relPath of currentUntracked) {
    if (!snapFiles.has(relPath)) {
      const full = resolve(workdir, relPath);
      const check = relative(resolve(workdir), full);
      if (!isRelativeEscape(check) && !relPath.startsWith(".conflux-worktrees")) {
        rmSync(full, { recursive: true, force: true });
      }
    }
  }

  // Restore snapshot files into working tree using a temporary index so the user's real index stays clean.
  const tempIndex = join(tmpdir(), `conflux-restore-${randomUUID()}.index`);
  const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
  try {
    await runGit(workdir, ["read-tree", snapTree], { env });
    await runGit(workdir, ["checkout-index", "-a", "-f"], { env });
  } finally {
    rmSync(tempIndex, { force: true });
  }

  // Remove tracked files that did not exist in the snapshot tree.
  const trackedNow = (await runGit(workdir, ["ls-files"])).stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const relPath of trackedNow) {
    if (!snapFiles.has(relPath)) {
      const full = resolve(workdir, relPath);
      const check = relative(resolve(workdir), full);
      if (!isRelativeEscape(check)) {
        rmSync(full, { force: true });
      }
    }
  }
}

/** Delete all internal checkpoint refs created for a thread. */
export async function deleteThreadCheckpoints(workdir: string, threadId: string): Promise<number> {
  if (!(await isGitRepo(workdir))) return 0;
  const safeThread = threadId.replace(/[^A-Za-z0-9._-]/g, "_");
  const prefix = `refs/conflux/checkpoints/${safeThread}/`;
  const listed = await runGit(workdir, ["for-each-ref", "--format=%(refname)", prefix], {
    allowFailure: true,
  });
  if (!listed.ok) {
    logger.warn(
      { workdir, threadId, stderr: listed.stderr.trim().slice(0, 200) },
      "checkpoint ref listing failed; refs may linger",
    );
    return 0;
  }
  let removed = 0;
  for (const ref of listed.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
    const res = await runGit(workdir, ["update-ref", "-d", ref], { allowFailure: true });
    if (res.ok) removed++;
    else {
      logger.warn(
        { ref, stderr: res.stderr.trim().slice(0, 200) },
        "checkpoint ref deletion failed; ref may linger",
      );
    }
  }
  return removed;
}
