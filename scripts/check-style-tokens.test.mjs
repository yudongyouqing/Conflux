import test from "node:test";
import assert from "node:assert/strict";
import { checkTokenViolations } from "./check-style-tokens.mjs";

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
