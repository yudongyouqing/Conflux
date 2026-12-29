import test from "node:test";
import assert from "node:assert/strict";
import {
  checkThemeKitDefinitions,
  checkTokenViolations,
  extractArrayLiteralSource,
  extractColorBlocks,
  parseColorObject,
} from "./check-style-tokens.mjs";
import {
  THEME_KIT_CATEGORIES,
  THEME_KIT_COLOR_KEYS,
  formatThemeKitDiagnostics,
  validateThemeKit,
} from "@conflux/shared";

test("checkTokenViolations blocks every raw Tailwind palette hue with numeric scales", () => {
  const sample = [
    '<span className="text-emerald-700">ok</span>',
    '<div className="bg-neutral-100/80">tile</div>',
    '<div className="border-blue-500">edge</div>',
    '<div className="ring-amber-400">focus</div>',
    '<div className="from-rose-600/90">gradient</div>',
    '<div className="to-cyan-500">gradient</div>',
    '<div className="via-fuchsia-400">gradient</div>',
    '<div className="text-slate-600">gray family still blocked</div>',
    '<div className="bg-lime-300">hue</div>',
    '<div className="text-pink-600">hue</div>',
    '<div className="bg-teal-700/90">hue</div>',
    '<div className="text-indigo-900">hue</div>',
  ].join("\n");
  const violations = checkTokenViolations(sample, "apps/web/src/Palette.tsx");
  assert.equal(violations.length, 12);
  for (const cls of [
    "text-emerald-700",
    "bg-neutral-100/80",
    "border-blue-500",
    "ring-amber-400",
    "from-rose-600/90",
    "to-cyan-500",
    "via-fuchsia-400",
    "text-slate-600",
    "bg-lime-300",
    "text-pink-600",
    "bg-teal-700/90",
    "text-indigo-900",
  ]) {
    assert.ok(violations.some((v) => v.includes(cls)), `expected a violation for ${cls}`);
  }
});

test("checkTokenViolations allows semantic tokens including the neutral identity token", () => {
  const sample = [
    '<div className="bg-tile text-ink-muted border-line">',
    '  <button className="bg-accent text-on-accent">Go</button>',
    '  <span className="bg-success-soft text-danger" />',
    '  <span className="text-warning bg-info-soft" />',
    '  <span className="bg-neutral bg-neutral-soft text-2xs" />',
    "</div>",
  ].join("\n");
  const violations = checkTokenViolations(sample, "apps/web/src/Clean.tsx");
  assert.deepEqual(violations, []);
});

test("checkTokenViolations honors token-exception annotations on the same or previous line", () => {
  const sample = [
    "// token-exception: per-project identity palette fixed across themes",
    'const TONES = ["bg-rose-600/90 text-white",',
    '  "bg-blue-600/90 text-white",',
    '  "bg-emerald-700/90 text-white"];',
    'const other = "text-purple-400"; // token-exception: runtime brand glyph',
    'const plain = "no classes here";',
    'const raw = "text-orange-500";',
  ].join("\n");
  const violations = checkTokenViolations(sample, "apps/web/src/Exceptions.tsx");
  assert.equal(violations.length, 3);
  assert.ok(violations.some((v) => v.includes("bg-blue-600/90")));
  assert.ok(violations.some((v) => v.includes("bg-emerald-700/90")));
  assert.ok(violations.some((v) => v.includes("text-orange-500")));
});

test("checkTokenViolations keeps the legacy guards: font floor, surfaces, shadows, accent pairing, transition-all", () => {
  const sample = [
    '<div className="text-[10px] bg-white shadow-xl transition-all">',
    '  <span style={{ fontSize: "font-size: 9px" }} />',
    '  <button className="bg-accent text-white">Go</button>',
    "</div>",
  ].join("\n");
  const violations = checkTokenViolations(sample, "apps/web/src/Legacy.tsx");
  assert.equal(violations.length, 6);
  assert.ok(violations.some((v) => v.includes("text-[10px]")));
  assert.ok(violations.some((v) => v.includes("font-size 9px")));
  assert.ok(violations.some((v) => v.includes("bg-white")));
  assert.ok(violations.some((v) => v.includes("shadow-xl")));
  assert.ok(violations.some((v) => v.includes("bg-accent paired with text-white")));
  assert.ok(violations.some((v) => v.includes("transition-all")));
});

const FULL_KIT = {
  ink: "#121216",
  rail: "#f3f3f6",
  paper: "#f9f9fb",
  surface: "#ffffff",
  elev: "#f4f4f7",
  line: "#eaebf0",
  lineStrong: "#d6d8e0",
  accent: "#121216",
  accentDeep: "#000000",
  accentSoft: "#ecedf2",
  success: "#15803d",
  successSoft: "#dcfce7",
  warning: "#b45309",
  warningSoft: "#fef3c7",
  danger: "#b91c1c",
  dangerSoft: "#fee2e2",
  info: "#4f46e5",
  infoSoft: "#eef2ff",
  neutral: "#71717a",
  neutralSoft: "#f4f4f5",
};

test("Theme Kit contract covers every themed CSS token category exactly once", () => {
  // 20 keys, 9 categories, no key listed twice across categories.
  assert.equal(THEME_KIT_COLOR_KEYS.length, 20);
  assert.equal(new Set(THEME_KIT_COLOR_KEYS).size, 20);
  assert.deepEqual(
    THEME_KIT_CATEGORIES.map((c) => c.id),
    [
      "ink",
      "surface",
      "line",
      "accent",
      "success",
      "warning",
      "danger",
      "info",
      "neutral",
    ],
  );
});

