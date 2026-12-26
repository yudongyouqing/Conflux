import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type {
  DiscoveredProjectCandidate,
  Project,
  ProjectFileMatch,
  RuntimeId,
} from "@conflux/shared";
import { nowIso, type DB } from "./db.js";
import { getDefaultBranch, isGitRepo, normalizePathKey } from "./git-worktree.js";
import { publishLiveEvent } from "./event-bus.js";

interface ProjectRow {
  id: number;
  name: string;
  root_path: string;
  default_branch: string | null;
  is_git_repo: number;
  created_at: string;
  updated_at: string;
}

function toProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    root_path: row.root_path,
    default_branch: row.default_branch,
    is_git_repo: row.is_git_repo === 1,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listProjects(db: DB): Project[] {
  const rows = db
    .prepare(`SELECT * FROM projects ORDER BY updated_at DESC, id DESC`)
    .all() as ProjectRow[];
  return rows.map(toProject);
}

export function getProject(db: DB, id: number): Project | null {
  const row = db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id) as ProjectRow | undefined;
  return row ? toProject(row) : null;
}

interface NormalizedProjectEntry {
  project: Project;
  normRoot: string;
  normPrefixSlash: string;
  normPrefixBackslash: string;
}

const projectIndexCache = new WeakMap<DB, NormalizedProjectEntry[]>();

export function invalidateProjectCache(db: DB): void {
  projectIndexCache.delete(db);
}

