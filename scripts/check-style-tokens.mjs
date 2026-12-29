#!/usr/bin/env node
/**
 * Design-token static guard for `apps/web/src`:
 * 1. Enforces the 11px font-size floor (`text-[<11px]`, inline `font-size: <11px`).
 * 2. Rejects ALL raw Tailwind palette scales (`gray`/`slate`/`zinc`/`neutral`/`stone` +
 *    `red`/`orange`/`amber`/`yellow`/`lime`/`green`/`emerald`/`teal`/`cyan`/`sky`/`blue`/
 *    `indigo`/`violet`/`purple`/`fuchsia`/`pink`/`rose`) and raw `bg-white`/`bg-black`/
 *    `text-black` surfaces unless annotated with `token-exception:`.
 *    (The numeric-suffix requirement keeps semantic tokens like `bg-neutral-soft` legal.)
 * 3. Rejects raw Tailwind shadows (`shadow-sm`/`md`/`lg`/`xl`/`2xl`); use `shadow-card`/`raised`/`overlay`.
 * 4. Rejects pairing `bg-accent` with `text-white` (must use `text-on-accent`).
 * 5. Rejects `transition-all` (name the exact changing CSS properties instead).
 * 6. Validates every built-in theme kit (web `BUILTIN_THEMES` + server builtin plugin
 *    themes) against the Theme Kit contract from `@conflux/shared`: a kit missing any
 *    category/key or carrying a non-hex value fails the check.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { formatThemeKitDiagnostics, validateThemeKit } from "@conflux/shared";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SRC = join(ROOT, "apps/web/src");

const RAW_PALETTE_RE =
  /\b(?:text|bg|border|ring|from|to|via)-(?:gray|slate|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?:\/\d+)?\b/g;
const RAW_SURFACE_RE = /\b(?:bg-white|bg-black|text-black)(?!\/)\b/g;
const RAW_SHADOW_RE = /\bshadow-(?:sm|md|lg|xl|2xl)\b/g;
const TRANSITION_ALL_RE = /\btransition-all\b/g;

export function checkTokenViolations(text, rel) {
  const violations = [];
  for (const m of text.matchAll(/text-\[(\d+(?:\.\d+)?)px\]/g)) {
    if (Number(m[1]) < 11) {
      violations.push(`${rel}: text-[${m[1]}px] below the 11px floor — use text-2xs`);
    }
  }
  for (const m of text.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)) {
    if (Number(m[1]) < 11) {
      violations.push(`${rel}: inline font-size ${m[1]}px below floor`);
    }
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const prev = i > 0 ? lines[i - 1] : "";
    const hasException = /token-exception:/i.test(line) || /token-exception:/i.test(prev);

    if (!hasException) {
      for (const m of line.matchAll(RAW_PALETTE_RE)) {
        violations.push(
          `${rel}:${i + 1}: raw palette utility "${m[0]}" — use semantic design tokens (or annotate with // token-exception: <reason>)`,
        );
      }
      for (const m of line.matchAll(RAW_SURFACE_RE)) {
        violations.push(
          `${rel}:${i + 1}: raw surface utility "${m[0]}" — use semantic tokens like bg-surface/bg-paper/text-ink`,
        );
      }
      for (const m of line.matchAll(RAW_SHADOW_RE)) {
        violations.push(
          `${rel}:${i + 1}: raw shadow utility "${m[0]}" — use the three-tier shadow-card / shadow-raised / shadow-overlay tokens`,
        );
      }
      for (const m of line.matchAll(TRANSITION_ALL_RE)) {
        violations.push(
          `${rel}:${i + 1}: "${m[0]}" transitions layout properties unexpectedly — specify exact properties (e.g. transition-colors or transition-[transform,opacity])`,
        );
      }
    }

    if (/\bbg-accent\b/.test(line) && /\btext-white\b/.test(line) && !hasException) {
      violations.push(
        `${rel}:${i + 1}: bg-accent paired with text-white — use text-on-accent so dark/light themes stay legible`,
      );
    }
  }
  return violations;
}

// ---- Theme Kit contract guard ------------------------------------------------

// Extract the inner source of a top-level `const NAME ... = [ … ];` array literal.
// The opening `[` is located after the `=` so type annotations like `Foo[]` never match.
export function extractArrayLiteralSource(text, anchor) {
  const anchorAt = text.indexOf(anchor);
  if (anchorAt < 0) return null;
  const eqMatch = /=\s*\[/.exec(text.slice(anchorAt));
  if (!eqMatch) return null;
  const openAt = anchorAt + eqMatch.index + eqMatch[0].length - 1;
  let depth = 0;
  let inString = null;
  for (let i = openAt; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") inString = ch;
    else if (ch === "[" || ch === "{") depth++;
    else if (ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return text.slice(openAt + 1, i);
    }
  }
  return null;
}

// Extract every `colors: { … }` object literal body from a source slice.
export function extractColorBlocks(text) {
  const blocks = [];
  let cursor = 0;
  while (true) {
    const at = text.indexOf("colors:", cursor);
    if (at < 0) break;
    const openAt = text.indexOf("{", at);
    if (openAt < 0) break;
    let depth = 0;
    let inString = null;
    let end = -1;
    for (let i = openAt; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (ch === "\\") i++;
        else if (ch === inString) inString = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") inString = ch;
      else if (ch === "{" || ch === "[") depth++;
      else if (ch === "}" || ch === "]") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end < 0) break;
    blocks.push(text.slice(openAt + 1, end));
    cursor = end + 1;
  }
  return blocks;
}

// Parse a colors object body into a plain `{ key: value }` record (string values only).
export function parseColorObject(body) {
  const out = {};
  for (const m of body.matchAll(/([A-Za-z][A-Za-z0-9]*)\s*:\s*"([^"]*)"/g)) {
    out[m[1]] = m[2];
  }
  return out;
}

/**
 * Validate every theme kit defined inside one source array literal.
 * `anchor` locates the array (`export const BUILTIN_THEMES` / `const BUILTIN_PLUGINS`),
 * `entryPattern` counts theme entries inside the slice so a theme whose `colors` object
 * disappeared entirely is caught as a count mismatch, not silently skipped.
 */
