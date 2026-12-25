import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clampTimeoutMs, execWorkspaceCommand, readWorkspaceFile } from "../core/workspace-tools.js";

const MAX_FILE_READ_BYTES = 256 * 1024;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user/session.
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitUntil(cond: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return cond();
}

function bestEffortKill(pid: number | null): void {
  if (!pid) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // already gone
  }
}

// A shell command's grandchild: writes its PID to argv[2] so the test can
// observe it, then hangs without installing any signal handlers — the tree
// kill must terminate it without cooperation from the child itself. It also
// moves its cwd out of the scratch dir so Windows never locks the cleanup
// rmdir behind the (possibly delayed) grandchild teardown.
const HANG_SCRIPT = `import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
writeFileSync(process.argv[2], String(process.pid));
process.chdir(tmpdir());
setInterval(() => {}, 1 << 30);
`;

// A runaway stdout producer: reports its PID, then floods the pipe while
// respecting backpressure so only the parent's output cap can stop it.
const FLOOD_SCRIPT = `import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
writeFileSync(process.argv[2], String(process.pid));
process.chdir(tmpdir());
const chunk = "x".repeat(65536);
function pump() {
  while (process.stdout.write(chunk)) {}
}
process.stdout.on("drain", pump);
pump();
setInterval(() => {}, 1 << 30);
`;

function quotedNode(): string {
  return `"${process.execPath}"`;
}

