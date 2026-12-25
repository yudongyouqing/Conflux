import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  getGitDiff,
  getGitStatus,
  resolveGitBinary,
  revertGitFile,
  revertGitHunk,
  stageGitFiles,
  stageGitHunk,
} from "../core/git-worktree.js";
import {
  classifyRealpath,
  isPathOutsideRoot,
  isRelativeEscape,
  isUnsafePathFragment,
} from "../core/path-confine.js";

function git(cwd: string, args: string[]): string {
  return execFileSync(resolveGitBinary(), args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function makeTempGitRepo(): { repoDir: string; cleanup: () => void } {
  const repoDir = mkdtempSync(join(tmpdir(), "conflux-git-confine-"));
  git(repoDir, ["init", "-b", "main"]);
  git(repoDir, ["config", "user.name", "Conflux Test"]);
  git(repoDir, ["config", "user.email", "test@conflux.local"]);
  git(repoDir, ["config", "core.autocrlf", "false"]);
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Demo Repo\ninitial line\n", "utf8");
  writeFileSync(join(repoDir, "src", "app.ts"), "export const answer = 42;\n", "utf8");
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "-m", "initial commit"]);
  return {
    repoDir,
    cleanup: () => rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }),
  };
}

function assertRejected400(fn: () => Promise<unknown>, label: string): Promise<void> {
  return assert.rejects(
    fn,
    (err: { statusCode?: number }) => err.statusCode === 400,
    `${label} must be rejected with 400`,
  );
}

test("isRelativeEscape rejects traversal plus every absolute form on any host", () => {
  const escapes = [
    "..",
    "../escape.txt",
    "..\\escape.txt",
    "..\\..\\escape.txt",
    "/etc/passwd",
    "D:\\secret.txt",
    "d:/secret.txt",
    "\\\\?\\D:\\secret.txt",
    "\\\\server\\share\\secret.txt",
    "\\rooted.txt",
  ];
  for (const rel of escapes) {
    assert.equal(isRelativeEscape(rel), true, `must escape: ${rel}`);
    assert.equal(isUnsafePathFragment(rel), true, `must be an unsafe fragment: ${rel}`);
  }

  // Leading ":" is git pathspec magic (e.g. ":(exclude)…"), never a literal
  // repo-relative filename — refusing it keeps single-path queries single.
  // These are fragment-level rejects: to `isRelativeEscape` they look like
  // ordinary relative names, which is why the raw check exists.
  for (const magic of [":(exclude)src/x", ":/whole-repo-scan"]) {
    assert.equal(isUnsafePathFragment(magic), true, `must be an unsafe fragment: ${magic}`);
  }

  const safe = ["src/app.ts", "dir with space/b.txt", "中文/文件.md", ".config", "foo..bar.md"];
  for (const rel of safe) {
    assert.equal(isRelativeEscape(rel), false, `must stay inside: ${rel}`);
    assert.equal(isUnsafePathFragment(rel), false, `must be a safe fragment: ${rel}`);
  }

  // Exact boundary: names merely starting with ".." keep being rejected — the
  // conservative behavior both the git stack and workspace tools always had.
  assert.equal(isRelativeEscape("..config"), true);
  assert.equal(isUnsafePathFragment("C:relative.txt"), true, "drive-relative form is unsafe");
  assert.equal(isUnsafePathFragment("evil\u0000.txt"), true, "null bytes are unsafe");
});

test("isPathOutsideRoot confines by lexical resolution on the current host", () => {
  const root = process.platform === "win32" ? "C:\\repo" : "/repo";
  assert.equal(isPathOutsideRoot(root, join(root, "src", "app.ts")), false);
  assert.equal(isPathOutsideRoot(root, join(root, "..", "escape.txt")), true);
  assert.equal(isPathOutsideRoot(root, join(root, "中文 文件.md")), false);
  // Cross-drive absolute targets are reported as outside on every host.
  assert.equal(isPathOutsideRoot(root, "D:\\secret.txt"), true);
  assert.equal(isPathOutsideRoot(root, "d:/secret.txt"), true);
});

