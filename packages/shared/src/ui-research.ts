/**
 * UI 研究产出锚定审计（单一事实来源，服务端与 Web 共用）。
 *
 * 解决的问题：把「界面精修 / 去味 / 视觉研究」类任务发给多个 Agent 时，若产出
 * 没有绑定目标仓库的真实组件与样式变量，模型会退回到训练数据里最高频的通用
 * 模板（虚构业务实体 + 原始调色板类）。这里提供三块确定性纯函数：
 * 1. detectUiResearchIntent —— 识别一条任务是否是 UI 精修研究类；
 * 2. auditUiResearchGrounding —— 对照仓库事实审计产出是否脱锚；
 * 3. computeResearchOverlap / synthesizeResearchOutputs —— 多份产出重合度与去重合并。
 */

/** 委派 / 房间 / 工作流派发时对仓库 UI 上下文注入的显式开关。 */
export type UiContextFlag = "auto" | "on" | "off";

/** 从目标仓库提取的、用于锚定审计的真实事实。 */
export interface UiRepoFacts {
  /** 样式变量名（含完整 CSS 变量名与去前缀的基础名，如 `--tk-ink` 与 `ink`）。 */
  token_names: string[];
  /** 仓库中真实存在的组件名（如 `ParallelResearchCard`）。 */
  component_names: string[];
  /** 组件目录下真实文件的 posix 相对路径清单（有界）。 */
  component_paths: string[];
  /** 已读取摘录的小写拼接语料，用于判断实体是否真的存在于仓库。 */
  corpus: string;
}

export type UiGroundingVerdictKind = "anchored" | "degraded";

/** 单份研究产出的锚定审计结论。 */
export interface UiGroundingVerdict {
  verdict: UiGroundingVerdictKind;
  /** 人类可读的中文原因（脱锚时必填，锚定时可为空）。 */
  reasons: string[];
  /** 输出中出现的原始调色板 / 原始表面类（如 `bg-neutral-100/80`）。 */
  raw_classes: string[];
  /** 输出中出现、但仓库语料里不存在的模板占位实体（如 `TRANSACTIONS`）。 */
  placeholder_entities: string[];
  /** 输出引用到的仓库真实样式变量。 */
  referenced_tokens: string[];
  /** 输出引用到的仓库真实组件 / 文件。 */
  referenced_components: string[];
}

/** 参与重合度计算与合并的单份产出。 */
export interface ResearchOutputInput {
  id: string;
  label: string;
  text: string;
}

export interface ResearchOverlapPair {
  a: string;
  b: string;
  score: number;
}

export interface ResearchOutputAudit {
  id: string;
  label: string;
  verdict: UiGroundingVerdict;
  unique_items: number;
}

/** 多份产出的去重合并视图。 */
export interface ResearchSynthesis {
  /** 按稳定顺序去重后的独立结论（锚定产出优先；无锚定产出时退回全部产出）。 */
  merged_items: string[];
  duplicates_collapsed: number;
  per_output: ResearchOutputAudit[];
  /** 被降级标记的脱锚产出。 */
  demoted: Array<{ id: string; label: string; reasons: string[] }>;
  overlap_pairs: ResearchOverlapPair[];
  max_overlap: number;
}

/** 注入到派发提示词中的仓库上下文元数据（不含正文，用于展示与复核）。 */
export interface UiResearchContextPreview {
  injected: boolean;
  reason: string;
  sources: Array<{ kind: "tokens" | "ui_rules" | "component"; path: string; bytes: number }>;
  total_bytes: number;
  token_count: number;
  component_count: number;
  rule_count: number;
}

/** POST /ui-research/audit 请求体。 */
export interface UiResearchAuditRequest {
  thread_id: string;
  /** 触发本轮研究的用户提示词（用于意图识别）。 */
  prompt?: string;
  outputs: ResearchOutputInput[];
}

/** POST /ui-research/audit 响应体。 */
export interface UiResearchAuditResponse {
  ui_task: boolean;
  workdir: string;
  context: UiResearchContextPreview | null;
  audit: ResearchSynthesis;
}

/** UI 精修研究任务的意图信号（命中任一即视为涉及界面交付物）。 */
const UI_SIGNAL_RE =
  /\b(?:ui|ux|frontend|front-end|front end|dashboard|component|css|tailwind|stylesheet|layout|animation|motion|restyle|visual)\b|界面|前端|仪表盘|看板|组件|样式|视觉|外观|布局|动效|动画|主题|配色|排版|设计令牌|设计规范|去\s*a\.?\s*i\.?\s*味|精修/ui;

