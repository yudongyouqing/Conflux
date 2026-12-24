import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type {
  DeploySkillRequest,
  SkillAgent,
  SkillContentResponse,
  SkillDeployment,
  SkillInventoryEntry,
  SkillInventoryResponse,
  SkillProjectTarget,
  SkillScope,
  ToggleSkillRequest,
} from "@conflux/shared";
import type { DB } from "./db.js";
import { listProjects } from "./projects.js";
import { isPathInside, normKey } from "./plugins.js";
import { logger } from "../log.js";

export interface SkillManagerOptions {
  /** Override user home directory (used by tests to avoid touching real ~). */
  homeDir?: string;
}

interface AllowedSkillRoot {
  agent: SkillAgent;
  scope: SkillScope;
  projectId: number | null;
  projectName: string | null;
  projectRoot: string | null;
  enabledDir: string;
  disabledDir: string;
}

const VALID_AGENTS = new Set<SkillAgent>(["shared", "claude", "codex", "antigravity"]);

export function isValidSkillAgent(value: unknown): value is SkillAgent {
  return typeof value === "string" && VALID_AGENTS.has(value as SkillAgent);
}

export function isValidSkillScope(value: unknown): value is SkillScope {
  return value === "global" || value === "project";
}

function hashSkillContent(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n");
  return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 12);
}

/** Parse YAML frontmatter (`name` and `description`) from a SKILL.md document. */
export function parseSkillFrontmatter(
  content: string,
  fallbackName: string,
): { name: string; description: string } {
  const normalized = content.replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---/);
  if (!match) {
    return { name: fallbackName, description: "" };
  }
  const block = match[1];
  const lines = block.split("\n");
  let name = "";
  let description = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const kv = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    let val = kv[2].trim();
    if (val === ">" || val === "|" || val === ">-" || val === "|-") {
      const chunks: string[] = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i += 1;
        chunks.push(lines[i].trim());
      }
      val = chunks.join(" ").trim();
    } else if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1).trim();
    }
    if (key === "name" && val) name = val;
    if (key === "description" && val) description = val;
  }

  return {
    name: name || fallbackName,
    description,
  };
}

function skillSubdirsForAgent(agent: SkillAgent, scope: SkillScope): string[] {
  if (agent === "shared") return [join(".agents", "skills")];
  if (agent === "claude") return [join(".claude", "skills")];
  if (agent === "codex") return [join(".codex", "skills")];
  if (scope === "global") {
    return [
      join(".gemini", "skills"),
      join(".gemini", "antigravity", "skills"),
      join(".gemini", "antigravity-cli", "skills"),
    ];
  }
  return [join(".gemini", "skills"), join(".gemini", "antigravity", "skills")];
}

function disabledSiblingDir(enabledDir: string): string {
  return join(dirname(enabledDir), ".skills-disabled");
}

function buildAllowedRoots(db: DB, opts: SkillManagerOptions = {}): {
  roots: AllowedSkillRoot[];
  projects: SkillProjectTarget[];
} {
  const home = resolve(opts.homeDir ?? homedir());
  const roots: AllowedSkillRoot[] = [];
  const agents: SkillAgent[] = ["shared", "claude", "codex", "antigravity"];

  for (const agent of agents) {
    for (const rel of skillSubdirsForAgent(agent, "global")) {
      const enabledDir = join(home, rel);
      roots.push({
        agent,
        scope: "global",
        projectId: null,
        projectName: null,
        projectRoot: null,
        enabledDir,
        disabledDir: disabledSiblingDir(enabledDir),
      });
    }
  }

  const dbProjects = listProjects(db);
  const projects: SkillProjectTarget[] = [];
  const seenRoots = new Set<string>([normKey(home)]);

  for (const proj of dbProjects) {
    if (!proj.root_path || !existsSync(proj.root_path)) continue;
    const pRoot = resolve(proj.root_path);
    const key = normKey(pRoot);
    if (seenRoots.has(key)) continue;
    seenRoots.add(key);
    projects.push({ id: proj.id, name: proj.name, root_path: pRoot });

    for (const agent of agents) {
      for (const rel of skillSubdirsForAgent(agent, "project")) {
        const enabledDir = join(pRoot, rel);
        roots.push({
          agent,
          scope: "project",
          projectId: proj.id,
          projectName: proj.name,
          projectRoot: pRoot,
          enabledDir,
          disabledDir: disabledSiblingDir(enabledDir),
        });
      }
    }
  }

  return { roots, projects };
}