test("classifyRealpath separates inside, verified escape, and unverifiable paths", () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  try {
    writeFileSync(join(repoDir, "real.txt"), "inside\n", "utf8");
    assert.equal(classifyRealpath(repoDir, join(repoDir, "real.txt")), "inside");

    const outsideDir = mkdtempSync(join(tmpdir(), "conflux-classify-out-"));
    try {
      symlinkSync(join(outsideDir, "secret.txt"), join(repoDir, "leak.txt"), "file");
      writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET\n", "utf8");
      assert.equal(classifyRealpath(repoDir, join(repoDir, "leak.txt")), "escape");
    } finally {
      rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    }

    // A path that cannot be resolved is "unknown", never silently "escape".
    assert.equal(classifyRealpath(repoDir, join(repoDir, "missing-file.txt")), "unknown");
  } finally {
    cleanup();
  }
});

test("cross-drive and absolute paths are rejected by stage, diff, and hunk patch guards", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  try {
    const evilPaths = [
      "D:\\secret.txt",
      "d:/secret.txt",
      "\\\\?\\D:\\secret.txt",
      "/etc/passwd",
      "../escape.txt",
      "..\\escape.txt",
      "evil\u0000.txt",
      ":(exclude)src/app.ts",
    ];
    for (const p of evilPaths) {
      await assertRejected400(() => stageGitFiles(repoDir, [p], true), `stageGitFiles ${p}`);
      await assertRejected400(() => getGitDiff(repoDir, p), `getGitDiff ${p}`);
      await assertRejected400(() => revertGitFile(repoDir, p), `revertGitFile ${p}`);
    }

    // Even an absolute path pointing INSIDE the workdir is refused: the git
    // review API takes repo-relative paths only. This is a deliberate
    // tightening — an absolute path was never a legitimate input here.
    await assertRejected400(
      () => getGitDiff(repoDir, join(repoDir, "src", "app.ts")),
      "absolute-inside path",
    );

    const evilPatchTargets = ["D:\\secret.txt", "d:/secret.txt", "\\\\?\\D:\\secret.txt", "/etc/passwd"];
    for (const target of evilPatchTargets) {
      const patch = `--- a/${target}\n+++ b/${target}\n@@ -1 +1 @@\n-a\n+b\n`;
      const unprefixed = `--- ${target}\n+++ ${target}\n@@ -1 +1 @@\n-a\n+b\n`;
      await assertRejected400(() => stageGitHunk(repoDir, patch), `stageGitHunk ${target}`);
      await assertRejected400(() => stageGitHunk(repoDir, unprefixed), `stageGitHunk unprefixed ${target}`);
      await assertRejected400(() => revertGitHunk(repoDir, unprefixed), `revertGitHunk ${target}`);
    }

    // A syntactically valid hunk on a real in-repo file still applies cleanly.
    const ok = await stageGitHunk(
      repoDir,
      "--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-export const answer = 42;\n+export const answer = 43;\n",
      false,
    );
    assert.equal(ok.ok, true, ok.message ?? "hunk should apply");
  } finally {
    cleanup();
  }
});

test("legitimate nested paths including spaces and Unicode still stage and diff cleanly", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  try {
    mkdirSync(join(repoDir, "dir with space"), { recursive: true });
    writeFileSync(join(repoDir, "dir with space", "中文 文件.md"), "你好\n", "utf8");
    writeFileSync(join(repoDir, ".config"), "dotfile\n", "utf8");
    writeFileSync(join(repoDir, "foo..bar.md"), "dots inside\n", "utf8");

    const staged = await stageGitFiles(
      repoDir,
      ["dir with space/中文 文件.md", ".config", "foo..bar.md"],
      true,
    );
    assert.ok(staged.files.some((f) => f.path.replace(/\\/g, "/") === "dir with space/中文 文件.md" && f.staged));
    assert.ok(staged.files.some((f) => f.path === ".config" && f.staged));
    assert.ok(staged.files.some((f) => f.path === "foo..bar.md" && f.staged));

    const diff = await getGitDiff(repoDir, "dir with space/中文 文件.md");
    assert.ok(diff.diff.includes("+你好"), `untracked preview must include content: ${diff.diff}`);

    // Exact boundary: the ".."-prefixed name keeps the long-standing rejection.
    await assertRejected400(() => stageGitFiles(repoDir, ["..config"], true), "..config");
  } finally {
    cleanup();
  }
});

