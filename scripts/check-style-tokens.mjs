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
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
