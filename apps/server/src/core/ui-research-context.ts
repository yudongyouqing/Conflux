import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { UiRepoFacts, UiResearchContextPreview } from "@conflux/shared";
import { classifyRealpath, isPathOutsideRoot } from "./path-confine.js";
import { logger } from "../log.js";

/**
 * UI 研究任务的仓库上下文构建器。
 *
 * 当委派 / 房间 / 工作流的任务是界面精修研究类时，从目标工作目录读取有界的
 * 真实上下文（样式变量、界面约束、组件清单与匹配组件源码摘录），注入派发
 * 提示词，避免 Worker 退回通用模板产出。所有读取严格限制在工作目录内，
 * 逐文件与总量都有字节预算，且永不读取密钥文件。
 */

const MAX_TOKENS_EXCERPT_BYTES = 8 * 1024;
const MAX_RULES_DOC_BYTES = 6 * 1024;
const MAX_COMPONENT_EXCERPT_BYTES = 12 * 1024;
const MAX_COMPONENT_EXCERPTS = 2;
const MAX_TOTAL_CONTEXT_BYTES = 40 * 1024;
const MAX_COMPONENT_FILES_LISTED = 120;
const MAX_WALKED_ENTRIES = 800;
const WALK_DEPTH = 3;

const TOKEN_FILE_CANDIDATES = [
  "apps/web/src/index.css",
  "src/index.css",
  "src/app.css",
  "src/styles/globals.css",
  "src/globals.css",
  "apps/web/tailwind.config.js",
  "apps/web/tailwind.config.ts",
  "apps/web/tailwind.config.cjs",
  "tailwind.config.js",
  "tailwind.config.ts",
  "tailwind.config.cjs",
];

const RULE_DOC_CANDIDATES = ["CLAUDE.md", "AGENTS.md"];

const COMPONENT_ROOT_CANDIDATES = [
  "apps/web/src/components",
  "src/components",
  "components",
  "apps/web/src",
  "src",
];

const COMPONENT_EXTENSION_RE = /\.(tsx|jsx|vue|svelte)$/;

const SKIP_DIRS = new Set([
  ".git",
  ".next",
  ".nuxt",
  ".conflux-worktrees",
  ".worktrees",
  "__pycache__",
  "__tests__",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "test",
  "tests",
]);

// 密钥 / 环境文件永不进入研究上下文。
const SECRET_FILE_RE = /(^|[\\/])\.env|secret|credential|\.pem$|\.key$|id_rsa/i;

const CSS_VAR_DECL_RE = /--[A-Za-z][\w-]*\s*:/;
const UI_RULE_SECTION_RE =
  /ui|界面|视觉|样式|设计|红线|design|token|令牌|动效|文案|外观/i;

const BRIEF_STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "your",
  "our",
  "using",
  "make",
  "give",
  "need",
  "should",
  "must",
  "please",
  "task",
  "research",
  "review",
  "audit",
  "study",
  "about",
]);

export interface UiContextSourceMeta {
  kind: "tokens" | "ui_rules" | "component";
  path: string;
  bytes: number;
}

export interface UiResearchContextBundle {
  /** 追加到派发提示词末尾的 `<workspace_ui_context>` 块（不适用时为 null）。 */
  promptBlock: string | null;
  meta: UiResearchContextPreview;
  facts: UiRepoFacts;
}

interface RepoSignals {
  tokenExcerpt: string | null;
  tokenSources: UiContextSourceMeta[];
  ruleExcerpt: string | null;
  ruleSources: UiContextSourceMeta[];
  componentFiles: string[];
  matchedExcerpts: Array<{ path: string; content: string }>;
  componentSources: UiContextSourceMeta[];
}

function toPosixRel(root: string, target: string): string {
  return relative(resolve(root), resolve(root, target)).replace(/\\/g, "/");
}

