import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

    const res = stageServerBundle({ repoRoot: root, outDir });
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

    stageServerBundle({ repoRoot: root, outDir, platform: "linux", arch: "x64" });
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
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk"), { recursive: true });
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64"), { recursive: true });
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl"), { recursive: true });
    mkdirSync(join(root, "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64"), { recursive: true });

    writeFileSync(join(root, "apps/server/dist/index.js"), "console.log('server');");
    writeFileSync(join(root, "apps/web/dist/index.html"), "<!doctype html>");
    writeFileSync(
      join(root, "apps/server/package.json"),
      JSON.stringify({
        name: "conflux",
        version: "0.5.0",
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
        },
      }),
    );
    writeFileSync(
      join(root, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/package.json"),
      JSON.stringify({
        name: "@anthropic-ai/claude-agent-sdk-linux-x64",
        version: "0.3.339",
        os: ["linux"],
        cpu: ["x64"],
      }),
    );
    writeFileSync(
      join(root, "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/package.json"),
      JSON.stringify({
        name: "@anthropic-ai/claude-agent-sdk-linux-x64-musl",
        version: "0.3.339",
        os: ["linux"],
        cpu: ["x64"],
      }),
    );
    writeFileSync(
      join(root, "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/package.json"),
      JSON.stringify({
        name: "@anthropic-ai/claude-agent-sdk-darwin-arm64",
        version: "0.3.339",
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
    });
    assert.equal(res.copiedPackages.includes("@anthropic-ai/claude-agent-sdk-linux-x64"), true);
    assert.equal(res.copiedPackages.includes("@anthropic-ai/claude-agent-sdk-linux-x64-musl"), false);
    assert.equal(res.copiedPackages.includes("@anthropic-ai/claude-agent-sdk-darwin-arm64"), false);
    assert.equal(
      existsSync(join(outDir, "server/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl")),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