test("validateThemeKit accepts a complete kit and normalizes hex values", () => {
  const result = validateThemeKit({ ...FULL_KIT, accent: " #4353FF " });
  assert.equal(result.ok, true);
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.colors?.accent, "#4353ff");
  assert.equal(result.colors?.danger, "#b91c1c");
});

test("validateThemeKit rejects a kit missing a whole category, naming the exact keys", () => {
  const partial = { ...FULL_KIT };
  delete partial.danger;
  delete partial.dangerSoft;
  const result = validateThemeKit(partial);
  assert.equal(result.ok, false);
  assert.equal(result.colors, null);
  assert.equal(result.diagnostics.length, 1);
  assert.equal(result.diagnostics[0].category, "danger");
  assert.deepEqual(result.diagnostics[0].missing, ["danger", "dangerSoft"]);
  assert.match(formatThemeKitDiagnostics(result.diagnostics), /语义色（危险）缺少 danger、dangerSoft/);
});

test("validateThemeKit rejects non-hex values and non-object input without guessing defaults", () => {
  const badHex = validateThemeKit({ ...FULL_KIT, lineStrong: "silver", ink: "#12g45z" });
  assert.equal(badHex.ok, false);
  const invalidKeys = badHex.diagnostics.flatMap((d) => d.invalid);
  assert.deepEqual(invalidKeys.sort(), ["ink", "lineStrong"]);

  assert.equal(validateThemeKit(null).ok, false);
  assert.equal(validateThemeKit("dark").ok, false);
  // 每个分类都应被点名，绝不静默补全。
  const empty = validateThemeKit({});
  assert.equal(empty.diagnostics.length, THEME_KIT_CATEGORIES.length);
});

test("checkThemeKitDefinitions catches a builtin theme missing a category", () => {
  const source = [
    "export const BUILTIN_THEMES: CustomTheme[] = [",
    "  {",
    '    name: "缺危险色",',
    "    colors: {",
    ...Object.entries(FULL_KIT)
      .filter(([key]) => key !== "danger" && key !== "dangerSoft")
      .map(([key, value]) => `      ${key}: "${value}",`),
    "    },",
    "  },",
    "];",
  ].join("\n");
  const violations = checkThemeKitDefinitions({
    rel: "apps/web/src/theme.ts",
    source,
    anchor: "export const BUILTIN_THEMES",
    entryPattern: /\bname:\s*"/g,
    label: "BUILTIN_THEMES",
  });
  assert.equal(violations.length, 1);
  assert.match(violations[0], /第 1 套主题不符合套件契约/);
  assert.match(violations[0], /语义色（危险）缺少 danger、dangerSoft/);
});

test("checkThemeKitDefinitions catches non-hex values and vanished colors blocks", () => {
  const brokenHex = checkThemeKitDefinitions({
    rel: "x.ts",
    source: `export const BUILTIN_THEMES = [\n  { name: "坏值", colors: { ${Object.entries(FULL_KIT)
      .map(([key, value], idx) => (idx === 0 ? `${key}: "not-hex"` : `${key}: "${value}"`))
      .join(", ")} } },\n];`,
    anchor: "export const BUILTIN_THEMES",
    entryPattern: /\bname:\s*"/g,
    label: "BUILTIN_THEMES",
  });
  assert.equal(brokenHex.length, 1);
  assert.match(brokenHex[0], /ink 不是 #rrggbb 色值/);

  const noColors = checkThemeKitDefinitions({
    rel: "x.ts",
    source: 'export const BUILTIN_THEMES = [\n  { name: "空壳" },\n];',
    anchor: "export const BUILTIN_THEMES",
    entryPattern: /\bname:\s*"/g,
    label: "BUILTIN_THEMES",
  });
  assert.equal(noColors.length, 1);
  assert.match(noColors[0], /1 个条目 \/ 0 个色板/);

  const missingAnchor = checkThemeKitDefinitions({
    rel: "x.ts",
    source: "export const SOMETHING_ELSE = [];",
    anchor: "export const BUILTIN_THEMES",
    entryPattern: /\bname:\s*"/g,
    label: "BUILTIN_THEMES",
  });
  assert.equal(missingAnchor.length, 1);
  assert.match(missingAnchor[0], /未找到 BUILTIN_THEMES/);
});

test("checkThemeKitDefinitions accepts a compliant multi-theme source and skips type annotations", () => {
  const source = [
    "const BUILTIN_PLUGINS: BuiltinPluginDef[] = [",
    "  {",
    "    manifest: {",
    '      id: "conflux.theme-x",',
    "      contributes: {",
    "        themes: [",
    "          {",
    '          id: "x",',
    '          label: "X",',
    '          appearance: "dark",',
    "          colors: {",
    ...Object.entries(FULL_KIT).map(([key, value]) => `            ${key}: "${value}",`),
    "          },",
    "          },",
    "        ],",
    "      },",
    "    },",
    "    css: '',",
    "  },",
    "];",
  ].join("\n");
  const violations = checkThemeKitDefinitions({
    rel: "apps/server/src/core/plugins.ts",
    source,
    anchor: "const BUILTIN_PLUGINS",
    entryPattern: /\bappearance:\s*"/g,
    label: "BUILTIN_PLUGINS 主题",
  });
  assert.deepEqual(violations, []);
});

test("extraction helpers survive nested braces, strings, and comments", () => {
  const slice = extractArrayLiteralSource(
    'const X: Foo[] = [ { colors: { ink: "#000000" } }, { css: "} trick [" } ];',
    "const X",
  );
  assert.ok(slice.includes('css: "} trick ["'));

  const blocks = extractColorBlocks('colors: { ink: "#000000", accent: "#ff0000" } // colors: nope');
  assert.equal(blocks.length, 1);
  assert.deepEqual(parseColorObject(blocks[0]), { ink: "#000000", accent: "#ff0000" });
});
