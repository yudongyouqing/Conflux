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