/** 任务动词信号（研究 / 改进 / 审查等，说明这条任务要产出结论或改动）。 */
const TASK_SIGNAL_RE =
  /\b(?:research|review|audit|analyz\w*|improv\w*|refin\w*|optimiz\w*|refactor\w*|redesign\w*|polish\w*|proposal|suggest\w*|fix\w*|de-?ai)\b|研究|分析|审查|审计|改进|优化|重构|精修|打磨|美化|方案|建议|评估|梳理|修复|调整|去\s*a\.?\s*i\.?\s*味/i;

/** 单独即可判定为 UI 精修研究的强信号。 */
const STRONG_UI_RE = /去\s*a\.?\s*i\.?\s*味|de-?ai\b|remove\s+the\s+ai/i;

/**
 * 判断一段任务描述是否是 UI / 前端 / 仪表盘 / 视觉精修研究类任务。
 * 规则：强信号直接命中；否则需要同时命中「UI 信号」与「任务动词信号」。
 */
export function detectUiResearchIntent(text: string): boolean {
  const raw = typeof text === "string" ? text : "";
  if (!raw.trim()) return false;
  if (STRONG_UI_RE.test(raw)) return true;
  return UI_SIGNAL_RE.test(raw) && TASK_SIGNAL_RE.test(raw);
}

/** 原始 Tailwind 调色板 / 原始表面 / 原始阴影类（与语义样式变量体系冲突）。 */
const RAW_UTILITY_RE =
  /\b(?:bg|text|border|ring|from|to|via|fill|stroke|divide|outline|accent|caret|decoration|shadow)-(?:gray|grey|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d+)?\b|\b(?:bg|text)-(?:white|black)\b|\bshadow-(?:sm|md|lg|xl|2xl)\b/g;

/** 通用模板占位实体（fintech 仪表盘 / demo 数据高频词），命中即视为脱锚候选。 */
const PLACEHOLDER_RES: RegExp[] = [
  /\b(?:TRANSACTIONS|HOUSING|GROCERIES|GROCERY|UTILITIES|TRANSPORTATION|ENTERTAINMENT|SUBSCRIPTIONS|SAVINGS|EXPENSES|INCOME)\b/g,
  /\bTXN[-–]?\d{2,}\b/g,
  /\bfinancial overview\b/gi,
  /\btotal balance\b/gi,
  /\bmonthly spending\b/gi,
  /\bspending by category\b/gi,
  /\brecent transactions\b/gi,
  /\bacme corp(?:oration)?\b/gi,
  /\blorem ipsum\b/gi,
  /\b(?:john|jane) doe\b/gi,
  /\bsample (?:data|project|app)\b/gi,
];

const REPO_USES_TOKENS_THRESHOLD = 3;

function uniqueInOrder(values: string[]): string[] {
  return [...new Set(values)];
}

/**
 * 审计一份 UI 研究产出是否锚定在仓库真实事实上。
 * 判定规则（确定性）：仓库使用语义样式变量时出现原始调色板类，或出现仓库
 * 语料中不存在的模板占位实体，即判 degraded；否则 anchored。
 */
export function auditUiResearchGrounding(output: string, facts: UiRepoFacts): UiGroundingVerdict {
  const text = typeof output === "string" ? output : "";
  // Strip any echoed `<workspace_ui_context>...</workspace_ui_context>` block
  // before scanning for forbidden classes/placeholders so quoting injected
  // prompt scaffolding never causes false positives, while never whitelisting
  // forbidden classes in the repo corpus itself.
  const auditableText = text.replace(/<workspace_ui_context>[\s\S]*?<\/workspace_ui_context>/g, " ");
  const corpus = (facts?.corpus ?? "").toLowerCase();
  const repoUsesTokens = (facts?.token_names ?? []).length >= REPO_USES_TOKENS_THRESHOLD;

  const rawClasses = uniqueInOrder(auditableText.match(RAW_UTILITY_RE) ?? []).filter(
    (cls) => !corpus.includes(cls.toLowerCase()),
  );

  const placeholders: string[] = [];
  for (const re of PLACEHOLDER_RES) {
    re.lastIndex = 0;
    for (const m of auditableText.match(re) ?? []) {
      if (!corpus.includes(m.toLowerCase())) placeholders.push(m);
    }
  }

  const referencedTokens = uniqueInOrder(
    (facts?.token_names ?? []).filter((t) => t.length >= 2 && text.includes(t)),
  );
  const referencedComponents = uniqueInOrder(
    [...(facts?.component_names ?? []), ...(facts?.component_paths ?? [])].filter((c) =>
      text.includes(c),
    ),
  );

  const reasons: string[] = [];
  if (repoUsesTokens && rawClasses.length > 0) {
    reasons.push(`使用了原始调色板类：${rawClasses.slice(0, 6).join("、")}，应改用仓库样式变量`);
  }
  if (placeholders.length > 0) {
    reasons.push(
      `出现仓库中不存在的模板占位实体：${uniqueInOrder(placeholders).slice(0, 6).join("、")}`,
    );
  }
  if (referencedTokens.length === 0 && referencedComponents.length === 0) {
    reasons.push("未引用仓库任何真实组件或样式变量");
  }

  const degraded = (repoUsesTokens && rawClasses.length > 0) || placeholders.length > 0;
  return {
    verdict: degraded ? "degraded" : "anchored",
    reasons: degraded ? reasons : [],
    raw_classes: rawClasses,
    placeholder_entities: uniqueInOrder(placeholders),
    referenced_tokens: referencedTokens,
    referenced_components: referencedComponents,
  };
}