function safeRealpath(p: string): string {
  try {
    return typeof realpathSync.native === "function" ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function getNormalizedProjects(db: DB): NormalizedProjectEntry[] {
  let entries = projectIndexCache.get(db);
  if (!entries) {
    entries = listProjects(db).map((project) => {
      const normRoot = normalizePathKey(safeRealpath(project.root_path));
      return {
        project,
        normRoot,
        normPrefixSlash: `${normRoot}/`,
        normPrefixBackslash: `${normRoot}\\`,
      };
    });
    projectIndexCache.set(db, entries);
  }
  return entries;
}

export function findProjectByPath(db: DB, rootPath: string): Project | null {
  const target = normalizePathKey(safeRealpath(rootPath));
  for (const entry of getNormalizedProjects(db)) {
    if (entry.normRoot === target) return entry.project;
  }
  return null;
}

export async function createProject(
  db: DB,
  input: { root_path: string; name?: string },
): Promise<Project> {
  const trimmed = input.root_path?.trim();
  if (!trimmed) {
    throw Object.assign(new Error("root_path is required"), { statusCode: 400 });
  }
  const absPath = resolve(trimmed);
  if (!existsSync(absPath) || !statSync(absPath).isDirectory()) {
    throw Object.assign(new Error(`项目目录不存在或不是文件夹：${absPath}`), { statusCode: 400 });
  }

  const existing = findProjectByPath(db, absPath);
  if (existing) {
    const isGit = await isGitRepo(absPath);
    const defaultBranch = isGit ? await getDefaultBranch(absPath) : null;
    const nextName = input.name?.trim() || existing.name;
    db.prepare(
      `UPDATE projects SET name = ?, default_branch = ?, is_git_repo = ?, updated_at = ? WHERE id = ?`,
    ).run(nextName, defaultBranch, isGit ? 1 : 0, nowIso(), existing.id);
    invalidateProjectCache(db);
    return getProject(db, existing.id)!;
  }

  const isGit = await isGitRepo(absPath);
  const defaultBranch = isGit ? await getDefaultBranch(absPath) : null;
  const name = input.name?.trim() || basename(absPath) || absPath;
  const now = nowIso();
  const res = db
    .prepare(
      `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(name, absPath, defaultBranch, isGit ? 1 : 0, now, now);
  invalidateProjectCache(db);
  const project = getProject(db, Number(res.lastInsertRowid))!;
  publishLiveEvent({
    type: "project.updated",
    project_id: project.id,
    payload: { action: "created", project },
  });
  return project;
}

/**
 * Find an already-registered Project matching this directory (exact path,
 * subdir of a project root, or git linked worktree of a registered repo)
 * WITHOUT creating one. Used by passive discovery and external MCP/hook
 * registration so observed/hook sessions never mint junk project rows.
 */
export function findExistingProjectForDir(db: DB, dir: string | null | undefined): Project | null {
  if (!dir?.trim()) return null;
  const abs = resolve(dir.trim());
  const entries = getNormalizedProjects(db);
  const matchNormalized = (candidate: string): Project | null => {
    const norm = normalizePathKey(safeRealpath(candidate));
    for (const entry of entries) {
      if (entry.normRoot === norm) return entry.project;
    }
    for (const entry of entries) {
      if (norm.startsWith(entry.normPrefixSlash) || norm.startsWith(entry.normPrefixBackslash)) {
        return entry.project;
      }
    }
    return null;
  };
  const direct = matchNormalized(abs);
  if (direct) return direct;
  const canonical = resolveCanonicalProjectRoot(abs);
  if (canonical !== abs) {
    return matchNormalized(canonical);
  }
  return null;
}

/**
 * Find or create a Project for an explicit user action (new thread or explicit
 * archive import). Git linked worktrees are normalized back to their main
 * repository root so temporary worktrees never mint standalone project rows.
 * Returns null when the directory does not exist on disk.
 */
export async function ensureProjectForDir(
  db: DB,
  dir: string | null | undefined,
): Promise<Project | null> {
  if (!dir?.trim()) return null;
  const abs = resolve(dir.trim());
  const existing = findExistingProjectForDir(db, abs);
  if (existing) return existing;
  const canonical = resolveCanonicalProjectRoot(abs);
  const target =
    existsSync(canonical) && statSync(canonical).isDirectory() ? canonical : abs;
  if (!existsSync(target) || !statSync(target).isDirectory()) return null;
  return createProject(db, { root_path: target });
}

export function deleteProject(db: DB, id: number): boolean {
  const res = db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
  if (res.changes > 0) {
    // The project's plugin enable/trust slots die with it; leaving orphaned
    // rows would resurrect stale state for a future project reusing the id
    // and block same-id plugins from ever cleaning their settings.
    db.prepare(`DELETE FROM plugin_states WHERE scope = 'project' AND project_id = ?`).run(id);
    invalidateProjectCache(db);
    publishLiveEvent({
      type: "project.updated",
      project_id: id,
      payload: { action: "deleted", project_id: id },
    });
    return true;
  }
  return false;
}

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".conflux-worktrees",
  ".worktrees",
  "coverage",
  "__pycache__",
  ".venv",
  "target",
]);

interface IndexedFileEntry {
  path: string;
  name: string;
  lowerRel: string;
  lowerName: string;
  depth: number;
}

interface FileIndexCacheEntry {
  at: number;
  rootMtimeMs: number;
  maxScanned: number;
  files: IndexedFileEntry[];
}

const FILE_INDEX_TTL_MS = 10_000;
const FILE_INDEX_MAX_ROOTS = 16;
const fileIndexCache = new Map<string, FileIndexCacheEntry>();

function getIndexedProjectFiles(absRoot: string, maxScanned: number): IndexedFileEntry[] {
  let rootMtimeMs: number;
  try {
    rootMtimeMs = statSync(absRoot).mtimeMs;
  } catch {
    return [];
  }
  const now = Date.now();
  const cached = fileIndexCache.get(absRoot);
  if (
    cached &&
    now - cached.at < FILE_INDEX_TTL_MS &&
    cached.rootMtimeMs === rootMtimeMs &&
    cached.maxScanned >= maxScanned
  ) {
    return cached.files.length > maxScanned ? cached.files.slice(0, maxScanned) : cached.files;
  }

  const files: IndexedFileEntry[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 8 || files.length >= maxScanned) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (files.length >= maxScanned) break;
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) {
          walk(join(dir, ent.name), depth + 1);
        }
        continue;
      }
      if (!ent.isFile()) continue;
      const rel = relative(absRoot, join(dir, ent.name)).replace(/\\/g, "/");
      files.push({
        path: rel,
        name: ent.name,
        lowerRel: rel.toLowerCase(),
        lowerName: ent.name.toLowerCase(),
        depth,
      });
    }
  };
  walk(absRoot, 0);

  if (fileIndexCache.size >= FILE_INDEX_MAX_ROOTS && !fileIndexCache.has(absRoot)) {
    const oldestKey = fileIndexCache.keys().next().value;
    if (oldestKey !== undefined) fileIndexCache.delete(oldestKey);
  }
  fileIndexCache.set(absRoot, { at: Date.now(), rootMtimeMs, maxScanned, files });
  return files;
}

/** Fast bounded file walker with short-lived pre-lowercased index for `@` autocomplete. */
export function searchProjectFiles(
  rootDir: string,
  query = "",
  limit = 30,
  maxScanned = 3000,
): ProjectFileMatch[] {
  if (!existsSync(rootDir)) return [];
  const q = query.trim().toLowerCase();
  const absRoot = resolve(rootDir);
  const files = getIndexedProjectFiles(absRoot, maxScanned);
  const scored: Array<{ match: ProjectFileMatch; score: number }> = [];

  for (const f of files) {
    if (!q) {
      scored.push({ match: { path: f.path, name: f.name }, score: 100 - f.depth });
    } else if (f.lowerName === q) {
      scored.push({ match: { path: f.path, name: f.name }, score: 1000 });
    } else if (f.lowerName.startsWith(q)) {
      scored.push({ match: { path: f.path, name: f.name }, score: 800 - f.path.length });
    } else if (f.lowerRel.includes(q)) {
      scored.push({ match: { path: f.path, name: f.name }, score: 500 - f.path.length });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.match.path.localeCompare(b.match.path));
  return scored.slice(0, Math.max(1, Math.min(limit, 100))).map((s) => s.match);
}

const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;

// ---- Pure-filesystem git inspection for discovery hot paths ----
// Every unregistered candidate used to cost two `git.exe` subprocesses
// (isGitRepo + getDefaultBranch); these helpers answer both from plain fs
// reads so scanning dozens of workdirs stays well under a millisecond each.

const GIT_INSPECT_TTL_MS = 60_000;
const GIT_INSPECT_MAX_ENTRIES = 512;

export interface GitRepoInspectResult {
  isGit: boolean;
  defaultBranch: string | null;
}

const gitInspectCache = new Map<string, { at: number } & GitRepoInspectResult>();

function readUtf8Safe(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Parse the branch out of a symbolic-ref file (`ref: refs/heads/x` / `ref: refs/remotes/origin/x`). */
function parseSymbolicRefBranch(content: string | null): string | null {
  if (!content) return null;
  const m = content.match(/^ref:\s*refs\/(?:remotes\/origin|heads)\/(\S+)\s*$/m);
  return m ? m[1] : null;
}

/**
 * Resolve the `.git` entry for `dir` itself (not ancestors): a real directory
 * for plain clones, or the `gitdir:` target for worktree/submodule gitfile
 * links. Returns null when `dir` carries no `.git` entry at all.
 */
function resolveLocalGitDir(dir: string): string | null {
  const dotGit = join(dir, ".git");
  let st;
  try {
    st = statSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return dotGit;
  if (st.isFile()) {
    const link = readUtf8Safe(dotGit)?.match(/^gitdir:\s*(\S+)/m);
    return link ? resolve(dir, link[1]) : null;
  }
  return null;
}

function inspectGitRepoFs(absPath: string): GitRepoInspectResult {
  let dir = resolve(absPath);
  for (;;) {
    const gitDir = resolveLocalGitDir(dir);
    if (gitDir) {
      // Linked worktrees keep shared refs (origin/HEAD) in the common dir.
      let refDir = gitDir;
      const common = readUtf8Safe(join(gitDir, "commondir"))?.trim();
      if (common) refDir = resolve(gitDir, common);
      const originHead = readUtf8Safe(join(refDir, "refs", "remotes", "origin", "HEAD"));
      const defaultBranch =
        parseSymbolicRefBranch(originHead) ??
        parseSymbolicRefBranch(readUtf8Safe(join(refDir, "HEAD")));
      return { isGit: true, defaultBranch };
    }
    const parent = dirname(dir);
    if (parent === dir) return { isGit: false, defaultBranch: null };
    dir = parent;
  }
}

/**
 * Fast git repo probe behind a short TTL cache: pure filesystem reads (walk up
 * to `.git`, parse symbolic refs) answer both `isGit` and `defaultBranch`
 * without spawning `git`; only an unparseable HEAD layout in a real repo falls
 * back to one bounded `getDefaultBranch` subprocess, whose result is cached too.
 */
export async function inspectGitRepoFast(absPath: string): Promise<GitRepoInspectResult> {
  const key = normalizePathKey(absPath);
  const now = Date.now();
  const cached = gitInspectCache.get(key);
  if (cached && now - cached.at < GIT_INSPECT_TTL_MS) {
    return { isGit: cached.isGit, defaultBranch: cached.defaultBranch };
  }
  let result = inspectGitRepoFs(absPath);
  if (result.isGit && result.defaultBranch === null) {
    const fallback = await getDefaultBranch(absPath);
    if (fallback) result = { isGit: true, defaultBranch: fallback };
  }
  if (gitInspectCache.size >= GIT_INSPECT_MAX_ENTRIES && !gitInspectCache.has(key)) {
    const oldestKey = gitInspectCache.keys().next().value;
    if (oldestKey !== undefined) gitInspectCache.delete(oldestKey);
  }
  gitInspectCache.set(key, { at: Date.now(), ...result });
  return result;
}

function stripWorktreeSuffix(dirPath: string): string {
  const match = dirPath.match(/[\\/]\.(?:conflux-worktrees|worktrees)(?:[\\/]|$)/i);
  if (match && typeof match.index === "number" && match.index > 0) {
    return dirPath.slice(0, match.index).replace(/[\\/]+$/, "");
  }
  return dirPath;
}

/**
 * Resolve a directory that lives inside a git linked worktree back to its main
 * repository root using pure filesystem reads (`.git` gitfile -> `commondir`),
 * falling back to stripping `.worktrees` / `.conflux-worktrees` path segments.
 * Submodules (which lack `commondir`) and regular repos are returned unchanged.
 */
export function resolveCanonicalProjectRoot(dirPath: string): string {
  const trimmed = dirPath.trim();
  if (!trimmed) return trimmed;
  let dir = resolve(trimmed);
  for (;;) {
    const gitDir = resolveLocalGitDir(dir);
    if (gitDir) {
      const common = readUtf8Safe(join(gitDir, "commondir"))?.trim();
      if (common) {
        const commonGitDir = resolve(gitDir, common);
        if (basename(commonGitDir).toLowerCase() === ".git") {
          const mainRoot = dirname(commonGitDir);
          if (mainRoot && mainRoot !== commonGitDir) return mainRoot;
        }
      }
      break;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const stripped = stripWorktreeSuffix(resolve(trimmed));
  return stripped || resolve(trimmed);
}

/** Identify non-project system / dot / temp directories to keep discovery clean. */
export function isNoiseProjectDir(dirPath: string, isGit: boolean): boolean {
  if (isGit) return false;
  const normalized = dirPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) return true;
  const lower = normalized.toLowerCase();
  if (/^[a-z]:\/users\/[^/]+$/i.test(normalized)) return true;
  if (/^\/(?:users|home)\/[^/]+$/i.test(normalized)) return true;
  if (lower === "/root") return true;
  const leaf = lower.split("/").pop() ?? "";
  if (
    leaf === ".codex" ||
    leaf === ".claude" ||
    leaf === ".gemini" ||
    leaf === ".cursor" ||
    leaf === ".config" ||
    leaf === ".muiltchat" ||
    leaf === ".conflux"
  ) {
    return true;
  }
  if (
    lower === "/tmp" ||
    lower === "/var/tmp" ||
    lower.includes("/appdata/local/temp") ||
    lower.includes("/appdata/local/programs/") ||
    lower.includes("/appdata/roaming/") ||
    lower.includes("/program files/windowsapps/") ||
    lower.includes("/program files/") ||
    lower.includes("/program files (x86)/") ||
    lower.startsWith("/applications/") ||
    lower.includes(".app/contents/") ||
    lower.includes("/.gemini/antigravity")
  ) {
    return true;
  }
  return false;
}

export interface ProjectDiscoverySessionSource {
  runtime: RuntimeId;
  cwd: string;
  last_activity_at: string;
}

/**
 * Aggregate candidate local project directories from registered projects,
 * observed/managed threads in SQLite, and scanner-discovered local sessions.
 * Noise and non-existent directories are omitted unless already registered.
 */
export async function discoverProjectCandidates(
  db: DB,
  discoveredSessions: ProjectDiscoverySessionSource[] = [],
): Promise<DiscoveredProjectCandidate[]> {
  const now = Date.now();
  const byKey = new Map<
    string,
    {
      root_path: string;
      name: string;
      is_git_repo: boolean;
      default_branch: string | null;
      project_id: number | null;
      runtimes: Set<RuntimeId>;
      session_count: number;
      recent_session_count: number;
      last_activity_ts: number;
      last_activity_at: string | null;
    }
  >();

  const ensureEntry = async (
    rawPath: string,
    registered?: Project | null,
  ): Promise<ReturnType<typeof byKey.get>> => {
    const cleaned = resolveCanonicalProjectRoot(rawPath.trim());
    if (!cleaned) return undefined;
    const absPath = resolve(cleaned);
    const key = normalizePathKey(absPath);
    const existing = byKey.get(key);
    if (existing) {
      if (registered && existing.project_id === null) {
        existing.project_id = registered.id;
        existing.name = registered.name;
      }
      return existing;
    }

    if (!registered) {
      try {
        if (!existsSync(absPath) || !statSync(absPath).isDirectory()) return undefined;
      } catch {
        return undefined;
      }
    }

    let isGit: boolean;
    let defaultBranch: string | null;
    if (registered) {
      isGit = registered.is_git_repo;
      defaultBranch = registered.default_branch;
    } else {
      const inspected = await inspectGitRepoFast(absPath);
      isGit = inspected.isGit;
      defaultBranch = inspected.defaultBranch;
    }
    if (!registered && isNoiseProjectDir(absPath, isGit)) {
      return undefined;
    }
    const entry = {
      root_path: registered?.root_path ?? absPath,
      name: registered?.name || basename(absPath) || absPath,
      is_git_repo: isGit,
      default_branch: defaultBranch,
      project_id: registered?.id ?? null,
      runtimes: new Set<RuntimeId>(),
      session_count: 0,
      recent_session_count: 0,
      last_activity_ts: registered ? Date.parse(registered.updated_at) || 0 : 0,
      last_activity_at: registered?.updated_at ?? null,
    };
    byKey.set(key, entry);
    return entry;
  };

  for (const project of listProjects(db)) {
    await ensureEntry(project.root_path, project);
  }

  // Pull existing local threads from DB for runtime + recency signals.
  const threadRows = db
    .prepare(
      `SELECT workdir, runtime, COALESCE(last_seen_at, updated_at) AS ts
       FROM agent_threads
       WHERE workdir IS NOT NULL AND workdir != ''`,
    )
    .all() as Array<{ workdir: string; runtime: RuntimeId; ts: string }>;

  for (const row of threadRows) {
    const entry = await ensureEntry(row.workdir);
    if (!entry) continue;
    entry.runtimes.add(row.runtime);
    const ts = Date.parse(row.ts) || 0;
    if (ts > entry.last_activity_ts) {
      entry.last_activity_ts = ts;
      entry.last_activity_at = row.ts;
    }
  }

  // Aggregate scanner-discovered local sessions (importable session counts).
  for (const session of discoveredSessions) {
    if (!session.cwd?.trim()) continue;
    const entry = await ensureEntry(session.cwd);
    if (!entry) continue;
    entry.runtimes.add(session.runtime);
    entry.session_count += 1;
    const ts = Date.parse(session.last_activity_at) || 0;
    if (ts > 0 && now - ts <= SEVEN_DAYS_MS) {
      entry.recent_session_count += 1;
    }
    if (ts > entry.last_activity_ts) {
      entry.last_activity_ts = ts;
      entry.last_activity_at = session.last_activity_at;
    }
  }

  const out: DiscoveredProjectCandidate[] = Array.from(byKey.values()).map((e) => ({
    root_path: e.root_path,
    name: e.name,
    is_git_repo: e.is_git_repo,
    default_branch: e.default_branch,
    project_id: e.project_id,
    runtimes: Array.from(e.runtimes),
    session_count: e.session_count,
    recent_session_count: e.recent_session_count,
    last_activity_at: e.last_activity_at,
  }));

  out.sort((a, b) => {
    const aPinned = a.project_id !== null ? 0 : 1;
    const bPinned = b.project_id !== null ? 0 : 1;
    if (aPinned !== bPinned) return aPinned - bPinned;
    const aTs = Date.parse(a.last_activity_at ?? "") || 0;
    const bTs = Date.parse(b.last_activity_at ?? "") || 0;
    if (aTs !== bTs) return bTs - aTs;
    if (a.session_count !== b.session_count) return b.session_count - a.session_count;
    return a.name.localeCompare(b.name);
  });

  return out;
}
