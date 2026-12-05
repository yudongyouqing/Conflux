import test from "node:test";
import assert from "node:assert/strict";
import { findIssueRefsInComments, findStrayArtifacts } from "./check-repo-invariants.mjs";
import { checkTokenViolations } from "./check-style-tokens.mjs";

test("findIssueRefsInComments catches issue and PR references in comments", () => {
  const sample = [
    "// Keep this timeout aligned with PR #127",
    "const x = 1;",
    "/* regression guard for issue #42 */",
    "// fixed in #392",
  ].join("\n");
  const violations = findIssueRefsInComments(sample, "apps/server/src/example.ts");
  assert.equal(violations.length, 3);
  assert.match(violations[0], /:1:/);
  assert.match(violations[1], /:3:/);
  assert.match(violations[2], /:4:/);
});

test("findIssueRefsInComments ignores URLs in strings and hex colors in color comments", () => {
  const sample = [
    'const url = "https://github.com/org/repo/issues/123#45";',
    'const label = "see #99 in changelog";',
    "// Accent hex color #000000 and #333 fallback",
    "// Explain why: serial runner avoids 2s process inspection timeout",
  ].join("\n");
  const violations = findIssueRefsInComments(sample, "apps/web/src/example.tsx");
  assert.deepEqual(violations, []);
});

test("checkTokenViolations catches sub-11px fonts, raw gray/surface/shadow utilities, and bg-accent text-white", () => {
  const sample = [
    '<div className="text-[10px] bg-gray-100 text-slate-600 bg-white shadow-md">',
    '  <span style={{ fontSize: "font-size: 9px" }} />',
    '  <button className="bg-accent text-white">Go</button>',
    "</div>",
  ].join("\n");
  const violations = checkTokenViolations(sample, "apps/web/src/Sample.tsx");
  assert.equal(violations.length, 7);
  assert.ok(violations.some((v) => v.includes("text-[10px]")));
  assert.ok(violations.some((v) => v.includes("font-size 9px")));
  assert.ok(violations.some((v) => v.includes("bg-gray-100")));
  assert.ok(violations.some((v) => v.includes("text-slate-600")));
  assert.ok(violations.some((v) => v.includes("bg-white")));
  assert.ok(violations.some((v) => v.includes("shadow-md")));
  assert.ok(violations.some((v) => v.includes("bg-accent paired with text-white")));
});

test("checkTokenViolations allows semantic tokens and annotated token exceptions", () => {
  const sample = [
    '<div className="text-2xs bg-surface text-ink border-line">',
    "  {/* token-exception: dark hljs code fence */}",
    '  <pre className="bg-gray-900 text-gray-100" />',
    '  <button className="bg-accent text-on-accent">Go</button>',
    "</div>",
  ].join("\n");
  const violations = checkTokenViolations(sample, "apps/web/src/Clean.tsx");
  assert.deepEqual(violations, []);
});

test("findStrayArtifacts catches temp test loaders, build dirs, browser profiles, and crash dumps", () => {
  const paths = [
    ".superpowers/prototype.html",
    ".thread-status-test-loader.mjs",
    "apps/server/.thread-diagnostics-test-build/index.js",
    ".thread-status-browser/Crashpad/report.dmp",
    "Local State.tmp",
    "apps/server/src/core/threads/store.ts",
    "apps/web/tailwind.config.js",
  ];
  const violations = findStrayArtifacts(paths);
  assert.equal(violations.length, 5);
  assert.ok(violations.some((v) => v.includes(".superpowers")));
  assert.ok(violations.some((v) => v.includes("test-loader")));
  assert.ok(violations.some((v) => v.includes("test-build")));
  assert.ok(violations.some((v) => v.includes("-browser")));
  assert.ok(violations.some((v) => v.includes(".tmp")));
});