// 在工作目录内读取一个相对路径：逃逸、符号链接出界、密钥文件一律拒绝。
function readBoundedFile(
  workdir: string,
  rel: string,
  capBytes: number,
): { content: string; bytes: number } | null {
  if (!rel || SECRET_FILE_RE.test(rel)) return null;
  if (isPathOutsideRoot(workdir, rel)) return null;
  if (classifyRealpath(workdir, rel) !== "inside") return null;
  try {
    const abs = resolve(workdir, rel);
    const st = statSync(abs);
    if (!st.isFile() || st.size <= 0) return null;
    const buf = readFileSync(abs);
    const sliced = buf.subarray(0, capBytes);
    return { content: sliced.toString("utf8"), bytes: sliced.byteLength };
  } catch (err) {
    logger.debug({ err, workdir, rel }, "ui-research context read skipped");
    return null;
  }
}

function firstExistingRel(workdir: string, candidates: string[]): string | null {
  for (const rel of candidates) {
    if (SECRET_FILE_RE.test(rel)) continue;
    if (isPathOutsideRoot(workdir, rel)) continue;
    if (classifyRealpath(workdir, rel) !== "inside") continue;
    const abs = resolve(workdir, rel);
    try {
      if (existsSync(abs) && statSync(abs).isFile()) return rel;
    } catch {
      // 继续尝试下一个候选。
    }
  }
  return null;
}

// 有界遍历组件目录：固定深度、跳过构建产物、封顶文件数。
function walkComponentFiles(workdir: string): string[] {
  const rootRel = COMPONENT_ROOT_CANDIDATES.find((rel) => {
    if (isPathOutsideRoot(workdir, rel)) return false;
    if (classifyRealpath(workdir, rel) !== "inside") return false;
    try {
      const abs = resolve(workdir, rel);
      return existsSync(abs) && statSync(abs).isDirectory();
    } catch {
      return false;
    }
  });
  if (!rootRel) return [];
  const files: string[] = [];
  let walked = 0;
  const walk = (relDir: string, depth: number): void => {
    if (depth > WALK_DEPTH || files.length >= MAX_COMPONENT_FILES_LISTED || walked >= MAX_WALKED_ENTRIES) {
      return;
    }
    let entries: string[];
    try {
      entries = readdirSync(resolve(workdir, relDir));
    } catch {
      return;
    }
    for (const name of entries) {
      if (files.length >= MAX_COMPONENT_FILES_LISTED || walked >= MAX_WALKED_ENTRIES) return;
      walked++;
      if (SKIP_DIRS.has(name) || SECRET_FILE_RE.test(name)) continue;
      const rel = relDir ? `${relDir}/${name}` : name;
      if (isPathOutsideRoot(workdir, rel)) continue;
      if (classifyRealpath(workdir, rel) !== "inside") continue;
      let st;
      try {
        st = statSync(resolve(workdir, rel));
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(rel, depth + 1);
      } else if (st.isFile() && COMPONENT_EXTENSION_RE.test(name)) {
        files.push(toPosixRel(workdir, resolve(workdir, rel)));
      }
    }
  };
  walk(rootRel, 0);
  return files.sort();
}

// 从令牌文件内容提取 CSS 变量名（含去命名空间的基础名）。
function extractTokenNames(contents: string[]): string[] {
  const names = new Set<string>();
  for (const content of contents) {
    for (const m of content.matchAll(/(--[A-Za-z][\w-]*)\s*:/g)) {
      const full = m[1];
      names.add(full);
      const bare = full.replace(/^--+/, "");
      const segments = bare.split("-");
      names.add(segments.length >= 2 ? segments.slice(1).join("-") : bare);
    }
  }
  return [...names];
}