export function checkThemeKitDefinitions({ rel, source, anchor, entryPattern, label }) {
  const violations = [];
  const slice = extractArrayLiteralSource(source, anchor);
  if (slice === null) {
    violations.push(`${rel}: 未找到 ${label}（锚点：${anchor}）`);
    return violations;
  }
  const blocks = extractColorBlocks(slice);
  const entryCount = [...slice.matchAll(entryPattern)].length;
  if (entryCount === 0 || blocks.length === 0) {
    violations.push(`${rel}: ${label} 未提取到任何 colors 定义（${entryCount} 个条目 / ${blocks.length} 个色板）`);
    return violations;
  }
  if (entryCount !== blocks.length) {
    violations.push(
      `${rel}: ${label} 共 ${entryCount} 个条目但只有 ${blocks.length} 个 colors 色板，疑似有主题缺 colors`,
    );
  }
  blocks.forEach((body, idx) => {
    const result = validateThemeKit(parseColorObject(body));
    if (!result.ok) {
      violations.push(
        `${rel}: ${label} 第 ${idx + 1} 套主题不符合套件契约：${formatThemeKitDiagnostics(result.diagnostics)}`,
      );
    }
  });
  return violations;
}

function checkBuiltinThemeKits() {
  const violations = [];
  const themePath = join(SRC, "theme.ts");
  const preinstalledPath = join(ROOT, "apps/server/src/core/preinstalled-plugins.ts");
  violations.push(
    ...checkThemeKitDefinitions({
      rel: "apps/web/src/theme.ts",
      source: readFileSync(themePath, "utf8"),
      anchor: "export const BUILTIN_THEMES",
      entryPattern: /\bname:\s*"/g,
      label: "BUILTIN_THEMES",
    }),
  );
  violations.push(
    ...checkThemeKitDefinitions({
      rel: "apps/server/src/core/preinstalled-plugins.ts",
      source: readFileSync(preinstalledPath, "utf8"),
      anchor: "const PREINSTALLED_PACKS",
      entryPattern: /\bappearance:\s*"/g,
      label: "PREINSTALLED_PACKS 预装主题",
    }),
  );
  return violations;
}

function runCli() {
  const violations = [];
  function walk(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(tsx?|css)$/.test(name)) {
        const text = readFileSync(p, "utf8");
        const rel = p.slice(ROOT.length).replace(/\\/g, "/");
        violations.push(...checkTokenViolations(text, rel));
      }
    }
  }
  walk(SRC);
  violations.push(...checkBuiltinThemeKits());

  if (violations.length) {
    console.error(`check-style-tokens: ${violations.length} violation(s)`);
    for (const v of violations) console.error("  " + v);
    process.exit(1);
  }
  console.log("check-style-tokens: clean");
}

function isMainModule() {
  if (!process.argv[1]) return false;
  const a = resolve(fileURLToPath(import.meta.url));
  const b = resolve(process.argv[1]);
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

if (isMainModule()) {
  runCli();
}
