import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  WEB_CONSOLE_ID,
  type AgentThread,
  type RemoteNodeWorkspaceResponse,
} from "@conflux/shared";
import { startHttpServer } from "../http/server.js";
import { resolveGitBinary } from "../core/git-worktree.js";
import {
  isAllowedRemoteThreadSubpath,
  rewriteRemoteThreadPayload,
} from "../core/federation/proxy-policy.js";

const CLAUDE_SHIM = fileURLToPath(new URL("./managed-claude-shim.cjs", import.meta.url));
const ACP_SHIM = fileURLToPath(new URL("./managed-acp-shim.cjs", import.meta.url));

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on("error", reject);
  });
}

async function until<T>(fn: () => Promise<T | null | undefined | false>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw lastErr ?? new Error(`condition not met within ${timeoutMs}ms`);
}

test("proxy-policy allowlists workspace/FS/Git/thread routes, blocks open-system & traversal, and rewrites IDs", () => {
  assert.equal(isAllowedRemoteThreadSubpath("GET", "").allowed, true);
  assert.equal(isAllowedRemoteThreadSubpath("GET", "/fs/tree").allowed, true);
  assert.equal(isAllowedRemoteThreadSubpath("GET", "/fs/read").allowed, true);
  assert.equal(isAllowedRemoteThreadSubpath("GET", "/git/status").allowed, true);
  assert.equal(isAllowedRemoteThreadSubpath("GET", "/git/diff").allowed, true);
  assert.equal(isAllowedRemoteThreadSubpath("POST", "/git/stage").allowed, true);
  assert.equal(isAllowedRemoteThreadSubpath("POST", "/prompt").allowed, true);
  assert.equal(isAllowedRemoteThreadSubpath("POST", "/approvals/42").allowed, true);
  assert.equal(isAllowedRemoteThreadSubpath("POST", "/terminal/exec").allowed, true);
  assert.equal(isAllowedRemoteThreadSubpath("DELETE", "").allowed, true);

  const blockedSysTerm = isAllowedRemoteThreadSubpath("POST", "/terminal/open-system");
  assert.equal(blockedSysTerm.allowed, false);
  assert.match(blockedSysTerm.reason ?? "", /系统终端/);

  assert.equal(isAllowedRemoteThreadSubpath("GET", "/../settings").allowed, false);
  assert.equal(isAllowedRemoteThreadSubpath("GET", "/%2e%2e/settings").allowed, false);
  assert.equal(isAllowedRemoteThreadSubpath("POST", "/approvals/not-a-number").allowed, false);

  const rewritten = rewriteRemoteThreadPayload(
    {
      thread: { id: "thr-1", runtime: "claude", state: "idle", workdir: "/repo", host: "" },
      thread_id: "thr-1",
      attachment: { url: "/threads/thr-1/attachments/img.png" },
    },
    "node-b",
    "thr-1",
    "mac-studio",
  ) as {
    thread: { id: string; remote_node_id: string; remote_thread_id: string; host: string };
    thread_id: string;
    attachment: { url: string };
  };
  assert.equal(rewritten.thread.id, "remote::node-b::thr-1");
  assert.equal(rewritten.thread.remote_node_id, "node-b");
  assert.equal(rewritten.thread.remote_thread_id, "thr-1");
  assert.equal(rewritten.thread.host, "mac-studio");
  assert.equal(rewritten.thread_id, "remote::node-b::thr-1");
  assert.equal(rewritten.attachment.url, "/threads/remote%3A%3Anode-b%3A%3Athr-1/attachments/img.png");
});