test("agent review scope drops Windows-style absolute paths even when they resolve inside on POSIX", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  try {
    // On POSIX, "D:/secret.txt" is a legal in-repo path; the guard must still
    // refuse it so a Windows-style path never reaches git or the filesystem.
    // The canary file only exists on POSIX (Windows cannot host that name), so
    // the content-leak assertion below discriminates only on POSIX hosts —
    // the drop assertions themselves hold on every host.
    if (process.platform !== "win32") {
      mkdirSync(join(repoDir, "D:"), { recursive: true });
      writeFileSync(join(repoDir, "D:", "secret.txt"), "cross-drive-content\n", "utf8");
    }

    const status = await getGitStatus(repoDir, null, {
      scope: "agent",
      agentFiles: ["D:/secret.txt", "d:\\secret.txt", "src/app.ts"],
    });
    assert.ok(status.files.some((f) => f.path === "src/app.ts"), "in-repo agent file stays");
    for (const f of status.files) {
      assert.ok(!/secret/i.test(f.path), `agent scope must drop absolute path: ${f.path}`);
    }

    const agentDiff = await getGitDiff(repoDir, null, {
      scope: "agent",
      agentFiles: ["D:/secret.txt", "d:\\secret.txt"],
    });
    assert.equal(agentDiff.diff, "", "absolute agent paths must produce no diff");
    assert.ok(!agentDiff.diff.includes("cross-drive-content"));
  } finally {
    cleanup();
  }
});

test("symlinks pointing outside the repo never leak content through diff previews", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  const outsideDir = mkdtempSync(join(tmpdir(), "conflux-git-outside-"));
  try {
    writeFileSync(join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE\n", "utf8");
    mkdirSync(join(outsideDir, "sub"), { recursive: true });
    writeFileSync(join(outsideDir, "sub", "inner.txt"), "OUTSIDE_INNER\n", "utf8");
    symlinkSync(join(outsideDir, "secret.txt"), join(repoDir, "leak-link.txt"), "file");
    symlinkSync(join(outsideDir, "sub"), join(repoDir, "leak-dir"), "dir");

    // Untracked line counting must not read through an escaping symlink.
    const status = await getGitStatus(repoDir);
    const link = status.files.find((f) => f.path.replace(/\\/g, "/") === "leak-link.txt");
    assert.ok(link, "untracked symlink appears in status");
    assert.equal(link?.additions, undefined, "must not count lines of the out-of-repo target");

    // Full-repo untracked previews must stay free of the secret content.
    const allDiff = await getGitDiff(repoDir);
    assert.ok(!allDiff.diff.includes("TOP_SECRET_OUTSIDE"), `diff leaked: ${allDiff.diff}`);
    assert.ok(!allDiff.diff.includes("OUTSIDE_INNER"), `diff leaked: ${allDiff.diff}`);

    // Direct diff requests on escaping symlinks are rejected with 400.
    await assertRejected400(() => getGitDiff(repoDir, "leak-link.txt"), "file symlink");
    await assertRejected400(() => getGitDiff(repoDir, "leak-dir/inner.txt"), "mid-path dir symlink");

    // A symlink whose target stays inside the repo still previews normally.
    writeFileSync(join(repoDir, "real.txt"), "inside-content\n", "utf8");
    symlinkSync(join(repoDir, "real.txt"), join(repoDir, "in-link.txt"), "file");
    const inDiff = await getGitDiff(repoDir, "in-link.txt");
    assert.ok(inDiff.diff.includes("+inside-content"), `in-repo symlink preview: ${inDiff.diff}`);
  } finally {
    cleanup();
    rmSync(outsideDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("diffing a deleted tracked file keeps working (missing paths are not symlink escapes)", async () => {
  const { repoDir, cleanup } = makeTempGitRepo();
  try {
    rmSync(join(repoDir, "src", "app.ts"));
    const diff = await getGitDiff(repoDir, "src/app.ts");
    assert.ok(diff.diff.includes("-export const answer = 42;"), `deletion diff: ${diff.diff}`);
  } finally {
    cleanup();
  }
});