function normalizeForOverlap(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`>#|]/g, " ")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return a.size === b.size ? 1 : 0;
  let inter = 0;
  for (const v of a) if (b.has(v)) inter++;
  return inter / (a.size + b.size - inter);
}

function shingleSet(words: string[], k = 3): Set<string> {
  if (words.length < k) return new Set(words);
  const out = new Set<string>();
  for (let i = 0; i + k <= words.length; i++) out.add(words.slice(i, i + k).join(" "));
  return out;
}

/** 两份产出的归一化重合度（词 3-gram Jaccard，0~1，保留两位小数）。 */
export function computeResearchOverlap(a: string, b: string): number {
  const wa = normalizeForOverlap(a);
  const wb = normalizeForOverlap(b);
  if (wa.length === 0 && wb.length === 0) return 1;
  const score = jaccard(shingleSet(wa), shingleSet(wb));
  return Math.round(score * 100) / 100;
}

/** 提取产出中的独立结论条目（列表项 / 段落行），过滤代码块与表格噪音。 */
export function extractResearchItems(text: string): string[] {
  const items: string[] = [];
  let inFence = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    if (/^(?:[-=*_]{3,}|\|[\s|:-]+\||#{1,6}\s)/.test(line)) continue;
    const item = line
      .replace(/^(?:[-*•]|\d+[.)])\s+/, "")
      .replace(/[*`]/g, "")
      .trim();
    if (item.length >= 4) items.push(item.length > 200 ? `${item.slice(0, 199)}…` : item);
  }
  return items;
}

function wordSet(item: string): Set<string> {
  return new Set(normalizeForOverlap(item));
}

const ITEM_DUPLICATE_JACCARD = 0.72;
const MAX_MERGED_ITEMS = 12;

/**
 * 对多份研究产出做锚定审计 + 重合度计算 + 确定性去重合并：
 * 锚定产出的独立结论按原顺序保留，近似重复条目折叠；脱锚产出被降级标记。
 */
export function synthesizeResearchOutputs(
  outputs: ResearchOutputInput[],
  facts: UiRepoFacts,
): ResearchSynthesis {
  const audited = outputs.map((o) => ({
    id: o.id,
    label: o.label,
    text: typeof o.text === "string" ? o.text : "",
    verdict: auditUiResearchGrounding(o.text, facts),
  }));

  const anchored = audited.filter((a) => a.verdict.verdict === "anchored");
  const contributors = anchored.length > 0 ? anchored : audited;

  const keptItems: string[] = [];
  const keptSets: Set<string>[] = [];
  const uniqueByOutput = new Map<string, number>();
  let collapsed = 0;
  for (const c of contributors) {
    let unique = 0;
    for (const item of extractResearchItems(c.text)) {
      const ws = wordSet(item);
      if (ws.size === 0) continue;
      const dup = keptSets.some((k) => jaccard(k, ws) >= ITEM_DUPLICATE_JACCARD);
      if (dup) {
        collapsed++;
        continue;
      }
      unique++;
      if (keptItems.length < MAX_MERGED_ITEMS) {
        keptItems.push(item);
        keptSets.push(ws);
      }
    }
    uniqueByOutput.set(c.id, unique);
  }

  const overlapPairs: ResearchOverlapPair[] = [];
  let maxOverlap = 0;
  for (let i = 0; i < audited.length; i++) {
    for (let j = i + 1; j < audited.length; j++) {
      const score = computeResearchOverlap(audited[i].text, audited[j].text);
      overlapPairs.push({ a: audited[i].id, b: audited[j].id, score });
      if (score > maxOverlap) maxOverlap = score;
    }
  }

  return {
    merged_items: keptItems,
    duplicates_collapsed: collapsed,
    per_output: audited.map((a) => ({
      id: a.id,
      label: a.label,
      verdict: a.verdict,
      unique_items: uniqueByOutput.get(a.id) ?? 0,
    })),
    demoted: audited
      .filter((a) => a.verdict.verdict === "degraded")
      .map((a) => ({ id: a.id, label: a.label, reasons: a.verdict.reasons })),
    overlap_pairs: overlapPairs,
    max_overlap: maxOverlap,
  };
}
