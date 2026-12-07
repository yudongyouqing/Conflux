import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDb } from "./helpers.js";
import {
  deleteSkillDeployment,
  deploySkillCopy,
  listSkillInventory,
  parseSkillFrontmatter,
  readSkillContent,
  toggleSkillDeployment,
  writeSkillContent,
} from "../core/skills.js";
import { startHttpServer } from "../http/server.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeSkill(dir: string, content: string): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "SKILL.md");
  writeFileSync(file, content, "utf8");
  return file;
}

test("parseSkillFrontmatter extracts single-line and folded multi-line metadata", () => {
  const md = [
    "---",
    'name: "code-review-pro"',
    "description: >",
    "  Multi-axis code review",
    "  before merging changes.",
    "---",
    "",
    "# Body",
  ].join("\n");
  const parsed = parseSkillFrontmatter(md, "fallback");
  assert.equal(parsed.name, "code-review-pro");
  assert.equal(parsed.description, "Multi-axis code review before merging changes.");
});

test("skills engine classifies Agent x Global/Project, detects hash drift, copies, toggles, edits, and guards paths", () => {
  const { db, cleanup } = makeDb();
  const home = tempDir("cfx-skills-home-");
  const projA = tempDir("cfx-skills-proj-a-");
  const projB = tempDir("cfx-skills-proj-b-");
  const outside = tempDir("cfx-skills-outside-");

  try {
    const now = new Date().toISOString();
    const idA = Number(
      db
        .prepare(
          `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
           VALUES (?, ?, 'main', 1, ?, ?)`,
        )
        .run("alpha-app", projA, now, now).lastInsertRowid,
    );
    const idB = Number(
      db
        .prepare(
          `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
           VALUES (?, ?, 'main', 1, ?, ?)`,
        )
        .run("beta-api", projB, now, now).lastInsertRowid,
    );

    const skillMd = "---\nname: interview-me\ndescription: Clarify user intent\n---\n# Interview\n";
    const globalSharedDir = join(home, ".agents", "skills", "interview-me");
    const globalClaudeDir = join(home, ".claude", "skills", "deploy-check");
    writeSkill(globalSharedDir, skillMd);
    writeSkill(
      globalClaudeDir,
      "---\nname: deploy-check\ndescription: Verify release gates\n---\n# Release\n",
    );

    // 1. Initial scan classifies by Agent x Global/Project
    const inv1 = listSkillInventory(db, { homeDir: home });
    assert.equal(inv1.skills.length, 2);
    const interview = inv1.skills.find((s) => s.skill_name === "interview-me")!;
    assert.deepEqual(interview.agents, ["shared"]);
    assert.deepEqual(interview.scopes, ["global"]);
    assert.equal(interview.deployments[0].sync_state, "canonical");

    // 2. Copy-deploy into Project A (Claude) and Project B (Codex)
    const depA = deploySkillCopy(
      db,
      {
        source_dir: globalSharedDir,
        target_agent: "claude",
        target_scope: "project",
        project_id: idA,
      },
      { homeDir: home },
    );
    assert.equal(depA.overwritten, false);
    assert.ok(existsSync(depA.target_file));

    // Duplicate deploy without overwrite must throw 409
    assert.throws(
      () =>
        deploySkillCopy(
          db,
          {
            source_dir: globalSharedDir,
            target_agent: "claude",
            target_scope: "project",
            project_id: idA,
          },
          { homeDir: home },
        ),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409,
    );

    deploySkillCopy(
      db,
      {
        source_dir: globalSharedDir,
        target_agent: "codex",
        target_scope: "project",
        project_id: idB,
      },
      { homeDir: home },
    );

    // 3. Project A edits its own independent copy -> marked `customized`, Project B remains `synced`
    const readA = readSkillContent(db, depA.target_file, { homeDir: home });
    assert.equal(readA.content, skillMd);
    writeSkillContent(db, depA.target_file, `${skillMd}\nCustom rule for alpha-app\n`, {
      homeDir: home,
    });
    assert.equal(
      readFileSync(join(globalSharedDir, "SKILL.md"), "utf8"),
      skillMd,
      "editing project copy must not mutate global source",
    );

    const inv2 = listSkillInventory(db, { homeDir: home });
    const entry2 = inv2.skills.find((s) => s.skill_name === "interview-me")!;
    assert.equal(entry2.deployments.length, 3);
    const dGlobal = entry2.deployments.find((d) => d.scope === "global")!;
    const dProjA = entry2.deployments.find((d) => d.project_id === idA)!;
    const dProjB = entry2.deployments.find((d) => d.project_id === idB)!;
    assert.equal(dGlobal.sync_state, "canonical");
    assert.equal(dProjA.sync_state, "customized");
    assert.equal(dProjB.sync_state, "synced");

    // 4. Non-destructive toggle disable & re-enable
    const disabled = toggleSkillDeployment(
      db,
      { skill_dir: dProjA.skill_dir, agent: "claude", enabled: false },
      { homeDir: home },
    );
    assert.equal(disabled.enabled, false);
    assert.ok(disabled.skill_dir.includes(".skills-disabled"));
    assert.ok(existsSync(join(disabled.skill_dir, "SKILL.md")));

    const inv3 = listSkillInventory(db, { homeDir: home });
    const entry3 = inv3.skills.find((s) => s.skill_name === "interview-me")!;
    assert.equal(entry3.disabled_count, 1);
    assert.equal(entry3.enabled_count, 2);

    const reenabled = toggleSkillDeployment(
      db,
      { skill_dir: disabled.skill_dir, agent: "claude", enabled: true },
      { homeDir: home },
    );
    assert.equal(reenabled.enabled, true);
    assert.equal(reenabled.skill_dir, dProjA.skill_dir);

    // 5. Safe delete removes only the targeted deployment
    deleteSkillDeployment(db, dProjB.skill_dir, { homeDir: home });
    assert.equal(existsSync(dProjB.skill_dir), false);
    assert.equal(existsSync(globalSharedDir), true);

    // 6. Path confinement guards reject outside-root / traversal access
    writeSkill(join(outside, "evil"), "---\nname: evil\n---\n");
    assert.throws(
      () => readSkillContent(db, join(outside, "evil", "SKILL.md"), { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403,
    );
    assert.throws(
      () => deleteSkillDeployment(db, join(home, ".agents", "skills"), { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 403,
    );
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
    rmSync(projA, { recursive: true, force: true });
    rmSync(projB, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("HTTP /skills endpoints list, read, write, deploy, toggle, and delete skills end-to-end", async () => {
  const dataDir = tempDir("cfx-skills-http-data-");
  const home = tempDir("cfx-skills-http-home-");
  const proj = tempDir("cfx-skills-http-proj-");

  writeSkill(
    join(home, ".agents", "skills", "spec-driven"),
    "---\nname: spec-driven\ndescription: Spec before code\n---\n# Spec\n",
  );

  const app = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    overrideDataDir: dataDir,
    skillsHomeDir: home,
  });

  try {
    const createProj = await app.inject({
      method: "POST",
      url: "/projects",
      payload: { name: "demo-repo", root_path: proj },
    });
    assert.equal(createProj.statusCode, 201);
    const projectId = createProj.json().project.id as number;

    const listRes = await app.inject({ method: "GET", url: "/skills" });
    assert.equal(listRes.statusCode, 200);
    const body = listRes.json();
    assert.equal(body.skills.length, 1);
    const sourceDir = body.skills[0].deployments[0].skill_dir as string;

    const deployRes = await app.inject({
      method: "POST",
      url: "/skills/deploy",
      payload: {
        source_dir: sourceDir,
        target_agent: "claude",
        target_scope: "project",
        project_id: projectId,
      },
    });
    assert.equal(deployRes.statusCode, 200);
    const targetDir = deployRes.json().target_dir as string;
    const targetFile = deployRes.json().target_file as string;

    const contentRes = await app.inject({
      method: "GET",
      url: `/skills/content?path=${encodeURIComponent(targetFile)}`,
    });
    assert.equal(contentRes.statusCode, 200);
    assert.ok(contentRes.json().content.includes("Spec before code"));

    const putRes = await app.inject({
      method: "PUT",
      url: "/skills/content",
      payload: { skill_file: targetFile, content: "---\nname: spec-driven\n---\n# Updated\n" },
    });
    assert.equal(putRes.statusCode, 200);

    const toggleRes = await app.inject({
      method: "POST",
      url: "/skills/toggle",
      payload: { skill_dir: targetDir, agent: "claude", enabled: false },
    });
    assert.equal(toggleRes.statusCode, 200);
    const disabledDir = toggleRes.json().skill_dir as string;

    const delRes = await app.inject({
      method: "DELETE",
      url: "/skills/deployment",
      payload: { skill_dir: disabledDir },
    });
    assert.equal(delRes.statusCode, 200);
    assert.equal(existsSync(disabledDir), false);
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});
