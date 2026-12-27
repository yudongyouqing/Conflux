import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProject, discoverProjectCandidates, isNoiseProjectDir } from "../core/projects.js";
import { startHttpServer } from "../http/server.js";
import { initGitDir, makeDb } from "./helpers.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("Project directory discovery & enhanced session archive import", () => {
  it("discoverProjectCandidates aggregates sessions, strips worktrees, filters noise, and counts recent 7d", async () => {
    const root = makeTempDir("cfx-proj-disc-");
    const repoA = join(root, "repo-alpha");
    const repoB = join(root, "repo-beta");
    const noiseDot = join(root, ".codex");
    initGitDir(repoA);
    initGitDir(repoB);
    mkdirSync(noiseDot, { recursive: true });

    const { db, cleanup } = makeDb();
    try {
      const projA = await createProject(db, { root_path: repoA, name: "repo-alpha" });
      const now = Date.now();
      const twoDaysAgo = new Date(now - 2 * 24 * 3600 * 1000).toISOString();
      const tenDaysAgo = new Date(now - 10 * 24 * 3600 * 1000).toISOString();

      const candidates = await discoverProjectCandidates(db, [
        { runtime: "claude", cwd: join(repoA, ".conflux-worktrees", "feat-x"), last_activity_at: twoDaysAgo },
        { runtime: "codex", cwd: repoA, last_activity_at: tenDaysAgo },
        { runtime: "antigravity", cwd: repoB, last_activity_at: twoDaysAgo },
        { runtime: "codex", cwd: noiseDot, last_activity_at: twoDaysAgo },
        { runtime: "claude", cwd: join(root, "nonexistent-dir"), last_activity_at: twoDaysAgo },
      ]);

      assert.equal(candidates.length, 2, "noise dot dir and missing dir must be excluded");
      assert.equal(candidates[0].name, "repo-alpha", "registered project pins ahead of unregistered");
      assert.equal(candidates[0].project_id, projA.id);
      assert.equal(candidates[0].session_count, 2);
      assert.equal(candidates[0].recent_session_count, 1);
      assert.deepEqual(new Set(candidates[0].runtimes), new Set(["claude", "codex"]));

      assert.equal(candidates[1].name, "repo-beta");
      assert.equal(candidates[1].project_id, null);
      assert.equal(candidates[1].session_count, 1);
      assert.equal(candidates[1].recent_session_count, 1);
      assert.equal(isNoiseProjectDir("/tmp", false), true);
    } finally {
      cleanup();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("exposes GET /projects/discovered and directory-scoped archive search + ensure_project import", async () => {
    const root = makeTempDir("cfx-proj-http-");
    const dbDir = join(root, "data");
    const claudeHome = join(root, ".claude-fixture");
    const repoA = join(root, "alpha-repo");
    const repoB = join(root, "beta-repo");
    mkdirSync(dbDir, { recursive: true });
    initGitDir(repoA);
    initGitDir(repoB);

    // Seed two Claude JSONL transcripts: one recent (1h ago) in repoA, one old (5d ago) in repoB
    const claudeProjDir = join(claudeHome, "projects", "fixture-proj");
    mkdirSync(claudeProjDir, { recursive: true });
    const recentIso = new Date(Date.now() - 3600 * 1000).toISOString();
    const oldIso = new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString();

    writeFileSync(
      join(claudeProjDir, "sess-recent-a.jsonl"),
      `${JSON.stringify({ type: "user", cwd: repoA, sessionId: "sess-recent-a", timestamp: recentIso, message: { role: "user", content: "修复 alpha 登录" } })}\n`,
    );
    writeFileSync(
      join(claudeProjDir, "sess-old-b.jsonl"),
      `${JSON.stringify({ type: "user", cwd: repoB, sessionId: "sess-old-b", timestamp: oldIso, message: { role: "user", content: "重构 beta 账本" } })}\n`,
    );

    const server = await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      overrideDataDir: dbDir,
      discoveryOptions: {
        enabled: true,
        claudeHome,
        codexHome: join(root, ".codex-empty"),
        agyHomes: [],
        pollIntervalMs: 60_000,
      },
    });
    try {
      const discRes = await server.inject({ method: "GET", url: "/projects/discovered" });
      assert.equal(discRes.statusCode, 200);
      const discBody = discRes.json() as { projects: Array<{ root_path: string; name: string }> };
      const names = discBody.projects.map((p) => p.name);
      assert.ok(names.includes("alpha-repo"), "discovers alpha-repo from Claude sessions");
      assert.ok(names.includes("beta-repo"), "discovers beta-repo from Claude sessions");

      // Scoped archive search with include_recent=1 finds repoA's recent session
      const archRes = await server.inject({
        method: "GET",
        url: `/threads/archive?include_recent=1&dir=${encodeURIComponent(repoA)}`,
      });
      assert.equal(archRes.statusCode, 200);
      const archBody = archRes.json() as {
        sessions: Array<{ external_session_id: string; cwd: string }>;
        has_more: boolean;
      };
      assert.equal(archBody.sessions.length, 1);
      assert.equal(archBody.sessions[0].external_session_id, "sess-recent-a");
      assert.equal(archBody.has_more, false, "complete small archive must not claim truncation");

      // Importing with ensure_project=true registers beta-repo in projects table automatically
      const impRes = await server.inject({
        method: "POST",
        url: "/threads/archive/import",
        payload: {
          runtime: "claude",
          external_session_id: "sess-old-b",
          ensure_project: true,
        },
      });
      assert.equal(impRes.statusCode, 201);
      const projRes = await server.inject({ method: "GET", url: "/projects" });
      const projBody = projRes.json() as { projects: Array<{ name: string }> };
      assert.ok(projBody.projects.some((p) => p.name === "beta-repo"));
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it("bounds the archive catalog at 500 with has_more while by-ID imports and candidate walks reach older sessions", async () => {
    const root = makeTempDir("cfx-proj-bigcat-");
    const dbDir = join(root, "data");
    const claudeHome = join(root, ".claude-fixture");
    const repo = join(root, "big-repo");
    mkdirSync(dbDir, { recursive: true });
    initGitDir(repo);
    const claudeProjDir = join(claudeHome, "projects", "fixture-proj");
    mkdirSync(claudeProjDir, { recursive: true });

    // 505 sessions: index 0 is 2 days old (outside the 24h scan window and
    // below the 500-file probe order), the rest are staggered minutes apart.
    const total = 505;
    const oldestId = "sess-big-0000";
    for (let i = 0; i < total; i++) {
      const at = i === 0 ? Date.now() - 2 * 24 * 3600 * 1000 : Date.now() - i * 60_000;
      const p = join(claudeProjDir, `sess-big-${String(i).padStart(4, "0")}.jsonl`);
      writeFileSync(
        p,
        `${JSON.stringify({
          type: "user",
          cwd: repo,
          message: { role: "user", content: `bulk session ${i}` },
          timestamp: new Date(at).toISOString(),
        })}\n`,
      );
      const t = new Date(at);
      utimesSync(p, t, t);
    }

    const server = await startHttpServer({
      host: "127.0.0.1",
      port: 0,
      overrideDataDir: dbDir,
      discoveryOptions: {
        enabled: true,
        claudeHome,
        codexHome: join(root, ".codex-empty"),
        agyHomes: [],
        pollIntervalMs: 60_000,
      },
    });
    try {
      // Catalog browsing is bounded: exactly the hard cap, with an honest
      // has_more flag on the HTTP response.
      const catRes = await server.inject({
        method: "GET",
        url: "/threads/archive?catalog=1&include_recent=1",
      });
      assert.equal(catRes.statusCode, 200);
      const catBody = catRes.json() as {
        sessions: Array<{ external_session_id: string }>;
        has_more: boolean;
      };
      assert.equal(catBody.sessions.length, 500, "catalog result cap holds at the hard bound");
      assert.equal(catBody.has_more, true, "a truncated catalog must flag has_more through the route");
      assert.ok(
        !catBody.sessions.some((s) => s.external_session_id === oldestId),
        "the oldest session falls outside the capped page",
      );

      // By-ID import walks the FULL archive: the 505th-newest session stays
      // importable instead of 404ing behind the probe window.
      const impRes = await server.inject({
        method: "POST",
        url: "/threads/archive/import",
        payload: { runtime: "claude", external_session_id: oldestId },
      });
      assert.equal(impRes.statusCode, 201, "targeted import must reach beyond the probe window");

      // Candidate aggregation keeps its full-archive walk too.
      const discovery = (
        server as unknown as {
          confluxDiscovery?: {
            listKnownLocalSessions(limit: number): Promise<Array<{ external_session_id: string }>>;
          };
        }
      ).confluxDiscovery;
      assert.ok(discovery, "server exposes its discovery coordinator");
      const known = await discovery.listKnownLocalSessions(600);
      assert.ok(
        known.some((s) => s.external_session_id === oldestId),
        "listKnownLocalSessions reaches sessions beyond the newest 500",
      );
    } finally {
      await server.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
});
