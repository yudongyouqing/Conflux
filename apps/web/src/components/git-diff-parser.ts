import type { GitFileChange } from "@conflux/shared";

export interface ParsedDiffLine {
  idx: number;
  filePath: string;
  oldLine: number | null;
  newLine: number | null;
  kind: "add" | "del" | "ctx";
  rawLine: string;
  code: string;
}

export interface ParsedDiffHunk {
  id: string;
  header: string;
  lines: ParsedDiffLine[];
  patch: string;
}

export interface ParsedDiffFile {
  path: string;
  headerLines: string[];
  hunks: ParsedDiffHunk[];
  additions: number;
  deletions: number;
  isUntracked: boolean;
}

export interface InlineDiffNote {
  id: string;
  rowIdx: number;
  filePath: string;
  line: number | null;
  code: string;
  body: string;
}

export interface SplitDiffRow {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}

export type HighlightFn = (code: string, lang: string) => string | null;

let cachedHighlightFn: HighlightFn | null = null;
let highlightLoadPromise: Promise<HighlightFn> | null = null;

export function getLoadedHighlighter(): HighlightFn | null {
  return cachedHighlightFn;
}

export function ensureHighlighter(): Promise<HighlightFn> {
  if (cachedHighlightFn) return Promise.resolve(cachedHighlightFn);
  if (!highlightLoadPromise) {
    highlightLoadPromise = import("./code-highlight").then((mod) => {
      cachedHighlightFn = mod.highlightCodeBlock;
      return cachedHighlightFn;
    });
  }
  return highlightLoadPromise;
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rs: "rust",
  go: "go",
  java: "java",
  css: "css",
  html: "xml",
  xml: "xml",
  svg: "xml",
  json: "json",
  md: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  yml: "yaml",
  yaml: "yaml",
  sql: "sql",
  c: "c",
  h: "c",
  cpp: "cpp",
  cc: "cpp",
  hpp: "cpp",
};

export function langFromPath(filePath: string): string | null {
  const dot = filePath.lastIndexOf(".");
  if (dot < 0) return null;
  return EXT_TO_LANG[filePath.slice(dot + 1).toLowerCase()] ?? null;
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseStructuredUnifiedDiff(rawDiff: string, fallbackFile: string): ParsedDiffFile[] {
  const trimmed = rawDiff.replace(/\r?\n$/, "");
  if (!trimmed) return [];
  const rawLines = trimmed.split(/\r?\n/);

  const files: ParsedDiffFile[] = [];
  let curFile: ParsedDiffFile | null = null;
  let curHunk: {
    id: string;
    header: string;
    lines: ParsedDiffLine[];
    rawHunkLines: string[];
  } | null = null;
  let oldNum = 0;
  let newNum = 0;

  const flushHunk = () => {
    if (!curFile || !curHunk) return;
    const headerBlock =
      curFile.headerLines.length > 0
        ? curFile.headerLines.join("\n")
        : `diff --git a/${curFile.path} b/${curFile.path}\n--- a/${curFile.path}\n+++ b/${curFile.path}`;
    const patch = `${headerBlock}\n${curHunk.header}\n${curHunk.rawHunkLines.join("\n")}\n`;
    curFile.hunks.push({
      id: curHunk.id,
      header: curHunk.header,
      lines: curHunk.lines,
      patch,
    });
    curHunk = null;
  };

  const ensureFile = (path: string): ParsedDiffFile => {
    if (!curFile) {
      curFile = {
        path,
        headerLines: [],
        hunks: [],
        additions: 0,
        deletions: 0,
        isUntracked: false,
      };
      files.push(curFile);
    }
    return curFile;
  };

  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i];
    if (line.startsWith("diff --git ")) {
      flushHunk();
      const m = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(line);
      const nextPath = m ? unquoteGitPath(m[2]) : fallbackFile;
      curFile = {
        path: nextPath,
        headerLines: [line],
        hunks: [],
        additions: 0,
        deletions: 0,
        isUntracked: false,
      };
      files.push(curFile);
      continue;
    }
    if (
      !curHunk &&
      (line.startsWith("index ") ||
        line.startsWith("new file mode") ||
        line.startsWith("deleted file mode") ||
        line.startsWith("old mode") ||
        line.startsWith("new mode") ||
        line.startsWith("similarity index") ||
        line.startsWith("rename from ") ||
        line.startsWith("rename to ") ||
        line.startsWith("--- ") ||
        line.startsWith("+++ "))
    ) {
      const f = ensureFile(fallbackFile);
      f.headerLines.push(line);
      if (line.startsWith("new file mode")) f.isUntracked = true;
      if (line.startsWith("+++ b/") || line.startsWith('+++ "b/')) {
        const cleaned = unquoteGitPath(line.slice(4)).replace(/^b\//, "");
        if (cleaned) f.path = cleaned;
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      flushHunk();
      const f = ensureFile(fallbackFile);
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      oldNum = m ? Number(m[1]) : 1;
      newNum = m ? Number(m[2]) : 1;
      curHunk = {
        id: `${f.path}::hunk-${f.hunks.length}-${i}`,
        header: line,
        lines: [],
        rawHunkLines: [],
      };
      continue;
    }
    if (!curHunk) continue;
    if (line.startsWith("\\ No newline")) {
      curHunk.rawHunkLines.push(line);
      continue;
    }
    const f = ensureFile(fallbackFile);
    if (line.startsWith("+")) {
      f.additions += 1;
      curHunk.rawHunkLines.push(line);
      curHunk.lines.push({
        idx: i,
        filePath: f.path,
        oldLine: null,
        newLine: newNum++,
        kind: "add",
        rawLine: line,
        code: line.slice(1),
      });
    } else if (line.startsWith("-")) {
      f.deletions += 1;
      curHunk.rawHunkLines.push(line);
      curHunk.lines.push({
        idx: i,
        filePath: f.path,
        oldLine: oldNum++,
        newLine: null,
        kind: "del",
        rawLine: line,
        code: line.slice(1),
      });
    } else {
      curHunk.rawHunkLines.push(line);
      curHunk.lines.push({
        idx: i,
        filePath: f.path,
        oldLine: oldNum++,
        newLine: newNum++,
        kind: "ctx",
        rawLine: line,
        code: line.startsWith(" ") ? line.slice(1) : line,
      });
    }
  }
  flushHunk();
  return files;
}

export function buildSplitRows(lines: ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind === "ctx") {
      rows.push({ left: lines[i], right: lines[i] });
      i++;
    } else {
      const dels: ParsedDiffLine[] = [];
      const adds: ParsedDiffLine[] = [];
      while (i < lines.length && lines[i].kind === "del") dels.push(lines[i++]);
      while (i < lines.length && lines[i].kind === "add") adds.push(lines[i++]);
      const count = Math.max(dels.length, adds.length);
      for (let k = 0; k < count; k++) {
        rows.push({ left: dels[k] ?? null, right: adds[k] ?? null });
      }
    }
  }
  return rows;
}

