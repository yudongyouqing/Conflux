import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openDb } from "../core/db.js";
import { normalizePathKey } from "../core/git-worktree.js";
import {
  createProject,
  discoverProjectCandidates,
  ensureProjectForDir,
  findExistingProjectForDir,
  listProjects,
} from "../core/projects.js";
import { getThread } from "../core/threads/store.js";
import { ensureMcpThread } from "../mcp/server.js";

function makeTempFixture() {
  const root = mkdtempSync(join(tmpdir(), "conflux-proj-guard-"));
  const dataDir = join(root, "data");
  const repoDir = join(root, "main-repo");
  const nestedWt = join(repoDir, ".worktrees", "fix", "637-guard");
  const externalWt = join(root, "external-wt");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "dev@example.com"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Dev"], { cwd: repoDir, stdio: "ignore" });
  writeFileSync(join(repoDir, "README.md"), "# demo\n", "utf8");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["worktree", "add", "-b", "fix/637-nested", nestedWt], {
    cwd: repoDir,
    stdio: "ignore",
  });
  execFileSync("git", ["worktree", "add", "-b", "fix/637-external", externalWt], {
    cwd: repoDir,
    stdio: "ignore",
  });

  const db = openDb(join(dataDir, "conflux-v2.db"));
  return {
    db,
    root,
    repoDir,
    nestedWt,
    externalWt,
    cleanup() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("ensureMcpThread never auto-creates projects for unregistered directories or worktrees", async () => {
  const { db, repoDir, nestedWt, externalWt, cleanup } = makeTempFixture();
  try {
    assert.equal(listProjects(db).length, 0);

    // 1. Unregistered worktree + unregistered main repo: must NOT mint any project rows.
    const tNested = await ensureMcpThread(db, {
      id: "ext-nested-unregistered",
      project_dir: nestedWt,
      runtime: "claude",
    });
    const tExt = await ensureMcpThread(db, {
      id: "ext-external-unregistered",
      project_dir: externalWt,
      runtime: "claude",
    });
    assert.equal(listProjects(db).length, 0, "external MCP/hook registration must never auto-create projects");
    assert.equal(getThread(db, tNested)?.project_id, null);
    assert.equal(getThread(db, tExt)?.project_id, null);

    // 2. Once the user explicitly registers the main repo, both nested and external
    // linked worktrees attach to that registered project without creating duplicates.
    const proj = await createProject(db, { root_path: repoDir, name: "MainRepo" });
    assert.equal(listProjects(db).length, 1);

    const tNestedLinked = await ensureMcpThread(db, {
      id: "ext-nested-linked",
      project_dir: nestedWt,
      runtime: "claude",
    });
    const tExtLinked = await ensureMcpThread(db, {
      id: "ext-external-linked",
      project_dir: externalWt,
      runtime: "claude",
    });
    assert.equal(listProjects(db).length, 1);
    assert.equal(getThread(db, tNestedLinked)?.project_id, proj.id);
    assert.equal(getThread(db, tExtLinked)?.project_id, proj.id);
  } finally {
    cleanup();
  }
});

test("findExistingProjectForDir, ensureProjectForDir, and discoverProjectCandidates collapse git linked worktrees to main repo root", async () => {
  const { db, repoDir, nestedWt, externalWt, cleanup } = makeTempFixture();
  try {
    // ensureProjectForDir on an external linked worktree registers the main repo root, not the worktree.
    const ensured = await ensureProjectForDir(db, externalWt);
    assert.ok(ensured);
    assert.equal(
      normalizePathKey(realpathSync.native(ensured.root_path)),
      normalizePathKey(realpathSync.native(repoDir)),
    );
    assert.equal(listProjects(db).length, 1);

    // findExistingProjectForDir resolves both nested and external linked worktrees back to that project.
    assert.equal(findExistingProjectForDir(db, nestedWt)?.id, ensured.id);
    assert.equal(findExistingProjectForDir(db, externalWt)?.id, ensured.id);

    // Calling ensureProjectForDir on the nested worktree reuses the same project without minting a second row.
    const ensuredNested = await ensureProjectForDir(db, nestedWt);
    assert.equal(ensuredNested?.id, ensured.id);
    assert.equal(listProjects(db).length, 1);

    // Candidate discovery collapses worktree sessions under the main repo root.
    const candidates = await discoverProjectCandidates(db, [
      { runtime: "claude", cwd: nestedWt, last_activity_at: new Date().toISOString() },
      { runtime: "codex", cwd: externalWt, last_activity_at: new Date().toISOString() },
    ]);
    assert.equal(candidates.length, 1);
    assert.equal(
      normalizePathKey(realpathSync.native(candidates[0].root_path)),
      normalizePathKey(realpathSync.native(repoDir)),
    );
    assert.equal(candidates[0].session_count, 2);
  } finally {
    cleanup();
  }
});
