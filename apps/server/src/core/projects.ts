import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import type { Project, ProjectFileMatch } from "@conflux/shared";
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

function getNormalizedProjects(db: DB): NormalizedProjectEntry[] {
  let entries = projectIndexCache.get(db);
  if (!entries) {
    entries = listProjects(db).map((project) => {
      const normRoot = normalizePathKey(project.root_path);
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
  const target = normalizePathKey(rootPath);
  for (const entry of getNormalizedProjects(db)) {
    if (entry.normRoot === target) return entry.project;
  }
  return null;
}

export function createProject(
  db: DB,
  input: { root_path: string; name?: string },
): Project {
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
    const isGit = isGitRepo(absPath);
    const defaultBranch = isGit ? getDefaultBranch(absPath) : null;
    const nextName = input.name?.trim() || existing.name;
    db.prepare(
      `UPDATE projects SET name = ?, default_branch = ?, is_git_repo = ?, updated_at = ? WHERE id = ?`,
    ).run(nextName, defaultBranch, isGit ? 1 : 0, nowIso(), existing.id);
    invalidateProjectCache(db);
    return getProject(db, existing.id)!;
  }

  const isGit = isGitRepo(absPath);
  const defaultBranch = isGit ? getDefaultBranch(absPath) : null;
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
 * Find an already-registered Project matching this directory (exact path or a
 * subdir of a project root) WITHOUT creating one. Used by passive discovery:
 * observed external sessions must never mint junk project rows.
 */
export function findExistingProjectForDir(db: DB, dir: string | null | undefined): Project | null {
  if (!dir?.trim()) return null;
  const abs = resolve(dir.trim());
  const norm = normalizePathKey(abs);
  const entries = getNormalizedProjects(db);
  for (const entry of entries) {
    if (entry.normRoot === norm) return entry.project;
  }
  for (const entry of entries) {
    if (norm.startsWith(entry.normPrefixSlash) || norm.startsWith(entry.normPrefixBackslash)) {
      return entry.project;
    }
  }
  return null;
}

/**
 * Find or automatically create a Project for an external MCP session's project_dir.
 * Returns null when the directory does not exist on disk.
 */
export function ensureProjectForDir(db: DB, dir: string | null | undefined): Project | null {
  if (!dir?.trim()) return null;
  const abs = resolve(dir.trim());
  const existing = findExistingProjectForDir(db, abs);
  if (existing) return existing;
  if (!existsSync(abs) || !statSync(abs).isDirectory()) return null;
  return createProject(db, { root_path: abs });
}

export function deleteProject(db: DB, id: number): boolean {
  const res = db.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
  if (res.changes > 0) {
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
  fileIndexCache.set(absRoot, { at: now, rootMtimeMs, maxScanned, files });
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
