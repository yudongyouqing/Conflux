import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb, stopWalCheckpoint, type DB } from "../core/db.js";
import { insertThread, getThread, updateThread } from "../core/threads/store.js";
import type { AgentThread } from "@conflux/shared";
import {
  isRemoteThread,
  matchPaneForObservedThread,
  normalizeCwd,
  type PaneCandidate,
  type PaneMatcherDeps,
} from "../core/mica/pane-matcher.js";

// Case-insensitive slash folding only exists on Windows; fixtures pick
// spellings whose equivalences hold on the running platform.
const IS_WIN = process.platform === "win32";
const DEMO = IS_WIN ? "C:\\Projects\\demo" : "/srv/demo";
const DEMO_ALT = IS_WIN ? "c:/projects/demo/" : "/srv/demo/";

function makeDb(dir: string): DB {
  return openDb({ dataDir: dir, dbPath: join(dir, "conflux-v2.db"), scope: "global" });
}

function makeThread(db: DB, workdir: string) {
  return insertThread(db, {
    project_id: null,
    name: "matcher 线程",
    kind: "external",
    runtime: "claude",
    workdir,
  });
}

function deps(
  panes: PaneCandidate[],
  ancestry: Record<number, number[]> = {},
): PaneMatcherDeps {
  return {
    async listPanes() {
      return panes;
    },
    async ancestorPids(pid) {
      return ancestry[pid] ?? [];
    },
  };
}

test("pid ancestry binds exactly and self/descendant chains count", async () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-pane-pid-"));
  const db = makeDb(dir);
  try {
    const thread = makeThread(db, join(dir, "unrelated"));
    const panes = [
      { pane_id: 7, pid: 100, cwd: null },
      { pane_id: 8, pid: 200, cwd: null },
    ];
    // Session 4242 -> 3131 -> 200: pane 8 owns it.
    const bound = await matchPaneForObservedThread(
      db,
      { threadId: thread.id, pid: 4242 },
      deps(panes, { 4242: [3131, 200, 1] }),
    );
    assert.equal(bound, 8);
    assert.equal(getThread(db, thread.id)?.mica_pane_id, 8);

    // The pane's own shell pid binds directly (self is in the family set).
    const other = makeThread(db, join(dir, "unrelated2"));
    const direct = await matchPaneForObservedThread(
      db,
      { threadId: other.id, pid: 100 },
      deps(panes, {}),
    );
    assert.equal(direct, 7);

    // Two panes claiming the same pid: refuse to guess.
    const picky = makeThread(db, join(dir, "unrelated3"));
    const ambiguous = await matchPaneForObservedThread(
      db,
      { threadId: picky.id, pid: 100 },
      deps(
        [
          { pane_id: 7, pid: 100, cwd: null },
          { pane_id: 9, pid: 100, cwd: null },
        ],
        {},
      ),
    );
    assert.equal(ambiguous, null);
    assert.equal(getThread(db, picky.id)?.mica_pane_id, null);
  } finally {
    stopWalCheckpoint(db);
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("unique unclaimed cwd binds; duplicates and claimed panes never guess", async () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-pane-cwd-"));
  const db = makeDb(dir);
  try {
    // Exactly one pane in the directory, unclaimed: bind.
    const solo = makeThread(db, DEMO + (IS_WIN ? "\\" : "/"));
    const bound = await matchPaneForObservedThread(
      db,
      { threadId: solo.id },
      deps([{ pane_id: 5, pid: null, cwd: DEMO_ALT }]),
    );
    assert.equal(bound, 5, "trailing slash + case/slash differences normalize away");
    assert.equal(getThread(db, solo.id)?.mica_pane_id, 5);

    // A second thread in the same directory: the pane is claimed, no bind.
    const second = makeThread(db, DEMO);
    const refused = await matchPaneForObservedThread(
      db,
      { threadId: second.id },
      deps([{ pane_id: 5, pid: null, cwd: DEMO_ALT }]),
    );
    assert.equal(refused, null);
    assert.equal(getThread(db, second.id)?.mica_pane_id, null);

    // Two unclaimed panes in the same directory: ambiguity never resolves.
    const third = makeThread(db, DEMO);
    const ambiguous = await matchPaneForObservedThread(
      db,
      { threadId: third.id },
      deps([
        { pane_id: 11, pid: null, cwd: DEMO },
        { pane_id: 12, pid: null, cwd: DEMO_ALT },
      ]),
    );
    assert.equal(ambiguous, null);
    assert.equal(getThread(db, third.id)?.mica_pane_id, null);

    // Zero panes at all: nothing to do.
    const fourth = makeThread(db, DEMO);
    assert.equal(
      await matchPaneForObservedThread(db, { threadId: fourth.id }, deps([])),
      null,
    );
  } finally {
    stopWalCheckpoint(db);
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("existing bindings are never overwritten and remote sessions never bind", async () => {
  const dir = mkdtempSync(join(tmpdir(), "conflux-pane-keep-"));
  const db = makeDb(dir);
  try {
    const thread = makeThread(db, DEMO);
    updateThread(db, thread.id, { mica_pane_id: 42 });
    const kept = await matchPaneForObservedThread(
      db,
      { threadId: thread.id, pid: 1 },
      deps([
        { pane_id: 42, pid: 1, cwd: join(dir, "elsewhere") },
        { pane_id: 9, pid: 1, cwd: DEMO_ALT },
      ]),
    );
    assert.equal(kept, 42, "passive discovery keeps the existing binding");

    const remote = makeThread(db, DEMO);
    assert.equal(
      await matchPaneForObservedThread(
        db,
        { threadId: remote.id, pid: 1, remote: true },
        deps([{ pane_id: 9, pid: 1, cwd: DEMO_ALT }]),
      ),
      null,
    );
    assert.equal(getThread(db, remote.id)?.mica_pane_id, null);
  } finally {
    stopWalCheckpoint(db);
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test("isRemoteThread reads federation markers defensively", () => {
  const base = { id: "t", workdir: DEMO } as unknown as AgentThread;
  assert.equal(isRemoteThread(base), false, "no markers -> local");
  assert.equal(
    isRemoteThread({ ...base, remote_node_id: "node-a" } as AgentThread),
    true,
  );
  assert.equal(isRemoteThread({ ...base, origin: "remote" } as AgentThread), true);
  assert.equal(isRemoteThread({ ...base, origin: "local" } as AgentThread), false);
  assert.equal(isRemoteThread({ ...base, remote_node_id: null } as AgentThread), false);
});

test("normalizeCwd unifies separators, case and trailing slashes per platform", () => {
  if (IS_WIN) {
    assert.equal(normalizeCwd("C:\\Projects\\Demo\\"), normalizeCwd("c:/projects/demo"));
    assert.equal(normalizeCwd("C:\\Projects//Demo\\\\"), "c:\\projects\\demo");
  } else {
    assert.equal(normalizeCwd("/tmp/x/"), "/tmp/x");
    assert.equal(normalizeCwd("/tmp//x//"), "/tmp/x");
    assert.equal(normalizeCwd("/TMP/x/"), "/TMP/x", "case stays significant on POSIX");
  }
});
