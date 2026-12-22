import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDb } from "./helpers.js";
import { listThreadSlashCommands } from "../core/slash-commands.js";
import { toggleSkillDeployment } from "../core/skills.js";
import { startHttpServer } from "../http/server.js";
import { insertThread } from "../core/threads/store.js";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeSkill(dir: string, content: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), content, "utf8");
}

test("listThreadSlashCommands merges live runtime commands, enabled scoped skills, and Conflux host commands", () => {
  const { db, cleanup } = makeDb();
  const home = tempDir("cfx-slash-home-");
  const projA = tempDir("cfx-slash-proj-a-");
  const projB = tempDir("cfx-slash-proj-b-");

  try {
    const now = new Date().toISOString();
    const idA = Number(
      db
        .prepare(
          `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
           VALUES (?, ?, 'main', 1, ?, ?)`,
        )
        .run("proj-a", projA, now, now).lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO projects (name, root_path, default_branch, is_git_repo, created_at, updated_at)
       VALUES (?, ?, 'main', 1, ?, ?)`,
    ).run("proj-b", projB, now, now);

    // Enabled global shared skill (visible to all)
    writeSkill(
      join(home, ".agents", "skills", "interview-me"),
      "---\nname: interview-me\ndescription: Clarify requirements\n---\n",
    );
    // Disabled global shared skill (must NOT appear in slash commands)
    const disabledDir = join(home, ".agents", "skills", "retired-skill");
    writeSkill(disabledDir, "---\nname: retired-skill\ndescription: Disabled\n---\n");
    toggleSkillDeployment(db, { skill_dir: disabledDir, agent: "shared", enabled: false }, { homeDir: home });

    // Project-A Claude skill (visible to Claude in projA, hidden from Codex or projB)
    writeSkill(
      join(projA, ".claude", "skills", "proj-a-audit"),
      "---\nname: proj-a-audit\ndescription: Project A audit\n---\n",
    );
    // Project-B Claude skill (hidden from projA)
    writeSkill(
      join(projB, ".claude", "skills", "proj-b-only"),
      "---\nname: proj-b-only\ndescription: Project B only\n---\n",
    );
    // Codex global skill (hidden from Claude)
    writeSkill(
      join(home, ".codex", "skills", "codex-bench"),
      "---\nname: codex-bench\ndescription: Codex bench\n---\n",
    );

    const claudeRes = listThreadSlashCommands(
      db,
      { id: "thr-claude", runtime: "claude", project_id: idA, workdir: projA },
      {
        homeDir: home,
        liveRuntimeCommands: [
          { name: "sdk-custom", description: "From Claude SDK", argumentHint: "[arg]" },
        ],
      },
    );
    const claudeNames = new Set(claudeRes.commands.map((c) => c.name));
    assert.equal(claudeNames.has("sdk-custom"), true);
    assert.equal(claudeNames.has("compact"), true);
    assert.equal(claudeNames.has("interview-me"), true);
    assert.equal(claudeNames.has("proj-a-audit"), true);
    assert.equal(claudeNames.has("export"), true);
    assert.equal(claudeNames.has("fork"), true);
    assert.equal(claudeNames.has("retired-skill"), false, "disabled skills must not surface");
    assert.equal(claudeNames.has("proj-b-only"), false, "other project skills must not leak");
    assert.equal(claudeNames.has("codex-bench"), false, "other agent skills must not leak");

    const codexRes = listThreadSlashCommands(
      db,
      { id: "thr-codex", runtime: "codex", project_id: idA, workdir: projA },
      { homeDir: home },
    );
    const codexCompact = codexRes.commands.find((c) => c.name === "compact")!;
    assert.equal(codexCompact.native_rpc, true);
    const codexBench = codexRes.commands.find((c) => c.name === "codex-bench");
    assert.ok(codexBench);
    assert.equal(codexBench.skill_path, join(home, ".codex", "skills", "codex-bench", "SKILL.md"));
    assert.equal(codexRes.commands.some((c) => c.name === "proj-a-audit"), false);

    // Live Codex runtime skills supplement disk discovery, respect runtime disabled state,
    // and attach skill_path without clobbering native RPC built-ins of the same name.
    const codexLiveRes = listThreadSlashCommands(
      db,
      { id: "thr-codex", runtime: "codex", project_id: idA, workdir: projA },
      {
        homeDir: home,
        liveRuntimeSkills: [
          {
            name: "codex-bench",
            description: "Disabled in live Codex config",
            path: join(home, ".codex", "skills", "codex-bench", "SKILL.md"),
            scope: "user",
            enabled: false,
          },
          {
            name: "system-debug",
            description: "Codex system skill",
            path: join(home, ".codex", "skills", ".system", "system-debug", "SKILL.md"),
            scope: "system",
            enabled: true,
          },
          {
            name: "review",
            description: "Custom review skill",
            path: join(projA, ".codex", "skills", "review", "SKILL.md"),
            scope: "repo",
            enabled: true,
          },
        ],
      },
    );
    assert.equal(
      codexLiveRes.commands.some((c) => c.name === "codex-bench"),
      false,
      "live-disabled Codex skills must be hidden",
    );
    const sysSkill = codexLiveRes.commands.find((c) => c.name === "system-debug");
    assert.ok(sysSkill);
    assert.equal(sysSkill.source, "skill");
    assert.equal(sysSkill.scope, "global");
    assert.equal(
      sysSkill.skill_path,
      join(home, ".codex", "skills", ".system", "system-debug", "SKILL.md"),
    );
    const reviewCmd = codexLiveRes.commands.find((c) => c.name === "review");
    assert.ok(reviewCmd);
    assert.equal(reviewCmd.native_rpc, true, "native /review RPC must be preserved");
    assert.equal(
      reviewCmd.skill_path,
      join(projA, ".codex", "skills", "review", "SKILL.md"),
      "colliding $review skill_path must still be attached",
    );

    // Antigravity / generic ACP runtimes have no native compaction RPC:
    // autocomplete must not advertise /compact there.
    for (const runtime of ["antigravity", "acp"] as const) {
      const res = listThreadSlashCommands(db, {
        id: `thr-${runtime}`,
        runtime,
        project_id: idA,
        workdir: projA,
      }, { homeDir: home });
      assert.equal(
        res.commands.some((c) => c.name === "compact"),
        false,
        `${runtime} must not advertise /compact`,
      );
      assert.equal(res.commands.some((c) => c.name === "plan"), true);
    }
  } finally {
    cleanup();
    rmSync(home, { recursive: true, force: true });
    rmSync(projA, { recursive: true, force: true });
    rmSync(projB, { recursive: true, force: true });
  }
});

test("HTTP GET /threads/:id/commands and POST /threads/:id/commands/execute work end-to-end", async () => {
  const dataDir = tempDir("cfx-slash-http-data-");
  const home = tempDir("cfx-slash-http-home-");
  const proj = tempDir("cfx-slash-http-proj-");

  writeSkill(
    join(home, ".agents", "skills", "spec-driven"),
    "---\nname: spec-driven\ndescription: Write spec before code\n---\n",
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
      payload: { name: "slash-repo", root_path: proj },
    });
    assert.equal(createProj.statusCode, 201);
    const projectId = createProj.json().project.id as number;

    const db = (app as unknown as { confluxDiscovery?: { db: Parameters<typeof insertThread>[0] } })
      .confluxDiscovery!.db;
    const inserted = insertThread(db, {
      project_id: projectId,
      name: "Codex External",
      kind: "external",
      origin: "observed",
      runtime: "codex",
      workdir: proj,
    });
    const threadId = inserted.id;

    const listRes = await app.inject({
      method: "GET",
      url: `/threads/${threadId}/commands`,
    });
    assert.equal(listRes.statusCode, 200);
    const listBody = listRes.json();
    assert.ok(listBody.commands.some((c: { name: string }) => c.name === "spec-driven"));
    assert.ok(listBody.commands.some((c: { name: string }) => c.name === "export"));

    // Non-live external thread returns handled=false, mode="prompt" so UI falls back cleanly
    const execRes = await app.inject({
      method: "POST",
      url: `/threads/${threadId}/commands/execute`,
      payload: { command: "compact", args: "" },
    });
    assert.equal(execRes.statusCode, 200);
    assert.deepEqual(execRes.json(), { handled: false, mode: "prompt" });
  } finally {
    await app.close();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(proj, { recursive: true, force: true });
  }
});
