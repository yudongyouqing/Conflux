import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Static API-surface invariant (AGENTS.md "no orphaned api.* helpers"):
 * every method on the `api` object in `src/api.ts` must be referenced by at
 * least one other module under `src/`. A method with zero live callers is a
 * half-built feature surface and must be deleted instead of shipped.
 *
 * Known limits of this static scan (kept deliberate — a regex comment-stripper
 * is more fragile than the gap it closes):
 * - Comments/strings mentioning `api.NAME` count as references.
 * - A component that is itself unmounted still counts as a caller (the scan
 *   cannot see the mount graph) — deleting unmounted components stays a
 *   review-time duty.
 */
const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(webRoot, "src");
const apiPath = join(srcDir, "api.ts");

function collectSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) collectSourceFiles(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

const apiSource = readFileSync(apiPath, "utf8");
const apiObjectStart = apiSource.indexOf("export const api = {");
assert.ok(apiObjectStart >= 0, "src/api.ts must export the `api` object literal");
// Bound the scan to the object literal itself so later top-level statements
// with 2-space-indented `key:` lines cannot be miscollected as api methods.
const apiObjectEnd = apiSource.indexOf("\n};", apiObjectStart);
assert.ok(apiObjectEnd > apiObjectStart, "failed to locate the end of the `api` object literal");

const methodNames = [
  ...apiSource.slice(apiObjectStart, apiObjectEnd).matchAll(/^  ([A-Za-z_$][\w$]*):/gm),
].map((m) => m[1]);
assert.ok(methodNames.length > 0, "failed to extract any api method names");

const consumerFiles = collectSourceFiles(srcDir).filter((f) => f !== apiPath);
const consumerSources = consumerFiles.map((f) => readFileSync(f, "utf8"));

describe("api surface invariants", () => {
  it("every api.* method has at least one live caller in src/ (excluding api.ts itself)", () => {
    const orphans: string[] = [];
    for (const name of methodNames) {
      // Strict receiver match only: `api.NAME` as a value or call, including
      // multiline chain continuations (`api\n  .NAME(` — `\s*` spans newlines).
      // The lookbehind keeps `this.api.NAME` counting while a receiver whose
      // identifier merely ends in "api" (`pluginapi.NAME`) must NOT count.
      // Note: destructuring (`const { x } = api`) would evade this pattern and
      // false-fail; the codebase imports `api` by name, so keep it that way.
      const usage = new RegExp(`(?<![\\w$])api\\s*\\.\\s*${name}\\b`);
      const hasCaller = consumerSources.some((src) => usage.test(src));
      if (!hasCaller) orphans.push(name);
    }
    assert.deepEqual(
      orphans,
      [],
      `api.* methods with zero callers in apps/web/src (delete them or wire up a UI): ${orphans.join(", ")}`,
    );
  });
});
