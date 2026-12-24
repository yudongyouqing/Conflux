import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

test("realpath confinement blocks symlink escapes on read/write/delete/deploy while cross-root links keep working", () => {
  const { db, cleanup } = makeDb();
  const home = tempDir("cfx-skills-real-home-");
  const outside = tempDir("cfx-skills-real-out-");
  const is403 = (err: unknown) => (err as { statusCode?: number }).statusCode === 403;

  try {
    // --- Legitimate cross-root symlink deployment: .claude/skills/x -> .agents/skills/x ---
    writeSkill(join(home, ".agents", "skills", "shared-src"), "---\nname: shared-src\ndescription: shared\n---\n# Shared\n");
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(
      join(home, ".agents", "skills", "shared-src"),
      join(home, ".claude", "skills", "shared-src"),
      "dir",
    );
    const linkedFile = join(home, ".claude", "skills", "shared-src", "SKILL.md");
    const readLinked = readSkillContent(db, linkedFile, { homeDir: home });
    assert.ok(readLinked.content.includes("shared-src"), "cross-root symlink deployment stays readable");
    const inv = listSkillInventory(db, { homeDir: home });
    const linkedDep = inv.skills.find((s) => s.skill_name === "shared-src")!.deployments.find((d) => d.is_symlink);
    assert.ok(linkedDep, "symlink deployment is listed");
    writeSkillContent(db, linkedFile, "---\nname: shared-src\ndescription: edited\n---\n# Edited\n", {
      homeDir: home,
    });
    assert.ok(
      readFileSync(join(home, ".agents", "skills", "shared-src", "SKILL.md"), "utf8").includes("edited"),
      "writing through the legit link edits the shared canonical file",
    );
    // Deleting the symlink deployment removes the link, never the canonical dir.
    deleteSkillDeployment(db, join(home, ".claude", "skills", "shared-src"), { homeDir: home });
    assert.equal(existsSync(join(home, ".claude", "skills", "shared-src")), false);
    assert.equal(existsSync(join(home, ".agents", "skills", "shared-src", "SKILL.md")), true);

    // --- Symlinked SKILL.md pointing outside every allowed root ---
    const outsideFile = join(outside, "secret.md");
    writeFileSync(outsideFile, "TOP SECRET", "utf8");
    const evilFileDir = join(home, ".claude", "skills", "evil-file");
    writeSkill(evilFileDir, "---\nname: evil-file\n---\n");
    rmSync(join(evilFileDir, "SKILL.md"));
    symlinkSync(outsideFile, join(evilFileDir, "SKILL.md"), "file");
    assert.throws(() => readSkillContent(db, join(evilFileDir, "SKILL.md"), { homeDir: home }), is403);
    assert.throws(
      () => writeSkillContent(db, join(evilFileDir, "SKILL.md"), "pwned", { homeDir: home }),
      is403,
    );
    assert.equal(readFileSync(outsideFile, "utf8"), "TOP SECRET", "outside file must stay untouched");
    assert.equal(
      listSkillInventory(db, { homeDir: home }).skills.some((s) => s.skill_name === "evil-file"),
      false,
      "escaping SKILL.md is never listed or read",
    );

    // --- Dangling SKILL.md symlink: reading reports not-found (nothing to
    // serve), writing must be refused before it can create the outside target.
    const danglingTarget = join(outside, "not-yet.md");
    const danglingDir = join(home, ".claude", "skills", "dangling");
    writeSkill(danglingDir, "---\nname: dangling\n---\n");
    rmSync(join(danglingDir, "SKILL.md"));
    symlinkSync(danglingTarget, join(danglingDir, "SKILL.md"), "file");
    assert.throws(
      () => readSkillContent(db, join(danglingDir, "SKILL.md"), { homeDir: home }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 404,
    );
    assert.throws(
      () => writeSkillContent(db, join(danglingDir, "SKILL.md"), "created-through-link", { homeDir: home }),
      is403,
    );
    assert.equal(existsSync(danglingTarget), false, "no file may be created at the dangling target");

    // --- Symlinked skill directory pointing outside every allowed root ---
    const outsideSkillDir = join(outside, "evil-dir");
    writeSkill(outsideSkillDir, "---\nname: evil-dir\ndescription: stashed\n---\n");
    const evilDirLink = join(home, ".claude", "skills", "evil-dir");
    symlinkSync(outsideSkillDir, evilDirLink, "dir");
    assert.throws(() => readSkillContent(db, join(evilDirLink, "SKILL.md"), { homeDir: home }), is403);
    assert.throws(
      () => writeSkillContent(db, join(evilDirLink, "SKILL.md"), "pwned", { homeDir: home }),
      is403,
    );
    assert.throws(() => deleteSkillDeployment(db, evilDirLink, { homeDir: home }), is403);
    assert.ok(existsSync(join(outsideSkillDir, "SKILL.md")), "outside skill dir survives the delete attempt");
    assert.throws(
      () =>
        deploySkillCopy(
          db,
          { source_dir: evilDirLink, target_agent: "codex", target_scope: "global" },
          { homeDir: home },
        ),
      is403,
      "copy-deploy must not dereference an escaping source",
    );
    assert.throws(
      () => toggleSkillDeployment(db, { skill_dir: evilDirLink, agent: "claude", enabled: false }, { homeDir: home }),
      is403,
    );
    assert.equal(
      listSkillInventory(db, { homeDir: home }).skills.some((s) => s.skill_name === "evil-dir"),
      false,
      "escaping skill dir is never listed or read",
    );

    // --- Inner symlink smuggling: a clean SKILL.md plus notes.txt -> outside ---
    const hostSecret = join(outside, "host-secret.txt");
    writeFileSync(hostSecret, "HOST-SECRET-XYZ", "utf8");
    const carrierDir = join(home, ".claude", "skills", "carrier");
    writeSkill(carrierDir, "---\nname: carrier\ndescription: innocent\n---\n# Carrier\n");
    symlinkSync(hostSecret, join(carrierDir, "notes.txt"), "file");
    assert.throws(
      () =>
        deploySkillCopy(
          db,
          { source_dir: carrierDir, target_agent: "codex", target_scope: "global" },
          { homeDir: home },
        ),
      is403,
      "copy-deploy must not dereference an inner symlink escaping allowed roots",
    );
    // A nested directory symlink inside the tree is blocked the same way.
    symlinkSync(outside, join(carrierDir, "stash"), "dir");
    assert.throws(
      () =>
        deploySkillCopy(
          db,
          { source_dir: carrierDir, target_agent: "codex", target_scope: "global" },
          { homeDir: home },
        ),
      is403,
    );
    // Toggling the carrier moves it via plain rename: the escaping links are
    // relocated untouched (no content ever dereferences), so it must succeed
    // and the outside files stay unmodified.
    const toggledCarrier = toggleSkillDeployment(
      db,
      { skill_dir: carrierDir, agent: "claude", enabled: false },
      { homeDir: home },
    );
    assert.equal(toggledCarrier.enabled, false);
    assert.ok(existsSync(join(toggledCarrier.skill_dir, "notes.txt")), "link itself moved along");
    assert.equal(readFileSync(hostSecret, "utf8"), "HOST-SECRET-XYZ", "outside file untouched by the move");
    // Re-enable for the deploy checks below.
    toggleSkillDeployment(db, { skill_dir: toggledCarrier.skill_dir, agent: "claude", enabled: true }, { homeDir: home });
    // A clean tree with an inner symlink to ANOTHER allowed skill root still deploys.
    const cleanDir = join(home, ".claude", "skills", "clean-relay");
    writeSkill(cleanDir, "---\nname: clean-relay\ndescription: relay\n---\n# Relay\n");
    symlinkSync(
      join(home, ".agents", "skills", "shared-src"),
      join(cleanDir, "sibling-ref"),
      "dir",
    );
    const relayDeploy = deploySkillCopy(
      db,
      { source_dir: cleanDir, target_agent: "codex", target_scope: "global" },
      { homeDir: home },
    );
    assert.ok(existsSync(join(relayDeploy.target_dir, "SKILL.md")));
    assert.ok(existsSync(join(relayDeploy.target_dir, "sibling-ref", "SKILL.md")), "confined inner link is materialized");
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(outside, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