/**
 * Pre-compute syntax-highlighted HTML per diff line index once per diff update
 * so large multi-file diffs never thrash highlight.js's global 256-entry cache
 * on unrelated UI re-renders.
 */
export function buildHighlightedLineMap(
  files: ParsedDiffFile[],
  hl: HighlightFn | null,
): Map<number, string> {
  const map = new Map<number, string>();
  if (!hl) return map;
  for (const file of files) {
    const lang = langFromPath(file.path);
    if (!lang) continue;
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.code.length > 0 && line.code.length < 4000) {
          const html = hl(line.code, lang);
          if (html !== null) map.set(line.idx, html);
        }
      }
    }
  }
  return map;
}

export function fileStatusBadge(status: GitFileChange["status"]): { letter: string; cls: string } {
  switch (status) {
    case "added":
      return { letter: "A", cls: "text-success" };
    case "deleted":
      return { letter: "D", cls: "text-danger" };
    case "renamed":
      return { letter: "R", cls: "text-info" };
    case "untracked":
      return { letter: "U", cls: "text-success" };
    case "conflicted":
      return { letter: "!", cls: "text-danger" };
    default:
      return { letter: "M", cls: "text-warning" };
  }
}

export function formatAnnotationPrompt(notes: InlineDiffNote[]): string {
  if (notes.length === 1) {
    const n = notes[0];
    return [
      "请根据以下本地代码 Diff 批注修改代码：",
      `File: ${n.filePath}`,
      ...(n.line !== null ? [`Line: ${n.line}`] : []),
      `Code: ${n.code}`,
      `User comment: "${n.body}"`,
    ].join("\n");
  }
  return [
    `请依次处理以下 ${notes.length} 条本地 Diff 行内批注：`,
    ...notes.map(
      (n, i) =>
        `\n${i + 1}. ${n.filePath}${n.line !== null ? `:${n.line}` : ""}\n   Code: ${n.code}\n   Comment: ${n.body}`,
    ),
  ].join("\n");
}