test("execWorkspaceCommand timeout kills the shell wrapper AND its grandchild", async () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-term-timeout-"));
  const pidFile = join(dir, "grandchild.pid");
  let grandchildPid: number | null = null;
  try {
    writeFileSync(join(dir, "hang.mjs"), HANG_SCRIPT, "utf8");
    // 8s budget: the grandchild must spawn inside the command timeout even
    // when node --test runs the whole suite in parallel on a weak runner.
    const timeoutMs = 8_000;
    const resultPromise = execWorkspaceCommand(dir, `${quotedNode()} hang.mjs "${pidFile}"`, {
      timeoutMs,
    });
    // The grandchild must be up before the timeout fires for the kill to be
    // observable; give slow CI plenty of headroom over the 8s budget.
    assert.ok(
      await waitUntil(() => existsSync(pidFile), 15_000),
      "grandchild never reported its PID",
    );
    grandchildPid = Number(readFileSync(pidFile, "utf8"));
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    assert.ok(isAlive(grandchildPid), "grandchild should be running before the timeout");

    const res = await resultPromise;
    assert.equal(res.timed_out, true);
    assert.equal(res.ok, false);
    // Windows taskkill /F surfaces exit code 1; a POSIX signal kill leaves
    // null — either way a timeout must never look like a clean success.
    assert.notEqual(res.exit_code, 0);
    assert.match(res.stderr, /已终止全部子进程/);
    assert.ok(res.duration_ms >= timeoutMs - 150, `duration should cover the timeout: ${res.duration_ms}`);

    assert.ok(
      await waitUntil(() => !isAlive(grandchildPid!), 10_000),
      "grandchild leaked past the timeout tree-kill",
    );
  } finally {
    bestEffortKill(grandchildPid);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("execWorkspaceCommand caps runaway stdout without buffering it all", async () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-term-flood-"));
  const pidFile = join(dir, "flooder.pid");
  let grandchildPid: number | null = null;
  try {
    writeFileSync(join(dir, "flood.mjs"), FLOOD_SCRIPT, "utf8");
    const res = await execWorkspaceCommand(dir, `${quotedNode()} flood.mjs "${pidFile}"`, {
      timeoutMs: 60_000,
    });
    grandchildPid = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : null;

    assert.equal(res.ok, false);
    assert.equal(res.timed_out, undefined);
    assert.ok(res.stdout.length > 0, "captured prefix should be non-empty");
    assert.ok(res.stdout.length <= 64_000, `stdout must stay bounded, got ${res.stdout.length}`);
    assert.ok(/^x+$/.test(res.stdout), "captured output should be the flood prefix");
    assert.match(res.stderr, /输出超过/);
    assert.ok(res.duration_ms < 60_000, "output cap must stop the command long before the timeout");

    assert.ok(grandchildPid, "flooder never reported its PID");
    assert.ok(
      await waitUntil(() => !isAlive(grandchildPid!), 10_000),
      "flooder leaked past the output-cap kill",
    );
  } finally {
    bestEffortKill(grandchildPid);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readWorkspaceFile returns only the bounded prefix and honest truncation metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-ws-read-"));
  try {
    // > 256KB ASCII file: content is exactly the first 256KB.
    const big = join(dir, "big.txt");
    writeFileSync(big, Buffer.alloc(512 * 1024, 0x61));
    const bigRes = readWorkspaceFile(dir, "big.txt");
    assert.equal(bigRes.truncated, true);
    assert.equal(bigRes.binary, false);
    assert.equal(bigRes.size, 512 * 1024);
    assert.equal(bigRes.content.length, MAX_FILE_READ_BYTES);
    assert.equal(bigRes.content, "a".repeat(MAX_FILE_READ_BYTES));

    // Small file: everything is returned, no truncation flag.
    writeFileSync(join(dir, "small.txt"), "hello conflux");
    const smallRes = readWorkspaceFile(dir, "small.txt");
    assert.equal(smallRes.truncated, false);
    assert.equal(smallRes.binary, false);
    assert.equal(smallRes.size, 13);
    assert.equal(smallRes.content, "hello conflux");

    // One leading ASCII byte shifts the 2-byte-per-char stream so the byte-cap
    // cut lands mid-character: the prefix must decode without crashing (the
    // trailing half becomes U+FFFD), byte-identically to a plain prefix slice.
    const multiByte = Buffer.concat([Buffer.from("a"), Buffer.from("é".repeat(256 * 1024))]);
    writeFileSync(join(dir, "multibyte.txt"), multiByte);
    const mbRes = readWorkspaceFile(dir, "multibyte.txt");
    assert.equal(mbRes.truncated, true);
    assert.equal(mbRes.binary, false);
    assert.equal(mbRes.size, multiByte.length);
    assert.equal(mbRes.content, multiByte.subarray(0, MAX_FILE_READ_BYTES).toString("utf8"));
    assert.ok(mbRes.content.startsWith("a"));
    assert.ok(mbRes.content.endsWith("�"));
    assert.equal(mbRes.content.length, 131_073); // 'a' + 131071 'é' + one replacement char

    // NUL byte inside the returned prefix marks the file binary (content "",
    // exactly like a fully-buffered read would).
    const bin = Buffer.alloc(300 * 1024, 0x01);
    bin[100] = 0;
    writeFileSync(join(dir, "blob.bin"), bin);
    const binRes = readWorkspaceFile(dir, "blob.bin");
    assert.equal(binRes.truncated, true);
    assert.equal(binRes.binary, true);
    assert.equal(binRes.content, "");
    assert.equal(binRes.size, 300 * 1024);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("clampTimeoutMs maps junk, sub-floor, and oversized values into the safe window", () => {
  assert.equal(clampTimeoutMs(undefined), 30_000);
  assert.equal(clampTimeoutMs(Number.NaN), 30_000);
  assert.equal(clampTimeoutMs(Number.POSITIVE_INFINITY), 30_000);
  assert.equal(clampTimeoutMs(0), 100);
  assert.equal(clampTimeoutMs(-5), 100);
  assert.equal(clampTimeoutMs(5.9), 100);
  assert.equal(clampTimeoutMs(1500.9), 1500);
  assert.equal(clampTimeoutMs(1e9), 600_000);
  assert.equal(clampTimeoutMs(30_000), 30_000);
});

test("execWorkspaceCommand settles when a wrapper-escaping grandchild holds the pipes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-term-detach-"));
  const pidFile = join(dir, "grandchild.pid");
  let grandchildPid: number | null = null;
  try {
    writeFileSync(join(dir, "hang.mjs"), HANG_SCRIPT, "utf8");
    // The wrapper exits immediately while the backgrounded grandchild keeps
    // the stdout/stderr pipes open: Windows `start /b` leaves the grandchild
    // outside any killable tree (pipe-release path), POSIX `&` keeps it in
    // the process group (group-kill path). Either way the run must settle
    // honestly at the timeout instead of hanging until the grandchild exits.
    // The `""` gives `start` its (empty) title argument so the quoted node
    // path is treated as the command, not the window title.
    const launch =
      process.platform === "win32"
        ? `start /b "" ${quotedNode()} hang.mjs "${pidFile}"`
        : `${quotedNode()} hang.mjs "${pidFile}" &`;
    // 3s budget so the POSIX grandchild reliably boots (and writes its PID)
    // before the timeout fires, even under parallel node --test load.
    const timeoutMs = 3_000;
    const resultPromise = execWorkspaceCommand(dir, launch, { timeoutMs });
    assert.ok(
      await waitUntil(() => existsSync(pidFile), 15_000),
      "grandchild never reported its PID",
    );
    grandchildPid = Number(readFileSync(pidFile, "utf8"));

    const res = await resultPromise;
    assert.equal(res.timed_out, true);
    assert.equal(res.ok, false);
    // The wrapper itself exited cleanly (0) before the limit fired — the
    // honesty contract here is carried by timed_out/ok, not the exit code.
    assert.equal(res.exit_code, 0);
    assert.ok(res.duration_ms < timeoutMs + 10_000, "run must settle near the timeout, not hang");
    if (process.platform === "win32") {
      // Nothing left to signal — only the pipes could be released; the
      // non-writing grandchild survives until the test cleans it up.
      assert.match(res.stderr, /已断开输出（后台进程可能仍在运行）/);
    } else {
      // The backgrounded grandchild stays in the detached process group, so
      // the group SIGTERM reaches it.
      assert.match(res.stderr, /已终止全部子进程/);
      assert.ok(
        await waitUntil(() => !isAlive(grandchildPid!), 10_000),
        "group-escaped grandchild leaked past the group kill",
      );
    }
  } finally {
    bestEffortKill(grandchildPid);
    if (grandchildPid) {
      // The detached grandchild's cwd is inside the tmp dir: wait for the
      // kill to land before removing it, or Windows fails with EBUSY.
      await waitUntil(() => !isAlive(grandchildPid!), 5_000);
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test(
  "execWorkspaceCommand keeps cmd builtin output usable after the chcp 65001 prefix",
  { skip: process.platform === "win32" ? false : "cmd.exe codepage semantics are Windows-only" },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "conflux-term-utf8-"));
    try {
      // Non-ASCII cmd builtins garble identically under the old exec() and
      // this spawn rewrite (a pre-existing chcp/pipe limitation, tracked
      // separately) — what must hold here is that the chcp prefix never
      // disturbs command execution or ASCII output.
      const res = await execWorkspaceCommand(dir, "echo ascii-ok 65001", { timeoutMs: 15_000 });
      assert.equal(res.ok, true);
      assert.equal(res.exit_code, 0);
      assert.ok(res.stdout.includes("ascii-ok 65001"), `stdout was: ${JSON.stringify(res.stdout)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