test("dual-instance federation: remote workspace projects, remote session create, FS tree/read, Git diff/stage, terminal exec, and disconnect guard", async () => {
  const secret = "remote-proxy-test-secret-542";
  const dataA = mkdtempSync(join(tmpdir(), "cfx-rem-a-"));
  const dataB = mkdtempSync(join(tmpdir(), "cfx-rem-b-"));
  const repoB = mkdtempSync(join(tmpdir(), "cfx-rem-repo-b-"));

  const gitBin = resolveGitBinary();
  const git = (args: string[]) =>
    execFileSync(gitBin, args, {
      cwd: repoB,
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  git(["init", "-b", "main"]);
  git(["config", "user.name", "Remote Tester"]);
  git(["config", "user.email", "remote@local"]);
  mkdirSync(join(repoB, "src"), { recursive: true });
  writeFileSync(join(repoB, "README.md"), "# Remote Repo\n", "utf8");
  writeFileSync(join(repoB, "src", "app.ts"), "export const remoteFlag = true;\n", "utf8");
  git(["add", "-A"]);
  git(["commit", "-m", "initial commit"]);
  // Leave an unstaged edit on README.md for Git status/diff/stage verification.
  writeFileSync(join(repoB, "README.md"), "# Remote Repo\n\nUpdated on remote.\n", "utf8");

  const portB = await getFreePort();
  const baseB = `http://127.0.0.1:${portB}`;
  const serverB = await startHttpServer({
    host: "127.0.0.1",
    port: portB,
    overrideDataDir: dataB,
    discoveryOptions: { enabled: false },
    federationOptions: { enabled: false, secret },
    threadManagerOptions: {
      resolveLaunch: (runtime, spec) => ({
        executable: runtime === "claude" ? CLAUDE_SHIM : ACP_SHIM,
        args: [],
        cwd: spec.workdir,
        env: { ...process.env },
      }),
    },
  });

  const headers = { "Content-Type": "application/json", "X-Session-Id": WEB_CONSOLE_ID };

  // Register repoB as a project on Server B.
  const projRes = await fetch(`${baseB}/projects`, {
    method: "POST",
    headers,
    body: JSON.stringify({ root_path: repoB, name: "remote-alpha" }),
  });
  assert.equal(projRes.status, 201);

  const portA = await getFreePort();
  const baseA = `http://127.0.0.1:${portA}`;
  const serverA = await startHttpServer({
    host: "127.0.0.1",
    port: portA,
    overrideDataDir: dataA,
    discoveryOptions: { enabled: false },
    federationOptions: {
      enabled: true,
      manualPeers: [baseB],
      probeIntervalMs: 120,
      secret,
      useTailscaleDetector: false,
    },
  });

  let serverBClosed = false;
  try {
    // 1. Wait for Server A to attach to Server B.
    const nodeB = await until(async () => {
      const r = await fetch(`${baseA}/federation/nodes`);
      const body = (await r.json()) as {
        nodes: Array<{ node_id: string; connected: boolean; hostname: string }>;
      };
      return body.nodes.find((n) => n.connected);
    });
    assert.ok(nodeB.node_id);

    // 2. Fetch remote workspace metadata (projects + cli_probes) via Server A.
    const wsRes = await fetch(`${baseA}/federation/nodes/${encodeURIComponent(nodeB.node_id)}/workspace`);
    assert.equal(wsRes.status, 200);
    const wsBody = (await wsRes.json()) as RemoteNodeWorkspaceResponse;
    assert.equal(wsBody.node_id, nodeB.node_id);
    assert.equal(wsBody.connected, true);
    assert.ok(wsBody.projects.some((p) => p.name === "remote-alpha" && p.root_path === repoB));
    assert.ok(Array.isArray(wsBody.cli_probes));

    // 3. Create a managed session directly on Server B through Server A's POST /threads.
    const createRes = await fetch(`${baseA}/threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        remote_node_id: nodeB.node_id,
        runtime: "claude",
        workdir: repoB,
        name: "远程托管测试",
        approval_mode: "ask",
        use_worktree: false,
      }),
    });
    assert.equal(createRes.status, 201);
    const { thread: createdThread } = (await createRes.json()) as { thread: AgentThread };
    assert.ok(createdThread.id.startsWith(`remote::${nodeB.node_id}::`));
    assert.equal(createdThread.remote_node_id, nodeB.node_id);
    assert.equal(createdThread.name, "远程托管测试");

    const encodedId = encodeURIComponent(createdThread.id);

    // 4. Fetch remote thread detail & events transparently.
    const detailRes = await fetch(`${baseA}/threads/${encodedId}`);
    assert.equal(detailRes.status, 200);
    const detail = (await detailRes.json()) as { thread: AgentThread; runs: unknown[] };
    assert.equal(detail.thread.id, createdThread.id);
    assert.ok(Array.isArray(detail.runs));

    const eventsRes = await fetch(`${baseA}/threads/${encodedId}/events`);
    assert.equal(eventsRes.status, 200);
    const eventsBody = (await eventsRes.json()) as { events: unknown[] };
    assert.ok(Array.isArray(eventsBody.events));

    // 5. Browse remote file tree, read remote file content, and @file search.
    const treeRes = await fetch(`${baseA}/threads/${encodedId}/fs/tree`);
    assert.equal(treeRes.status, 200);
    const treeBody = (await treeRes.json()) as { entries: Array<{ name: string; kind: string }> };
    assert.ok(treeBody.entries.some((e) => e.name === "README.md" && e.kind === "file"));
    assert.ok(treeBody.entries.some((e) => e.name === "src" && e.kind === "dir"));

    const readRes = await fetch(`${baseA}/threads/${encodedId}/fs/read?path=src/app.ts`);
    assert.equal(readRes.status, 200);
    const readBody = (await readRes.json()) as { content: string };
    assert.match(readBody.content, /remoteFlag = true/);

    const filesRes = await fetch(`${baseA}/threads/${encodedId}/files?q=app`);
    assert.equal(filesRes.status, 200);
    const filesBody = (await filesRes.json()) as { files: Array<{ path: string }> };
    assert.ok(filesBody.files.some((f) => f.path.includes("app.ts")));

    // 6. Inspect remote Git status, diff, and stage file on Server B.
    const gitStatusRes = await fetch(`${baseA}/threads/${encodedId}/git/status`);
    assert.equal(gitStatusRes.status, 200);
    const gitStatus = (await gitStatusRes.json()) as {
      is_git_repo: boolean;
      dirty: boolean;
      files: Array<{ path: string; staged: boolean }>;
    };
    assert.equal(gitStatus.is_git_repo, true);
    assert.equal(gitStatus.dirty, true);
    assert.ok(gitStatus.files.some((f) => f.path === "README.md"));

    const gitDiffRes = await fetch(`${baseA}/threads/${encodedId}/git/diff?path=README.md`);
    assert.equal(gitDiffRes.status, 200);
    const gitDiff = (await gitDiffRes.json()) as { diff: string };
    assert.match(gitDiff.diff, /Updated on remote/);

    // An absolute cross-drive path must never be forwarded through the
    // federation proxy: the forward-slash form slips past the proxy's
    // backslash subpath check, so it is refused at the proxy's path-param
    // guard before the request ever leaves this node (and the remote's own
    // confinement guard would refuse it as the last line of defense).
    const evilDiffRes = await fetch(
      `${baseA}/threads/${encodedId}/git/diff?path=${encodeURIComponent("D:/secret.txt")}`,
    );
    assert.equal(evilDiffRes.status, 400);
    const evilDiffBody = await evilDiffRes.text();
    assert.ok(!evilDiffBody.includes("Updated on remote"), "remote content must not leak");

    const stageRes = await fetch(`${baseA}/threads/${encodedId}/git/stage`, {
      method: "POST",
      headers,
      body: JSON.stringify({ paths: ["README.md"], staged: true }),
    });
    assert.equal(stageRes.status, 200);

    // 7. Remote terminal exec works; terminal/open-system is explicitly blocked.
    const termRes = await fetch(`${baseA}/threads/${encodedId}/terminal/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ command: "git rev-parse --abbrev-ref HEAD" }),
    });
    assert.equal(termRes.status, 200);
    const termBody = (await termRes.json()) as { stdout: string; exit_code: number };
    assert.equal(termBody.exit_code, 0);
    assert.match(termBody.stdout, /main/);

    const sysTermRes = await fetch(`${baseA}/threads/${encodedId}/terminal/open-system`, {
      method: "POST",
      headers: { "X-Session-Id": WEB_CONSOLE_ID },
    });
    assert.equal(sysTermRes.status, 400);

    // 8. Loop prevention: calling Server B proxy directly with a remote:: id is rejected.
    const loopRes = await fetch(`${baseB}/api/federation/proxy/threads/remote::x::y/fs/tree`, {
      headers: { "X-Conflux-Federation-Secret": secret },
    });
    assert.equal(loopRes.status, 400);

    // 9. Rename and delete remote thread cleanly through proxy.
    const renameRes = await fetch(`${baseA}/threads/${encodedId}/name`, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "远程已重命名" }),
    });
    assert.equal(renameRes.status, 200);
    const renamedBody = (await renameRes.json()) as { thread: AgentThread };
    assert.equal(renamedBody.thread.id, createdThread.id);
    assert.equal(renamedBody.thread.name, "远程已重命名");

    const delRes = await fetch(`${baseA}/threads/${encodedId}`, {
      method: "DELETE",
      headers: { "X-Session-Id": WEB_CONSOLE_ID },
    });
    assert.equal(delRes.status, 200);

    // 10. Shut down Server B -> remote creation fails fast with 503 once disconnected.
    await serverB.close();
    serverBClosed = true;
    await until(async () => {
      const r = await fetch(`${baseA}/federation/nodes`);
      const body = (await r.json()) as { nodes: Array<{ node_id: string; connected: boolean }> };
      const found = body.nodes.find((n) => n.node_id === nodeB.node_id);
      return found && !found.connected;
    });

    const failCreate = await fetch(`${baseA}/threads`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        remote_node_id: nodeB.node_id,
        runtime: "claude",
        workdir: repoB,
      }),
    });
    assert.equal(failCreate.status, 503);
  } finally {
    await serverA.close();
    if (!serverBClosed) await serverB.close();
    rmSync(dataA, { recursive: true, force: true });
    rmSync(dataB, { recursive: true, force: true });
    rmSync(repoB, { recursive: true, force: true });
  }
});
