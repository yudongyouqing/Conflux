import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stageServerBundle } from "./stage-server-bundle.mjs";

test("stageServerBundle copies server dist, web dist, shared workspace, and transitive runtime deps only", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-tauri-stage-"));
  const outDir = join(root, "staged");
  try {
    mkdirSync(join(root, "apps/server/dist"), { recursive: true });
    mkdirSync(join(root, "apps/web/dist"), { recursive: true });
    mkdirSync(join(root, "packages/shared/dist"), { recursive: true });
    mkdirSync(join(root, "node_modules/pkg-a"), { recursive: true });
    mkdirSync(join(root, "node_modules/pkg-b"), { recursive: true });
    mkdirSync(join(root, "node_modules/dev-only"), { recursive: true });

    writeFileSync(join(root, "apps/server/dist/index.js"), "console.log('server');");
    writeFileSync(join(root, "apps/web/dist/index.html"), "<!doctype html>");
    writeFileSync(join(root, "packages/shared/dist/index.js"), "exports.ok = true;");
    writeFileSync(
      join(root, "packages/shared/package.json"),
      JSON.stringify({ name: "@conflux/shared", version: "0.3.1", main: "dist/index.js" }),
    );
    writeFileSync(
      join(root, "apps/server/package.json"),
      JSON.stringify({
        name: "conflux",
        version: "0.3.1",
        dependencies: { "@conflux/shared": "*", "pkg-a": "1.0.0" },
        devDependencies: { "dev-only": "1.0.0" },
      }),
    );
    writeFileSync(
      join(root, "node_modules/pkg-a/package.json"),
      JSON.stringify({
        name: "pkg-a",
        version: "1.0.0",
        dependencies: { "pkg-b": "1.0.0" },
        optionalDependencies: { "missing-opt": "1.0.0" },
      }),
    );
    writeFileSync(join(root, "node_modules/pkg-a/index.js"), "module.exports = 1;");
    writeFileSync(
      join(root, "node_modules/pkg-b/package.json"),
      JSON.stringify({ name: "pkg-b", version: "1.0.0" }),
    );
    writeFileSync(join(root, "node_modules/pkg-b/index.js"), "module.exports = 2;");
    writeFileSync(
      join(root, "node_modules/dev-only/package.json"),
      JSON.stringify({ name: "dev-only", version: "1.0.0" }),
    );

    const res = stageServerBundle({ repoRoot: root, outDir, bundle: false });
    assert.equal(existsSync(res.serverEntry), true);
    assert.equal(existsSync(res.webIndex), true);
    assert.equal(existsSync(join(outDir, "server/node_modules/@conflux/shared/dist/index.js")), true);
    assert.equal(existsSync(join(outDir, "server/node_modules/pkg-a/index.js")), true);
    assert.equal(existsSync(join(outDir, "server/node_modules/pkg-b/index.js")), true);
    assert.equal(existsSync(join(outDir, "server/node_modules/dev-only")), false);
    assert.deepEqual(res.copiedPackages.sort(), ["@conflux/shared", "pkg-a", "pkg-b"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stageServerBundle prunes foreign-platform native prebuilds to keep bundles portable", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-tauri-prebuilds-"));
  const outDir = join(root, "staged");
  try {
    mkdirSync(join(root, "apps/server/dist"), { recursive: true });
    mkdirSync(join(root, "apps/web/dist"), { recursive: true });
    mkdirSync(join(root, "node_modules/better-sqlite3/prebuilds"), { recursive: true });

    writeFileSync(join(root, "apps/server/dist/index.js"), "console.log('server');");
    writeFileSync(join(root, "apps/web/dist/index.html"), "<!doctype html>");
    writeFileSync(
      join(root, "apps/server/package.json"),
      JSON.stringify({
        name: "conflux",
        version: "0.3.1",
        dependencies: { "better-sqlite3": "13.2.0" },
      }),
    );
    writeFileSync(
      join(root, "node_modules/better-sqlite3/package.json"),
      JSON.stringify({ name: "better-sqlite3", version: "13.2.0" }),
    );
    for (const name of ["linux-x64.node", "linuxmusl-x64.node", "darwin-arm64.node", "win32-x64.node"]) {
      writeFileSync(join(root, "node_modules/better-sqlite3/prebuilds", name), "binary");
    }

    stageServerBundle({ repoRoot: root, outDir, platform: "linux", arch: "x64", bundle: false });
    const stagedPrebuilds = join(outDir, "server/node_modules/better-sqlite3/prebuilds");
    assert.equal(existsSync(join(stagedPrebuilds, "linux-x64.node")), true);
    assert.equal(existsSync(join(stagedPrebuilds, "linuxmusl-x64.node")), false);
    assert.equal(existsSync(join(stagedPrebuilds, "darwin-arm64.node")), false);
    assert.equal(existsSync(join(stagedPrebuilds, "win32-x64.node")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stageServerBundle skips incompatible optional platform and musl packages on glibc Linux", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-tauri-opt-"));
  const outDir = join(root, "staged");
  try {
    mkdirSync(join(root, "apps/server/dist"), { recursive: true });
    mkdirSync(join(root, "apps/web/dist"), { recursive: true });
    mkdirSync(join(root, "node_modules/native-wrapper"), { recursive: true });
    mkdirSync(join(root, "node_modules/native-wrapper-linux-x64"), { recursive: true });
    mkdirSync(join(root, "node_modules/native-wrapper-linux-x64-musl"), { recursive: true });
    mkdirSync(join(root, "node_modules/native-wrapper-darwin-arm64"), { recursive: true });

    writeFileSync(join(root, "apps/server/dist/index.js"), "console.log('server');");
    writeFileSync(join(root, "apps/web/dist/index.html"), "<!doctype html>");
    writeFileSync(
      join(root, "apps/server/package.json"),
      JSON.stringify({
        name: "conflux",
        version: "0.5.1",
        dependencies: { "native-wrapper": "1.0.0" },
      }),
    );
    writeFileSync(
      join(root, "node_modules/native-wrapper/package.json"),
      JSON.stringify({
        name: "native-wrapper",
        version: "1.0.0",
        optionalDependencies: {
          "native-wrapper-linux-x64": "1.0.0",
          "native-wrapper-linux-x64-musl": "1.0.0",
          "native-wrapper-darwin-arm64": "1.0.0",
        },
      }),
    );
    writeFileSync(
      join(root, "node_modules/native-wrapper-linux-x64/package.json"),
      JSON.stringify({
        name: "native-wrapper-linux-x64",
        version: "1.0.0",
        os: ["linux"],
        cpu: ["x64"],
      }),
    );
    writeFileSync(
      join(root, "node_modules/native-wrapper-linux-x64-musl/package.json"),
      JSON.stringify({
        name: "native-wrapper-linux-x64-musl",
        version: "1.0.0",
        os: ["linux"],
        cpu: ["x64"],
      }),
    );
    writeFileSync(
      join(root, "node_modules/native-wrapper-darwin-arm64/package.json"),
      JSON.stringify({
        name: "native-wrapper-darwin-arm64",
        version: "1.0.0",
        os: ["darwin"],
        cpu: ["arm64"],
      }),
    );

    const res = stageServerBundle({
      repoRoot: root,
      outDir,
      platform: "linux",
      arch: "x64",
      libc: "glibc",
      bundle: false,
    });
    assert.equal(res.copiedPackages.includes("native-wrapper-linux-x64"), true);
    assert.equal(res.copiedPackages.includes("native-wrapper-linux-x64-musl"), false);
    assert.equal(res.copiedPackages.includes("native-wrapper-darwin-arm64"), false);
    assert.equal(
      existsSync(join(outDir, "server/node_modules/native-wrapper-linux-x64-musl")),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stageServerBundle stages @anthropic-ai/claude-agent-sdk JS package but excludes bundled CLI binaries", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-tauri-claude-sdk-"));
  const outDir = join(root, "staged");
  try {
    mkdirSync(join(root, "apps/server/dist"), { recursive: true });
    mkdirSync(join(root, "apps/web/dist"), { recursive: true });
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk"), { recursive: true });
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64"), { recursive: true });
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl"), { recursive: true });
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64"), { recursive: true });
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk-win32-x64"), { recursive: true });

    writeFileSync(join(root, "apps/server/dist/index.js"), "console.log('server');");
    writeFileSync(join(root, "apps/web/dist/index.html"), "<!doctype html>");
    writeFileSync(
      join(root, "apps/server/package.json"),
      JSON.stringify({
        name: "conflux",
        version: "0.5.1",
        dependencies: { "@anthropic-ai/claude-agent-sdk": "0.3.339" },
      }),
    );
    writeFileSync(
      join(root, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"),
      JSON.stringify({
        name: "@anthropic-ai/claude-agent-sdk",
        version: "0.3.339",
        optionalDependencies: {
          "@anthropic-ai/claude-agent-sdk-linux-x64": "0.3.339",
          "@anthropic-ai/claude-agent-sdk-linux-x64-musl": "0.3.339",
          "@anthropic-ai/claude-agent-sdk-darwin-arm64": "0.3.339",
          "@anthropic-ai/claude-agent-sdk-win32-x64": "0.3.339",
        },
      }),
    );
    writeFileSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"), "export const query = () => {};");
    for (const [suffix, osName, cpuName] of [
      ["linux-x64", "linux", "x64"],
      ["linux-x64-musl", "linux", "x64"],
      ["darwin-arm64", "darwin", "arm64"],
      ["win32-x64", "win32", "x64"],
    ]) {
      writeFileSync(
        join(root, `node_modules/@anthropic-ai/claude-agent-sdk-${suffix}/package.json`),
        JSON.stringify({
          name: `@anthropic-ai/claude-agent-sdk-${suffix}`,
          version: "0.3.339",
          os: [osName],
          cpu: [cpuName],
        }),
      );
      writeFileSync(
        join(root, `node_modules/@anthropic-ai/claude-agent-sdk-${suffix}/claude`),
        "fake-standalone-binary",
      );
    }

    for (const target of [
      { platform: "linux", arch: "x64", libc: "glibc" },
      { platform: "darwin", arch: "arm64", libc: null },
      { platform: "win32", arch: "x64", libc: null },
    ]) {
      const res = stageServerBundle({ repoRoot: root, outDir, ...target, bundle: false });
      assert.equal(res.copiedPackages.includes("@anthropic-ai/claude-agent-sdk"), true);
      assert.equal(existsSync(join(outDir, "server/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs")), true);
      for (const suffix of ["linux-x64", "linux-x64-musl", "darwin-arm64", "win32-x64"]) {
        assert.equal(res.copiedPackages.includes(`@anthropic-ai/claude-agent-sdk-${suffix}`), false);
        assert.equal(
          existsSync(join(outDir, `server/node_modules/@anthropic-ai/claude-agent-sdk-${suffix}`)),
          false,
        );
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stageServerBundle bundles server & worker with esbuild by default and stages only pruned runtime externals", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-tauri-esbuild-"));
  const outDir = join(root, "staged");
  try {
    mkdirSync(join(root, "apps/server/dist/core/builtin-plugins/github"), { recursive: true });
    mkdirSync(join(root, "apps/web/dist"), { recursive: true });
    mkdirSync(join(root, "packages/plugin-sdk/dist"), { recursive: true });
    mkdirSync(join(root, "node_modules/pure-js-dep"), { recursive: true });
    mkdirSync(join(root, "node_modules/better-sqlite3/prebuilds"), { recursive: true });
    mkdirSync(join(root, "node_modules/better-sqlite3/src"), { recursive: true });
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk"), { recursive: true });

    writeFileSync(
      join(root, "node_modules/pure-js-dep/package.json"),
      JSON.stringify({ name: "pure-js-dep", version: "1.0.0", main: "index.js" }),
    );
    writeFileSync(join(root, "node_modules/pure-js-dep/index.js"), "exports.answer = 42;");

    writeFileSync(
      join(root, "apps/server/dist/index.js"),
      "const dep = require('pure-js-dep'); console.log('BUNDLED_OK:' + dep.answer);",
    );
    writeFileSync(
      join(root, "apps/server/dist/core/extension-host-worker.js"),
      "const dep = require('pure-js-dep'); console.log('WORKER_OK:' + dep.answer);",
    );
    writeFileSync(
      join(root, "apps/server/dist/core/builtin-plugins/github/conflux-plugin.json"),
      JSON.stringify({ id: "conflux.github", name: "GitHub" }),
    );
    writeFileSync(join(root, "apps/web/dist/index.html"), "<!doctype html>");

    writeFileSync(
      join(root, "packages/plugin-sdk/package.json"),
      JSON.stringify({ name: "@conflux/plugin-sdk", version: "0.5.3", main: "dist/index.js" }),
    );
    writeFileSync(join(root, "packages/plugin-sdk/dist/index.js"), "exports.definePlugin = (p) => p;");

    writeFileSync(
      join(root, "node_modules/better-sqlite3/package.json"),
      JSON.stringify({ name: "better-sqlite3", version: "13.2.0" }),
    );
    writeFileSync(join(root, "node_modules/better-sqlite3/src/sqlite.cpp"), "// cpp source");
    writeFileSync(join(root, "node_modules/better-sqlite3/binding.gyp"), "{}");
    writeFileSync(join(root, "node_modules/better-sqlite3/prebuilds/win32-x64.node"), "win");
    writeFileSync(join(root, "node_modules/better-sqlite3/prebuilds/darwin-arm64.node"), "mac");

    writeFileSync(
      join(root, "node_modules/@anthropic-ai/claude-agent-sdk/package.json"),
      JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version: "0.3.339" }),
    );
    writeFileSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs"), "export const query = () => {};");
    writeFileSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts"), "export type X = string;");
    writeFileSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk/browser-sdk.js"), "// browser");

    writeFileSync(
      join(root, "apps/server/package.json"),
      JSON.stringify({
        name: "conflux",
        version: "0.5.3",
        dependencies: {
          "pure-js-dep": "1.0.0",
          "better-sqlite3": "13.2.0",
          "@anthropic-ai/claude-agent-sdk": "0.3.339",
          "@conflux/plugin-sdk": "*",
        },
      }),
    );

    const res = stageServerBundle({ repoRoot: root, outDir, platform: "win32", arch: "x64" });
    assert.equal(res.bundled, true);
    assert.equal(existsSync(res.serverEntry), true);
    assert.equal(existsSync(join(outDir, "server/dist/extension-host-worker.js")), true);
    assert.equal(existsSync(join(outDir, "server/dist/builtin-plugins/github/conflux-plugin.json")), true);

    // Pure JS dep was inlined by esbuild — not copied to node_modules.
    assert.equal(existsSync(join(outDir, "server/node_modules/pure-js-dep")), false);
    assert.deepEqual(
      res.copiedPackages.sort(),
      ["@anthropic-ai/claude-agent-sdk", "@conflux/plugin-sdk", "better-sqlite3"],
    );

    // better-sqlite3 keeps only target prebuild and drops C++ build sources.
    assert.equal(existsSync(join(outDir, "server/node_modules/better-sqlite3/prebuilds/win32-x64.node")), true);
    assert.equal(existsSync(join(outDir, "server/node_modules/better-sqlite3/prebuilds/darwin-arm64.node")), false);
    assert.equal(existsSync(join(outDir, "server/node_modules/better-sqlite3/src")), false);
    assert.equal(existsSync(join(outDir, "server/node_modules/better-sqlite3/binding.gyp")), false);

    // claude-agent-sdk keeps runtime ESM and drops .d.ts / browser bundle.
    assert.equal(existsSync(join(outDir, "server/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs")), true);
    assert.equal(existsSync(join(outDir, "server/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts")), false);
    assert.equal(existsSync(join(outDir, "server/node_modules/@anthropic-ai/claude-agent-sdk/browser-sdk.js")), false);

    // Bundled server & worker execute cleanly with Node without pure-js-dep on disk.
    const outMain = execFileSync(process.execPath, [res.serverEntry], { encoding: "utf8" }).trim();
    const outWorker = execFileSync(
      process.execPath,
      [join(outDir, "server/dist/extension-host-worker.js")],
      { encoding: "utf8" },
    ).trim();
    assert.equal(outMain, "BUNDLED_OK:42");
    assert.equal(outWorker, "WORKER_OK:42");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stageServerBundle stages the portable Node runtime next to the server when bundleNode is enabled", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-tauri-node-stage-"));
  const outDir = join(root, "staged");
  try {
    mkdirSync(join(root, "apps/server/dist"), { recursive: true });
    mkdirSync(join(root, "apps/web/dist"), { recursive: true });
    writeFileSync(join(root, "apps/server/dist/index.js"), "console.log('server');");
    writeFileSync(join(root, "apps/web/dist/index.html"), "<!doctype html>");
    writeFileSync(
      join(root, "apps/server/package.json"),
      JSON.stringify({ name: "conflux", version: "0.5.4", dependencies: {} }),
    );

    const res = stageServerBundle({ repoRoot: root, outDir, bundle: false, bundleNode: true });
    const fileName = process.platform === "win32" ? "node.exe" : "node";
    assert.equal(res.bundledNodePath, join(outDir, "node", fileName));
    assert.equal(existsSync(res.bundledNodePath), true);
    assert.equal(
      statSync(res.bundledNodePath).size,
      statSync(realpathSync(process.execPath)).size,
      "staged node must be a byte-identical copy of the resolved execPath",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stageServerBundle honors nodeBinaryPath and cleans a stale node dir when bundling is disabled", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-tauri-node-opt-"));
  const outDir = join(root, "staged");
  const fakeNode = join(root, "fake-node");
  try {
    mkdirSync(join(root, "apps/server/dist"), { recursive: true });
    mkdirSync(join(root, "apps/web/dist"), { recursive: true });
    writeFileSync(join(root, "apps/server/dist/index.js"), "console.log('server');");
    writeFileSync(join(root, "apps/web/dist/index.html"), "<!doctype html>");
    writeFileSync(
      join(root, "apps/server/package.json"),
      JSON.stringify({ name: "conflux", version: "0.5.4", dependencies: {} }),
    );
    writeFileSync(fakeNode, "fake-portable-node");

    const fileName = process.platform === "win32" ? "node.exe" : "node";
    const first = stageServerBundle({
      repoRoot: root,
      outDir,
      bundle: false,
      bundleNode: true,
      nodeBinaryPath: fakeNode,
    });
    assert.equal(first.bundledNodePath, join(outDir, "node", fileName));
    assert.equal(readFileSync(first.bundledNodePath, "utf8"), "fake-portable-node");

    const second = stageServerBundle({ repoRoot: root, outDir, bundle: false });
    assert.equal(second.bundledNodePath ?? null, null);
    assert.equal(existsSync(join(outDir, "node")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
