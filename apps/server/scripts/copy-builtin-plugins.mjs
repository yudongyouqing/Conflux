#!/usr/bin/env node
/**
 * Copy the pre-bundled builtin executable plugins (conflux-plugin.json +
 * index.mjs) from src into dist so compiled server builds can load them
 * through the Extension Host. Plain tsc only emits compiled JS and leaves
 * these static assets behind.
 *
 * Implemented with explicit read/write recursion: fs.cpSync recursive crashes
 * on some Windows setups (non-ASCII working directories).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, "..", "src", "core", "builtin-plugins");
const dest = join(here, "..", "dist", "core", "builtin-plugins");

function copyTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const fromPath = join(from, entry.name);
    const toPath = join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(fromPath, toPath);
      continue;
    }
    writeFileSync(toPath, readFileSync(fromPath));
  }
}

if (!existsSync(src)) {
  console.error("copy-builtin-plugins: source directory missing:", src);
  process.exit(1);
}
mkdirSync(dirname(dest), { recursive: true });
rmSync(dest, { recursive: true, force: true });
copyTree(src, dest);
console.log("copy-builtin-plugins: copied builtin plugins to", dest);
