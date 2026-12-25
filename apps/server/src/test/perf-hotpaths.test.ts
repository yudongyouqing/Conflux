import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import type { DB } from "../core/db.js";
import { discoverProjectCandidates, inspectGitRepoFast } from "../core/projects.js";
import { resolveGitBinary } from "../core/git-worktree.js";
import { insertThread } from "../core/threads/store.js";
import { createServerContext } from "../http/context.js";
import { registerProjectRoutes } from "../http/routes/projects.js";
import { registerThreadRoutes } from "../http/routes/threads.js";
import { makeDb } from "./helpers.js";

/**
 * Hot-path regressions: settings/project discovery scanning, git status
 * polling, and transcript reads must answer from memory or a plain file read
 * instead of blocking on subprocesses or SQLite indexing.
 */

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function runGit(dir: string, args: string[]): void {
  execFileSync(resolveGitBinary(), args, {
    cwd: dir,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function initGitRepo(dir: string, branch: string): void {
  mkdirSync(dir, { recursive: true });
  runGit(dir, ["init", "-b", branch]);
}

function buildRouteApp(db: DB, dataDir: string): FastifyInstance {
  const app = Fastify({ logger: false });
  const ctx = createServerContext(db, { dataDir, port: 0 });
  registerProjectRoutes(app, ctx);
  registerThreadRoutes(app, ctx);
  return app;
}

interface DiscoveredBody {
  projects: Array<{ name: string; project_id: number | null }>;
}

test("inspectGitRepoFast answers from the filesystem: real repos, nested dirs, non-repos", async () => {
  const root = makeTempDir("cfx-perf-git-");
  const repo = join(root, "fast-repo");
  const plain = join(root, "plain-dir");
  initGitRepo(repo, "trunk");
  mkdirSync(join(repo, "nested", "deep"), { recursive: true });
  mkdirSync(plain, { recursive: true });
  const { db, cleanup } = makeDb();
  try {
    assert.deepEqual(await inspectGitRepoFast(repo), { isGit: true, defaultBranch: "trunk" });
    assert.deepEqual(
      await inspectGitRepoFast(join(repo, "nested", "deep")),
      { isGit: true, defaultBranch: "trunk" },
      "subdirectories resolve the ancestor repository",
    );
    assert.deepEqual(await inspectGitRepoFast(plain), { isGit: false, defaultBranch: null });
    assert.deepEqual(await inspectGitRepoFast(join(root, "missing-dir")), {
      isGit: false,
      defaultBranch: null,
    });

    const candidates = await discoverProjectCandidates(db, [
      { runtime: "claude", cwd: repo, last_activity_at: new Date().toISOString() },
    ]);
    const found = candidates.find((c) => c.name === "fast-repo");
    assert.ok(found, "git repo candidate survives discovery");
    assert.equal(found.is_git_repo, true);
    assert.equal(found.default_branch, "trunk", "branch comes from .git/HEAD parsing");
  } finally {
    cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GET /projects/discovered serves a TTL snapshot and invalidates on refresh and mutations", async () => {
  const root = makeTempDir("cfx-perf-disc-");
  const repoA = join(root, "alpha-repo");
  const repoB = join(root, "beta-repo");
  initGitRepo(repoA, "main");
  const { db, dataDir, cleanup } = makeDb();
  const app = buildRouteApp(db, dataDir);
  try {
    insertThread(db, {
      project_id: null,
      name: "alpha session",
      kind: "external",
      runtime: "claude",
      workdir: repoA,
    });
    const first = await app.inject({ method: "GET", url: "/projects/discovered" });
    assert.equal(first.statusCode, 200);
    assert.ok(
      (first.json() as DiscoveredBody).projects.some((p) => p.name === "alpha-repo"),
    );

    // Discovery inputs changed behind the route's back: within the TTL window
    // the previous snapshot must keep being served...
    initGitRepo(repoB, "dev");
    insertThread(db, {
      project_id: null,
      name: "beta session",
      kind: "external",
      runtime: "codex",
      workdir: repoB,
    });
    const cached = await app.inject({ method: "GET", url: "/projects/discovered" });
    assert.equal(
      (cached.json() as DiscoveredBody).projects.some((p) => p.name === "beta-repo"),
      false,
      "cached snapshot must not observe brand-new inputs inside the TTL",
    );

    // ...while ?refresh=1 bypasses the cache and replaces it.
    const refreshed = await app.inject({ method: "GET", url: "/projects/discovered?refresh=1" });
    assert.ok(
      (refreshed.json() as DiscoveredBody).projects.some((p) => p.name === "beta-repo"),
      "?refresh=1 forces a rescan",
    );

    // POST /projects registers beta-repo and invalidates the snapshot.
    const created = await app.inject({
      method: "POST",
      url: "/projects",
      payload: { root_path: repoB },
    });
    assert.equal(created.statusCode, 201);
    const projectId = (created.json() as { project: { id: number } }).project.id;
    const afterCreate = await app.inject({ method: "GET", url: "/projects/discovered" });
    const betaCreated = (afterCreate.json() as DiscoveredBody).projects.find(
      (p) => p.name === "beta-repo",
    );
    assert.ok(betaCreated);
    assert.equal(betaCreated.project_id, projectId, "POST invalidates so registration is visible");

    // DELETE /projects/:id invalidates again: beta-repo falls back to unregistered.
    const deleted = await app.inject({ method: "DELETE", url: `/projects/${projectId}` });
    assert.equal(deleted.statusCode, 200);
    const afterDelete = await app.inject({ method: "GET", url: "/projects/discovered" });
    const betaDeleted = (afterDelete.json() as DiscoveredBody).projects.find(
      (p) => p.name === "beta-repo",
    );
    assert.ok(betaDeleted);
    assert.equal(betaDeleted.project_id, null, "DELETE invalidates so unregistration is visible");
  } finally {
    await app.close();
    cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GET /threads/:id/git/status caches within its TTL and invalidates on refresh or mutation", async () => {
  const root = makeTempDir("cfx-perf-gitstatus-");
  const repo = join(root, "status-repo");
  initGitRepo(repo, "main");
  runGit(repo, ["config", "user.email", "perf@test.local"]);
  runGit(repo, ["config", "user.name", "perf"]);
  writeFileSync(join(repo, "seed.txt"), "seed\n", "utf8");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-m", "seed"]);

  const { db, dataDir, cleanup } = makeDb();
  const app = buildRouteApp(db, dataDir);
  try {
    const thread = insertThread(db, {
      id: "perf-git-status-thread",
      project_id: null,
      name: "status thread",
      kind: "managed",
      runtime: "claude",
      workdir: repo,
      base_branch: "main",
    });
    const statusUrl = `/threads/${thread.id}/git/status`;

    const clean = await app.inject({ method: "GET", url: statusUrl });
    assert.equal(clean.statusCode, 200);
    assert.equal((clean.json() as { files: unknown[] }).files.length, 0);

    // A workdir change made outside the API stays invisible inside the TTL...
    writeFileSync(join(repo, "hot-new-file.txt"), "dirty\n", "utf8");
    const cached = await app.inject({ method: "GET", url: statusUrl });
    assert.equal(
      (cached.json() as { files: unknown[] }).files.length,
      0,
      "TTL window serves the cached snapshot",
    );

    // ...but ?refresh=1 bypasses it.
    const refreshed = await app.inject({ method: "GET", url: `${statusUrl}?refresh=1` });
    assert.ok(
      (refreshed.json() as { files: Array<{ path: string }> }).files.some(
        (f) => f.path === "hot-new-file.txt",
      ),
      "?refresh=1 reflects the real workdir",
    );

    // Staging through the API must invalidate immediately.
    const staged = await app.inject({
      method: "POST",
      url: `/threads/${thread.id}/git/stage`,
      payload: { paths: ["hot-new-file.txt"], staged: true },
    });
    assert.equal(staged.statusCode, 200);
    const afterStage = await app.inject({ method: "GET", url: statusUrl });
    const stagedFile = (afterStage.json() as { files: Array<{ path: string; staged: boolean }> }).files.find(
      (f) => f.path === "hot-new-file.txt",
    );
    assert.ok(stagedFile, "mutation invalidates the cache");
    assert.equal(stagedFile.staged, true);
  } finally {
    await app.close();
    cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GET /threads/:id/transcript responds while the FTS index sync lands in the background", async () => {
  const root = makeTempDir("cfx-perf-transcript-");
  const workdir = join(root, "proj");
  mkdirSync(workdir, { recursive: true });
  const transcriptPath = join(root, "sess-perf.jsonl");
  writeFileSync(
    transcriptPath,
    `${JSON.stringify({
      type: "user",
      message: { role: "user", content: "PERF_HOTPATH_TOKEN_42" },
      timestamp: new Date().toISOString(),
    })}\n`,
    "utf8",
  );
  const { db, dataDir, cleanup } = makeDb();
  const app = buildRouteApp(db, dataDir);
  try {
    const thread = insertThread(db, {
      id: "perf-transcript-thread",
      project_id: null,
      name: "transcript thread",
      kind: "external",
      runtime: "claude",
      workdir,
      transcript_path: transcriptPath,
      external_session_id: "sess-perf",
    });

    const res = await app.inject({ method: "GET", url: `/threads/${thread.id}/transcript` });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { available: boolean; items: Array<{ text: string }> };
    assert.equal(body.available, true);
    assert.ok(body.items.some((it) => it.text.includes("PERF_HOTPATH_TOKEN_42")));

    // The deferred sync (setImmediate, deduplicated per thread) must populate
    // the FTS backing table shortly afterwards — without any search call
    // forcing it.
    const deadline = Date.now() + 2_000;
    let indexed = 0;
    while (Date.now() < deadline) {
      indexed = (
        db
          .prepare(`SELECT COUNT(*) AS n FROM transcript_entries WHERE thread_id = ?`)
          .get(thread.id) as { n: number }
      ).n;
      if (indexed > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.ok(indexed > 0, "background transcript index sync populates transcript_entries");
  } finally {
    await app.close();
    cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GET /threads/:id/git/status keeps its full TTL even when git status computation exceeds the TTL", async () => {
  const root = makeTempDir("cfx-perf-gitstatus-slow-");
  const repo = join(root, "status-repo");
  initGitRepo(repo, "main");
  runGit(repo, ["config", "user.email", "perf@test.local"]);
  runGit(repo, ["config", "user.name", "perf"]);
  writeFileSync(join(repo, "seed.txt"), "seed\n", "utf8");
  runGit(repo, ["add", "."]);
  runGit(repo, ["commit", "-m", "seed"]);

  const { db, dataDir, cleanup } = makeDb();
  const app = buildRouteApp(db, dataDir);
  const realNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  let armedJumpMs = 0;
  let pendingJumpMs = 0;

  app.addHook("preHandler", async () => {
    if (armedJumpMs > 0) {
      pendingJumpMs = armedJumpMs;
      armedJumpMs = 0;
    }
  });

  Date.now = () => {
    const current = fakeNow;
    if (pendingJumpMs > 0) {
      fakeNow += pendingJumpMs;
      pendingJumpMs = 0;
    }
    return current;
  };

  try {
    const thread = insertThread(db, {
      id: "perf-git-status-slow-thread",
      project_id: null,
      name: "slow status thread",
      kind: "managed",
      runtime: "claude",
      workdir: repo,
      base_branch: "main",
    });
    const statusUrl = `/threads/${thread.id}/git/status`;

    // Simulate getGitStatus() taking 4s (> 3s TTL) during the cache fill.
    armedJumpMs = 4_000;
    const first = await app.inject({ method: "GET", url: statusUrl });
    assert.equal(first.statusCode, 200);
    assert.equal((first.json() as { files: unknown[] }).files.length, 0);

    // Immediately after the slow fill finishes, the cache must still be warm
    // for its full TTL window instead of expiring upon insertion.
    writeFileSync(join(repo, "after-slow-fill.txt"), "dirty\n", "utf8");
    const cached = await app.inject({ method: "GET", url: statusUrl });
    assert.equal(
      (cached.json() as { files: unknown[] }).files.length,
      0,
      "slow git status fill must record its post-compute timestamp so the cache stays warm",
    );

    // Once the TTL actually elapses after completion, the new file appears.
    fakeNow += 3_001;
    const expired = await app.inject({ method: "GET", url: statusUrl });
    assert.ok(
      (expired.json() as { files: Array<{ path: string }> }).files.some(
        (f) => f.path === "after-slow-fill.txt",
      ),
      "cache expires once the full TTL elapses after computation finished",
    );
  } finally {
    Date.now = realNow;
    await app.close();
    cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("GET /projects/discovered keeps its full TTL even when project discovery exceeds the TTL", async () => {
  const root = makeTempDir("cfx-perf-disc-slow-");
  const repoA = join(root, "slow-alpha");
  const repoB = join(root, "slow-beta");
  initGitRepo(repoA, "main");
  const { db, dataDir, cleanup } = makeDb();
  const app = buildRouteApp(db, dataDir);
  const realNow = Date.now;
  let fakeNow = 1_700_000_100_000;
  let armedJumpMs = 0;
  let pendingJumpMs = 0;

  app.addHook("preHandler", async () => {
    if (armedJumpMs > 0) {
      pendingJumpMs = armedJumpMs;
      armedJumpMs = 0;
    }
  });

  Date.now = () => {
    const current = fakeNow;
    if (pendingJumpMs > 0) {
      fakeNow += pendingJumpMs;
      pendingJumpMs = 0;
    }
    return current;
  };

  try {
    insertThread(db, {
      project_id: null,
      name: "slow alpha session",
      kind: "external",
      runtime: "claude",
      workdir: repoA,
    });

    // Simulate discoverProjectCandidates() taking 25s (> 20s TTL).
    armedJumpMs = 25_000;
    const first = await app.inject({ method: "GET", url: "/projects/discovered" });
    assert.equal(first.statusCode, 200);
    assert.ok((first.json() as DiscoveredBody).projects.some((p) => p.name === "slow-alpha"));

    initGitRepo(repoB, "dev");
    insertThread(db, {
      project_id: null,
      name: "slow beta session",
      kind: "external",
      runtime: "codex",
      workdir: repoB,
    });

    const cached = await app.inject({ method: "GET", url: "/projects/discovered" });
    assert.equal(
      (cached.json() as DiscoveredBody).projects.some((p) => p.name === "slow-beta"),
      false,
      "slow discovery fill must record its post-compute timestamp so the cache stays warm",
    );

    fakeNow += 20_001;
    const expired = await app.inject({ method: "GET", url: "/projects/discovered" });
    assert.ok(
      (expired.json() as DiscoveredBody).projects.some((p) => p.name === "slow-beta"),
      "cache expires once the full TTL elapses after discovery finished",
    );
  } finally {
    Date.now = realNow;
    await app.close();
    cleanup();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