// 从 CLAUDE.md / AGENTS.md 提取界面约束相关的章节摘录。
function extractUiRuleSections(content: string): string {
  const lines = content.split(/\r?\n/);
  const picked: string[] = [];
  let inUiSection = false;
  for (const line of lines) {
    const heading = line.match(/^(#{1,3})\s+(.*)$/);
    if (heading) {
      inUiSection = UI_RULE_SECTION_RE.test(heading[2]);
      continue;
    }
    if (inUiSection && line.trim()) picked.push(line);
  }
  return picked.join("\n");
}

function briefIdentifierTokens(brief: string): string[] {
  const tokens = brief.toLowerCase().match(/[a-z][a-z0-9]{2,}/g) ?? [];
  return [...new Set(tokens)].filter((t) => !BRIEF_STOPWORDS.has(t)).slice(0, 24);
}

// 按任务描述匹配最相关的组件文件（词命中数优先，路径字典序稳定排序）。
function matchComponentFiles(brief: string, files: string[]): string[] {
  const tokens = briefIdentifierTokens(brief);
  if (tokens.length === 0 || files.length === 0) return [];
  const scored = files.map((path) => {
    const base = path
      .slice(path.lastIndexOf("/") + 1)
      .replace(COMPONENT_EXTENSION_RE, "")
      .toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (base === token) score += 4;
      else if (base.split(/[-_]/).includes(token)) score += 3;
      else if (base.includes(token)) score += 1;
    }
    return { path, score };
  });
  return scored
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1))
    .slice(0, MAX_COMPONENT_EXCERPTS)
    .map((s) => s.path);
}

function collectRepoSignals(workdir: string, brief: string): RepoSignals {
  // 1. 样式变量：优先 CSS 令牌文件，其次 tailwind 配置。
  const tokenExcerpts: string[] = [];
  const tokenSources: UiContextSourceMeta[] = [];
  for (const group of [
    TOKEN_FILE_CANDIDATES.filter((p) => p.endsWith(".css")),
    TOKEN_FILE_CANDIDATES.filter((p) => !p.endsWith(".css")),
  ]) {
    const rel = firstExistingRel(workdir, group);
    if (!rel) continue;
    const read = readBoundedFile(workdir, rel, MAX_TOKENS_EXCERPT_BYTES);
    if (!read) continue;
    const tokenLines = read.content
      .split(/\r?\n/)
      .filter((line) => CSS_VAR_DECL_RE.test(line))
      .join("\n");
    const excerpt = tokenLines || read.content;
    tokenExcerpts.push(excerpt);
    tokenSources.push({ kind: "tokens", path: rel, bytes: Buffer.byteLength(excerpt, "utf8") });
  }

  // 2. 界面约束：CLAUDE.md / AGENTS.md 中的 UI 相关章节。
  const ruleParts: string[] = [];
  const ruleSources: UiContextSourceMeta[] = [];
  for (const rel of RULE_DOC_CANDIDATES) {
    const read = readBoundedFile(workdir, rel, MAX_RULES_DOC_BYTES);
    if (!read) continue;
    const section = extractUiRuleSections(read.content).trim();
    if (!section) continue;
    ruleParts.push(`[${rel}]\n${section}`);
    ruleSources.push({ kind: "ui_rules", path: rel, bytes: Buffer.byteLength(section, "utf8") });
  }

  // 3. 组件清单 + 与任务相关的源码摘录。
  const componentFiles = walkComponentFiles(workdir);
  const matchedExcerpts: Array<{ path: string; content: string }> = [];
  const componentSources: UiContextSourceMeta[] = [];
  if (brief.trim()) {
    for (const rel of matchComponentFiles(brief, componentFiles)) {
      const read = readBoundedFile(workdir, rel, MAX_COMPONENT_EXCERPT_BYTES);
      if (!read) continue;
      matchedExcerpts.push({ path: rel, content: read.content });
      componentSources.push({
        kind: "component",
        path: rel,
        bytes: read.bytes,
      });
    }
  }

  return {
    tokenExcerpt: tokenExcerpts.length > 0 ? tokenExcerpts.join("\n") : null,
    tokenSources,
    ruleExcerpt: ruleParts.length > 0 ? ruleParts.join("\n\n") : null,
    ruleSources,
    componentFiles,
    matchedExcerpts,
    componentSources,
  };
}