function findMatchingRootForDir(
  roots: AllowedSkillRoot[],
  skillDir: string,
): { root: AllowedSkillRoot; enabled: boolean } | null {
  const resolvedDir = resolve(skillDir);
  const parentKey = normKey(dirname(resolvedDir));
  const base = basename(resolvedDir);
  if (!base || base === "." || base === "..") return null;

  for (const root of roots) {
    if (normKey(root.enabledDir) === parentKey) {
      return { root, enabled: true };
    }
    if (normKey(root.disabledDir) === parentKey) {
      return { root, enabled: false };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Realpath confinement: the lexical root match above is not enough on its own
// because a skill directory or SKILL.md may be a symlink pointing outside every
// allowed root (e.g. ~/.bashrc or a sibling directory). The gates below verify
// the real locations: cross-root links Conflux treats as legitimate
// (.claude/skills/<name> -> .agents/skills/<name>) keep working because both
// ends are allowed roots; anything escaping ALL allowed roots is rejected.
// ---------------------------------------------------------------------------

/**
 * Resolve a realpath, mapping only genuinely-missing paths (ENOENT/ENOTDIR)
 * to null. Any other failure (EPERM, EBUSY, EIO, …) throws 403 so confinement
 * fails CLOSED: swallowing it would let a transiently unresolvable path skip
 * the symlink checks and be written through.
 */
function realPathOrNull(p: string): string | null {
  try {
    return realpathSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw makeHttpErr(403, `技能路径无法解析（${code ?? "unknown"}）：${p}`);
  }
}

/** Tolerant variant for read-only scans: never throws, logs unexpected failures. */
function realPathOrNullTolerant(p: string, label: string): string | null {
  try {
    return realpathSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      logger.warn({ err, path: p }, `${label} realpath 解析失败，该根目录下的技能将被跳过`);
    }
    return null;
  }
}

/** Real locations of every allowed skill root (enabled and disabled siblings). */
function allowedRealRootDirs(roots: AllowedSkillRoot[]): string[] {
  const out: string[] = [];
  for (const root of roots) {
    for (const base of [root.enabledDir, root.disabledDir]) {
      const real = realPathOrNullTolerant(base, "skill root");
      if (real) out.push(real);
    }
  }
  return out;
}

/**
 * Reject (403) a deployment directory whose realpath escapes every allowed
 * skill root. Returns the directory's real path (or null when it does not
 * exist — missing paths are left to the caller's existence checks, mirroring
 * the lexical guard's 404 semantics).
 */
function confinedRealSkillDir(realRoots: string[], skillDir: string): string | null {
  const dirReal = realPathOrNull(skillDir);
  if (!dirReal) return null;
  if (!realRoots.some((base) => isPathInside(dirReal, base))) {
    throw makeHttpErr(403, "技能目录符号链接越出允许的技能根目录");
  }
  return dirReal;
}

/**
 * Reject (403) a SKILL.md whose realpath leaves the skill directory's real
 * path — symlinked skill files must stay inside their own deployment. Paths
 * that do not exist yet are allowed through: creation and 404 semantics stay
 * with the caller. Returns the verified real path so callers can act on the
 * file they actually checked (narrowing the check→use window).
 */
function assertSkillFileRealConfined(dirReal: string | null, skillFile: string): string | null {
  try {
    lstatSync(skillFile);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    // Exists-check failed for a transient reason (EPERM/EBUSY/…): failing
    // open here would let the write target be chosen by filesystem timing
    // instead of by policy, so fail closed like realPathOrNull does.
    throw makeHttpErr(403, `SKILL.md 无法检查（${code ?? "unknown"}）：${skillFile}`);
  }
  const fileReal = realPathOrNull(skillFile);
  if (!fileReal) {
    // Exists per lstat (e.g. a dangling symlink) but unresolvable: never serve
    // or write through it.
    throw makeHttpErr(403, "SKILL.md 无法解析（可能为失效符号链接）");
  }
  if (dirReal && !isPathInside(fileReal, dirReal)) {
    throw makeHttpErr(403, "SKILL.md 符号链接越出技能目录");
  }
  return fileReal;
}

/**
 * Reject (403) any symlink inside a skill tree whose realpath escapes every
 * allowed skill root. Needed before dereferencing copies (`cpSync` with
 * `dereference: true`): without it a normal-looking skill carrying
 * `notes.txt -> ~/.ssh/id_rsa` would materialize host file bytes into the
 * copy target. Unreadable subtrees/entries abort the walk (fail closed) — the
 * copy must not proceed past anything it could not inspect. Confined
 * cross-root links stay allowed; cycles are walked once.
 */
function assertTreeSymlinksConfined(sourceDir: string, realRoots: string[]): void {
  const visited = new Set<string>();
  const walk = (dir: string): void => {
    const dirKey = normKey(dir);
    if (visited.has(dirKey)) return;
    visited.add(dirKey);
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (err) {
      throw makeHttpErr(403, `技能目录无法枚举（${(err as NodeJS.ErrnoException)?.code ?? "unknown"}）：${dir}`);
    }
    for (const name of entries) {
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch (err) {
        throw makeHttpErr(
          403,
          `技能目录条目无法检查（${(err as NodeJS.ErrnoException)?.code ?? "unknown"}）：${full}`,
        );
      }
      if (lst.isSymbolicLink()) {
        const real = realPathOrNull(full);
        if (!real || !realRoots.some((base) => isPathInside(real, base))) {
          throw makeHttpErr(403, "技能目录内的符号链接越出允许的技能根目录");
        }
        // Follow into the confined target so nested links are checked too.
        let st;
        try {
          st = statSync(full);
        } catch {
          throw makeHttpErr(403, "技能目录内的符号链接无法解析");
        }
        if (st.isDirectory()) walk(real);
      } else if (lst.isDirectory()) {
        walk(full);
      }
    }
  };
  walk(sourceDir);
}

function scanDirectory(
  root: AllowedSkillRoot,
  dirPath: string,
  enabled: boolean,
  realRoots: string[],
): Array<{
  deployment: Omit<SkillDeployment, "sync_state">;
  description: string;
}> {
  if (!existsSync(dirPath)) return [];
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch {
    return [];
  }

  const out: Array<{
    deployment: Omit<SkillDeployment, "sync_state">;
    description: string;
  }> = [];

  for (const entryName of entries) {
    if (entryName.startsWith(".")) continue;
    const fullDir = join(dirPath, entryName);
    let lst;
    try {
      lst = lstatSync(fullDir);
    } catch {
      continue;
    }
    const isSymlink = lst.isSymbolicLink();
    let isDir = lst.isDirectory();
    if (isSymlink) {
      try {
        isDir = statSync(fullDir).isDirectory();
      } catch {
        continue;
      }
    }
    if (!isDir) continue;

    // Followed dir symlinks must still resolve inside some allowed skill root
    // (cross-root links are fine); escapes are skipped like the plugin scanner
    // skips escaping plugin symlinks, never listed or read — with a warn so a
    // hidden deployment is diagnosable instead of silently vanishing.
    const dirReal = realPathOrNullTolerant(fullDir, "skill deployment");
    if (!dirReal) continue;
    if (!realRoots.some((base) => isPathInside(dirReal, base))) {
      logger.warn({ skillDir: fullDir }, "skipping skill deployment symlink escaping allowed skill roots");
      continue;
    }

    const skillFile = join(fullDir, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    const fileReal = realPathOrNullTolerant(skillFile, "skill file");
    if (!fileReal) continue;
    if (!isPathInside(fileReal, dirReal)) {
      logger.warn({ skillFile }, "skipping skill SKILL.md symlink escaping its deployment directory");
      continue;
    }

    try {
      const st = statSync(fileReal);
      const raw = readFileSync(fileReal, "utf8");
      const meta = parseSkillFrontmatter(raw, entryName);
      const contentHash = hashSkillContent(raw);
      const id = `${root.agent}:${root.scope}:${root.projectId ?? "global"}:${enabled ? "on" : "off"}:${entryName}`;
      out.push({
        description: meta.description,
        deployment: {
          id,
          skill_name: meta.name,
          dir_name: entryName,
          agent: root.agent,
          scope: root.scope,
          project_id: root.projectId,
          project_name: root.projectName,
          project_root: root.projectRoot,
          skill_dir: fullDir,
          skill_file: skillFile,
          enabled,
          is_symlink: isSymlink,
          content_hash: contentHash,
          updated_at: new Date(st.mtimeMs).toISOString(),
        },
      });
    } catch {
      // Unreadable skill file is skipped cleanly.
    }
  }

  return out;
}

function deploymentPriority(d: Omit<SkillDeployment, "sync_state">): number {
  if (d.scope === "global" && d.agent === "shared" && d.enabled) return 0;
  if (d.scope === "global" && d.enabled) return 1;
  if (d.scope === "global") return 2;
  if (d.enabled) return 3;
  return 4;
}

/** Scan all global and project-local skill directories and return grouped inventory. */
export function listSkillInventory(
  db: DB,
  opts: SkillManagerOptions = {},
): SkillInventoryResponse {
  const { roots, projects } = buildAllowedRoots(db, opts);
  const seenSkillDirs = new Set<string>();
  const grouped = new Map<
    string,
    {
      skill_name: string;
      description: string;
      rawDeployments: Array<Omit<SkillDeployment, "sync_state">>;
    }
  >();

  const realRoots = allowedRealRootDirs(roots);
  for (const root of roots) {
    const scanned = [
      ...scanDirectory(root, root.enabledDir, true, realRoots),
      ...scanDirectory(root, root.disabledDir, false, realRoots),
    ];
    for (const item of scanned) {
      const dirKey = normKey(item.deployment.skill_dir);
      if (seenSkillDirs.has(dirKey)) continue;
      seenSkillDirs.add(dirKey);

      const logicalKey = item.deployment.skill_name.toLowerCase();
      let bucket = grouped.get(logicalKey);
      if (!bucket) {
        bucket = {
          skill_name: item.deployment.skill_name,
          description: item.description,
          rawDeployments: [],
        };
        grouped.set(logicalKey, bucket);
      } else if (!bucket.description && item.description) {
        bucket.description = item.description;
      }
      bucket.rawDeployments.push(item.deployment);
    }
  }

  const skills: SkillInventoryEntry[] = [];
  for (const bucket of grouped.values()) {
    bucket.rawDeployments.sort((a, b) => {
      const prioDiff = deploymentPriority(a) - deploymentPriority(b);
      if (prioDiff !== 0) return prioDiff;
      return a.skill_dir.localeCompare(b.skill_dir);
    });
    const canonicalHash = bucket.rawDeployments[0]?.content_hash ?? "";
    const deployments: SkillDeployment[] = bucket.rawDeployments.map((d, idx) => ({
      ...d,
      sync_state:
        idx === 0
          ? "canonical"
          : d.content_hash === canonicalHash
            ? "synced"
            : "customized",
    }));

    const agents = Array.from(new Set(deployments.map((d) => d.agent)));
    const scopes = Array.from(new Set(deployments.map((d) => d.scope)));
    const enabledCount = deployments.filter((d) => d.enabled).length;

    skills.push({
      skill_name: bucket.skill_name,
      description: bucket.description,
      agents,
      scopes,
      enabled_count: enabledCount,
      disabled_count: deployments.length - enabledCount,
      deployments,
    });
  }

  skills.sort((a, b) => a.skill_name.localeCompare(b.skill_name));
  return {
    skills,
    projects,
    scanned_at: new Date().toISOString(),
  };
}

function makeHttpErr(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

/** Read raw SKILL.md content after verifying strict confinement to allowed skill roots. */
export function readSkillContent(
  db: DB,
  skillFile: string,
  opts: SkillManagerOptions = {},
): SkillContentResponse {
  if (!skillFile || basename(skillFile) !== "SKILL.md") {
    throw makeHttpErr(400, "skill_file must point to a SKILL.md file");
  }
  const resolvedFile = resolve(skillFile);
  const { roots } = buildAllowedRoots(db, opts);
  const match = findMatchingRootForDir(roots, dirname(resolvedFile));
  if (!match) {
    throw makeHttpErr(403, "skill_file is outside allowed skill roots");
  }
  const dirReal = confinedRealSkillDir(allowedRealRootDirs(roots), dirname(resolvedFile));
  if (!existsSync(resolvedFile)) {
    throw makeHttpErr(404, "SKILL.md not found");
  }
  const target = assertSkillFileRealConfined(dirReal, resolvedFile) ?? resolvedFile;
  const st = statSync(target);
  const content = readFileSync(target, "utf8");
  return {
    skill_file: resolvedFile,
    content,
    content_hash: hashSkillContent(content),
    updated_at: new Date(st.mtimeMs).toISOString(),
  };
}

/** Atomically save updated SKILL.md content after verifying path confinement. */
export function writeSkillContent(
  db: DB,
  skillFile: string,
  content: string,
  opts: SkillManagerOptions = {},
): SkillContentResponse {
  if (!skillFile || basename(skillFile) !== "SKILL.md") {
    throw makeHttpErr(400, "skill_file must point to a SKILL.md file");
  }
  const resolvedFile = resolve(skillFile);
  const { roots } = buildAllowedRoots(db, opts);
  const match = findMatchingRootForDir(roots, dirname(resolvedFile));
  if (!match) {
    throw makeHttpErr(403, "skill_file is outside allowed skill roots");
  }
  const dirReal = confinedRealSkillDir(allowedRealRootDirs(roots), dirname(resolvedFile));
  if (!existsSync(dirname(resolvedFile))) {
    throw makeHttpErr(404, "skill directory not found");
  }
  const target = assertSkillFileRealConfined(dirReal, resolvedFile) ?? resolvedFile;
  writeFileSync(target, content, "utf8");
  const st = statSync(target);
  return {
    skill_file: resolvedFile,
    content,
    content_hash: hashSkillContent(content),
    updated_at: new Date(st.mtimeMs).toISOString(),
  };
}

/**
 * Deploy a skill to another Agent or Project as an independent recursive Copy.
 * Dereferences symlinks so the target copy is always self-contained.
 */
export function deploySkillCopy(
  db: DB,
  req: DeploySkillRequest,
  opts: SkillManagerOptions = {},
): { target_dir: string; target_file: string; overwritten: boolean } {
  if (!isValidSkillAgent(req.target_agent)) {
    throw makeHttpErr(400, "invalid target_agent");
  }
  if (!isValidSkillScope(req.target_scope)) {
    throw makeHttpErr(400, "invalid target_scope");
  }
  if (!req.source_dir?.trim()) {
    throw makeHttpErr(400, "source_dir is required");
  }

  const resolvedSource = resolve(req.source_dir);
  const { roots, projects } = buildAllowedRoots(db, opts);
  const sourceMatch = findMatchingRootForDir(roots, resolvedSource);
  if (!sourceMatch) {
    throw makeHttpErr(403, "source_dir is outside allowed skill roots");
  }
  const realRoots = allowedRealRootDirs(roots);
  const sourceDirReal = confinedRealSkillDir(realRoots, resolvedSource);
  const sourceSkillFile = join(resolvedSource, "SKILL.md");
  if (!existsSync(sourceSkillFile)) {
    throw makeHttpErr(404, "source_dir does not contain SKILL.md");
  }
  // The copy dereferences symlinks, so the source SKILL.md must not itself be
  // a link smuggling outside content into the new deployment, and no symlink
  // anywhere in the tree may escape the allowed roots.
  assertSkillFileRealConfined(sourceDirReal, sourceSkillFile);
  assertTreeSymlinksConfined(resolvedSource, realRoots);

  const home = resolve(opts.homeDir ?? homedir());
  let targetRootBase: string;
  if (req.target_scope === "global") {
    const subdirs = skillSubdirsForAgent(req.target_agent, "global");
    targetRootBase = join(home, subdirs[0]);
  } else {
    if (req.project_id == null) {
      throw makeHttpErr(400, "project_id is required when target_scope is project");
    }
    const proj = projects.find((p) => p.id === req.project_id);
    if (!proj) {
      throw makeHttpErr(404, "target project not found");
    }
    const subdirs = skillSubdirsForAgent(req.target_agent, "project");
    targetRootBase = join(proj.root_path, subdirs[0]);
  }

  const dirName = basename(resolvedSource);
  const targetDir = resolve(join(targetRootBase, dirName));
  if (normKey(targetDir) === normKey(resolvedSource)) {
    throw makeHttpErr(400, "source and target deployment are identical");
  }

  const alreadyExists = existsSync(targetDir);
  if (alreadyExists && req.overwrite !== true) {
    throw makeHttpErr(409, `target skill "${dirName}" already exists; set overwrite=true to replace`);
  }

  mkdirSync(targetRootBase, { recursive: true });
  if (alreadyExists) {
    rmSync(targetDir, { recursive: true, force: true });
  }
  cpSync(resolvedSource, targetDir, { recursive: true, dereference: true });

  return {
    target_dir: targetDir,
    target_file: join(targetDir, "SKILL.md"),
    overwritten: alreadyExists,
  };
}

function moveDirectorySafe(fromDir: string, toDir: string, realRoots: string[]): void {
  mkdirSync(dirname(toDir), { recursive: true });
  try {
    // Plain rename never dereferences symlinks: links (and their outside
    // targets) move untouched, which is what "moving" a deployment means.
    renameSync(fromDir, toDir);
  } catch {
    // Cross-device fallback copies WITH dereference, so the tree must be
    // link-clean before its content can be materialized at the destination.
    assertTreeSymlinksConfined(fromDir, realRoots);
    cpSync(fromDir, toDir, { recursive: true, dereference: true });
    rmSync(fromDir, { recursive: true, force: true });
  }
}

/**
 * Non-destructively toggle a skill deployment enabled/disabled by moving it
 * between `<skillsRoot>/<dirName>` and sibling `<parent>/.skills-disabled/<dirName>`.
 */
export function toggleSkillDeployment(
  db: DB,
  req: ToggleSkillRequest,
  opts: SkillManagerOptions = {},
): { skill_dir: string; enabled: boolean } {
  if (!req.skill_dir?.trim()) {
    throw makeHttpErr(400, "skill_dir is required");
  }
  const resolvedDir = resolve(req.skill_dir);
  const { roots } = buildAllowedRoots(db, opts);
  const match = findMatchingRootForDir(roots, resolvedDir);
  if (!match) {
    throw makeHttpErr(403, "skill_dir is outside allowed skill roots");
  }
  const realRoots = allowedRealRootDirs(roots);
  confinedRealSkillDir(realRoots, resolvedDir);
  if (!existsSync(resolvedDir)) {
    throw makeHttpErr(404, "skill deployment directory not found");
  }

  const wantEnabled = Boolean(req.enabled);
  if (match.enabled === wantEnabled) {
    return { skill_dir: resolvedDir, enabled: wantEnabled };
  }

  const dirName = basename(resolvedDir);
  const destRoot = wantEnabled ? match.root.enabledDir : match.root.disabledDir;
  const destDir = resolve(join(destRoot, dirName));
  if (existsSync(destDir)) {
    throw makeHttpErr(409, `destination already exists: ${destDir}`);
  }

  moveDirectorySafe(resolvedDir, destDir, realRoots);
  return { skill_dir: destDir, enabled: wantEnabled };
}

/** Safely remove a single skill deployment directory inside an allowed root. */
export function deleteSkillDeployment(
  db: DB,
  skillDir: string,
  opts: SkillManagerOptions = {},
): { deleted: string } {
  if (!skillDir?.trim()) {
    throw makeHttpErr(400, "skill_dir is required");
  }
  const resolvedDir = resolve(skillDir);
  const { roots } = buildAllowedRoots(db, opts);
  const match = findMatchingRootForDir(roots, resolvedDir);
  if (!match) {
    throw makeHttpErr(403, "skill_dir is outside allowed skill roots");
  }
  confinedRealSkillDir(allowedRealRootDirs(roots), resolvedDir);
  if (!existsSync(resolvedDir)) {
    throw makeHttpErr(404, "skill deployment directory not found");
  }
  const lst = lstatSync(resolvedDir);
  if (!lst.isSymbolicLink() && !existsSync(join(resolvedDir, "SKILL.md"))) {
    throw makeHttpErr(400, "refusing to delete directory without SKILL.md");
  }

  rmSync(resolvedDir, { recursive: true, force: true });
  return { deleted: resolvedDir };
}