function buildFacts(signals: RepoSignals): UiRepoFacts {
  const tokenNames = extractTokenNames([
    ...(signals.tokenExcerpt ? [signals.tokenExcerpt] : []),
    ...signals.matchedExcerpts.map((e) => e.content),
  ]);
  const componentNames = signals.componentFiles.map((path) =>
    path.slice(path.lastIndexOf("/") + 1).replace(COMPONENT_EXTENSION_RE, ""),
  );
  const corpus = [
    signals.tokenExcerpt,
    signals.ruleExcerpt,
    ...signals.matchedExcerpts.map((e) => e.content),
    signals.componentFiles.join("\n"),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase()
    .slice(0, 96 * 1024);
  return {
    token_names: tokenNames,
    component_names: [...new Set(componentNames)],
    component_paths: signals.componentFiles,
    corpus,
  };
}

function renderPromptBlock(signals: RepoSignals): string | null {
  // 仓库里既解析不出样式变量、也没有任何组件文件时不注入（纯后端仓库）。
  if (signals.componentFiles.length === 0 && !signals.tokenExcerpt) {
    return null;
  }
  const parts: string[] = [
    "<workspace_ui_context>",
    "以下内容自动取自当前仓库的真实文件。你的产出必须锚定在这些事实上：",
    "- 只讨论真实存在的组件与样式变量，禁止编造仓库中不存在的组件、业务实体或示例数据。",
    "- 禁止使用原始 Tailwind 调色板色阶、纯白或纯黑表面类及原始阴影类，只能使用下方仓库样式变量体系。",
    "- 建议必须落到具体文件与具体改动；依据不足时，先列出需要阅读的真实文件再给结论。",
  ];
  if (signals.tokenExcerpt) {
    parts.push(
      "",
      `### 样式变量（节选自 ${signals.tokenSources.map((s) => s.path).join("、")}）`,
      signals.tokenExcerpt,
    );
  }
  if (signals.ruleExcerpt) {
    parts.push("", "### 界面约束（节选自仓库规范文档）", signals.ruleExcerpt);
  }
  if (signals.componentFiles.length > 0) {
    parts.push(
      "",
      `### 组件清单（${signals.componentFiles.length} 个，节选）`,
      signals.componentFiles.slice(0, MAX_COMPONENT_FILES_LISTED).join("\n"),
    );
  }
  for (const excerpt of signals.matchedExcerpts) {
    parts.push("", `### 相关组件源码：${excerpt.path}`, excerpt.content);
  }
  parts.push("</workspace_ui_context>");
  const block = parts.join("\n");
  return block.length > MAX_TOTAL_CONTEXT_BYTES
    ? `${block.slice(0, MAX_TOTAL_CONTEXT_BYTES)}\n</workspace_ui_context>`
    : block;
}

/**
 * 判定是否注入并构建仓库 UI 上下文。返回 null 表示任务不适用或仓库无前端信号。
 */
export function buildUiResearchContext(workdir: string, brief: string): UiResearchContextBundle | null {
  const absRoot = resolve(workdir);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) return null;
  const signals = collectRepoSignals(absRoot, brief);
  const facts = buildFacts(signals);
  const promptBlock = renderPromptBlock(signals);
  const sources = [...signals.tokenSources, ...signals.ruleSources, ...signals.componentSources];
  const meta: UiResearchContextPreview = {
    injected: promptBlock !== null,
    reason:
      promptBlock !== null
        ? "已注入仓库真实样式变量、界面约束与组件摘录"
        : "仓库中未发现前端令牌或组件文件，跳过注入",
    sources,
    total_bytes: sources.reduce((sum, s) => sum + s.bytes, 0),
    token_count: facts.token_names.length,
    component_count: signals.componentFiles.length,
    rule_count: signals.ruleSources.length,
  };
  return { promptBlock, meta, facts };
}

/**
 * 只构建锚定审计所需的仓库事实（不渲染提示词、不读组件摘录）。
 */
export function buildUiRepoFacts(workdir: string): UiRepoFacts {
  const absRoot = resolve(workdir);
  if (!existsSync(absRoot) || !statSync(absRoot).isDirectory()) {
    return { token_names: [], component_names: [], component_paths: [], corpus: "" };
  }
  return buildFacts(collectRepoSignals(absRoot, ""));
}

/**
 * 把仓库上下文块追加到派发提示词之后。
 */
export function appendUiContextBlock(basePrompt: string, block: string): string {
  return `${basePrompt}\n\n${block}`;
}
