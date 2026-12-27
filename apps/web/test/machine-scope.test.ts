import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { AgentThread, Project } from "@conflux/shared";
import {
  isCuratedWorkspaceThread,
  isLocalHostLabelFor,
  isMeaningfulSidebarThread,
  isRemoteUnimportedObserved,
  isThreadOnline,
  isVisibleInMachineWorkspace,
  machineIdForThread,
  normalizeDirKey,
  pickThreadForMachine,
} from "../src/machine-scope.ts";

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 1,
    name: "Conflux",
    root_path: "/repo/conflux",
    default_branch: "dev",
    is_git_repo: true,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-20T00:00:00Z",
    ...overrides,
  };
}

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-local-1",
    project_id: 1,
    name: "Local Feature",
    kind: "managed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "dev-win",
    workdir: "/repo/conflux",
    worktree_path: null,
    worktree_branch: "dev",
    base_branch: "dev",
    pr_url: null,
    preview_url: null,
    external_session_id: null,
    transcript_available: true,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: null,
    active_turn_id: null,
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-21T09:00:00Z",
    created_at: "2026-12-21T08:00:00Z",
    updated_at: "2026-12-21T09:00:00Z",
    live: true,
    pending_approvals: 0,
    ...overrides,
  } as AgentThread;
}

const HOSTNAME = "dev-win";

describe("isLocalHostLabelFor", () => {
  it("treats empty, localhost, loopback IPs and the local hostname as this machine", () => {
    assert.equal(isLocalHostLabelFor("", HOSTNAME), true);
    assert.equal(isLocalHostLabelFor(null, HOSTNAME), true);
    assert.equal(isLocalHostLabelFor(undefined, HOSTNAME), true);
    assert.equal(isLocalHostLabelFor("localhost", HOSTNAME), true);
    assert.equal(isLocalHostLabelFor("LocalHost", HOSTNAME), true);
    assert.equal(isLocalHostLabelFor("127.0.0.1", HOSTNAME), true);
    assert.equal(isLocalHostLabelFor("::1", HOSTNAME), true);
    assert.equal(isLocalHostLabelFor("DEV-WIN", HOSTNAME), true);
    assert.equal(isLocalHostLabelFor(" dev-win ", HOSTNAME), true);
    assert.equal(isLocalHostLabelFor("mac-studio", HOSTNAME), false);
  });
});

describe("machineIdForThread", () => {
  it("prefers remote_node_id, then the remote:: id segment, then local/host classification", () => {
    assert.equal(
      machineIdForThread(makeThread({ remote_node_id: "node-mac", id: "remote::node-mac::t" }), HOSTNAME),
      "node-mac",
    );
    assert.equal(machineIdForThread(makeThread({ id: "remote::node-mac::thr-9" }), HOSTNAME), "node-mac");
    assert.equal(machineIdForThread(makeThread({ host: "localhost" }), HOSTNAME), "local");
    assert.equal(machineIdForThread(makeThread({ host: "" }), HOSTNAME), "local");
    assert.equal(machineIdForThread(makeThread({ host: "Mac-Studio" }), HOSTNAME), "host:mac-studio");
  });
});

describe("isRemoteUnimportedObserved", () => {
  it("marks only remote passive observed sessions, never managed, imported or local ones", () => {
    assert.equal(
      isRemoteUnimportedObserved(
        makeThread({
          id: "remote::node-mac::o1",
          remote_node_id: "node-mac",
          kind: "external",
          origin: "observed",
        }),
      ),
      true,
    );
    assert.equal(
      isRemoteUnimportedObserved(
        makeThread({
          id: "remote::node-mac::m1",
          remote_node_id: "node-mac",
          kind: "managed",
          origin: "managed",
        }),
      ),
      false,
    );
    assert.equal(
      isRemoteUnimportedObserved(
        makeThread({
          id: "remote::node-mac::i1",
          remote_node_id: "node-mac",
          kind: "external",
          origin: "observed",
          imported_at: "2026-12-21T10:00:00Z",
        }),
      ),
      false,
    );
    assert.equal(
      isRemoteUnimportedObserved(makeThread({ kind: "external", origin: "observed" })),
      false,
    );
  });
});

describe("normalizeDirKey", () => {
  it("preserves POSIX case sensitivity while folding Windows drive and UNC paths", () => {
    // POSIX remote paths are case-sensitive filesystems: distinct keys.
    assert.notEqual(normalizeDirKey("/home/Alice/app"), normalizeDirKey("/home/alice/app"));
    assert.equal(normalizeDirKey("/Home/Alice/App"), normalizeDirKey("/Home/Alice/App/"));
    // Windows drive letters and UNC shares fold case like the fs does.
    assert.equal(normalizeDirKey("C:\\Users\\Alice\\App"), normalizeDirKey("c:/users/alice/app"));
    assert.equal(normalizeDirKey("//Server/Share/Repo"), normalizeDirKey("//server/share/repo"));
    // Backslash/separator and trailing-slash normalization still apply everywhere.
    assert.equal(normalizeDirKey("/home/alice/app\\"), normalizeDirKey("/home/alice/app"));
  });
});

describe("isMeaningfulSidebarThread", () => {
  it("keeps managed, online, locked, readable-history and attention threads", () => {
    const attention = new Set(["thr-attention"]);
    assert.equal(
      isMeaningfulSidebarThread(makeThread({ kind: "managed" }), { attentionThreadIds: attention }),
      true,
    );
    assert.equal(
      isMeaningfulSidebarThread(makeThread({ live: true }), { attentionThreadIds: attention }),
      true,
    );
    assert.equal(
      isMeaningfulSidebarThread(makeThread({ state: "waiting_approval", live: false }), {
        attentionThreadIds: attention,
      }),
      true,
    );
    assert.equal(
      isMeaningfulSidebarThread(makeThread({ transcript_available: true, live: false }), {
        attentionThreadIds: attention,
      }),
      true,
    );
    assert.equal(
      isMeaningfulSidebarThread(makeThread({ id: "thr-attention", live: false }), {
        attentionThreadIds: attention,
      }),
      true,
    );
    assert.equal(
      isMeaningfulSidebarThread(
        makeThread({ id: "thr-open", live: false, transcript_available: false }),
        { activeThreadId: "thr-open", attentionThreadIds: attention },
      ),
      true,
    );
    // A disconnected external shell with no transcript and no attention is noise.
    assert.equal(
      isMeaningfulSidebarThread(
        makeThread({ kind: "external", live: false, transcript_available: false }),
        { attentionThreadIds: attention },
      ),
      false,
    );
  });

  it("treats remote live observed sessions identically to local ones for Zone 1 while keeping Zone 2 curated", () => {
    const attention = new Set<string>();
    const liveObserved = makeThread({
      id: "remote::node-mac::obs-1",
      remote_node_id: "node-mac",
      kind: "external",
      origin: "observed",
      live: true,
    });
    assert.equal(isMeaningfulSidebarThread(liveObserved, { attentionThreadIds: attention }), true);
    assert.equal(isCuratedWorkspaceThread(liveObserved), false);
    assert.equal(
      isThreadOnline(makeThread({ id: "remote::node-mac::off", remote_node_id: "node-mac", live: undefined })),
      false,
    );
    assert.equal(
      isCuratedWorkspaceThread(makeThread({ kind: "external", origin: "hook_mcp", live: false })),
      true,
    );
    assert.equal(
      isCuratedWorkspaceThread(
        makeThread({ kind: "external", origin: "observed", imported_at: "2026-12-26T10:00:00Z", live: false }),
      ),
      true,
    );
  });
});

describe("pickThreadForMachine", () => {
  const localProjects = [makeProject()];
  const remoteProjects = [makeProject({ id: 9, name: "remote-api", root_path: "/Users/dev/remote-api" })];

  it("returns null for a machine with no threads", () => {
    assert.equal(
      pickThreadForMachine({
        machineId: "node-empty",
        threads: [makeThread()],
        localHostname: HOSTNAME,
      }),
      null,
    );
  });

  it("prefers the remembered thread when it is still visible on that machine", () => {
    const remembered = makeThread({ id: "thr-old", name: "上次打开", live: false });
    const topRanked = makeThread({ id: "thr-hot", state: "running" });
    const picked = pickThreadForMachine({
      machineId: "local",
      threads: [topRanked, remembered],
      localHostname: HOSTNAME,
      preferredThreadId: "thr-old",
      localProjects,
      curatedProjectsOnly: true,
    });
    assert.equal(picked, "thr-old");
  });

  it("falls back to the top-ranked thread: locked > online > managed > most recent", () => {
    const offlineRecent = makeThread({
      id: "thr-recent",
      kind: "external",
      live: false,
      last_seen_at: "2026-12-22T10:00:00Z",
    });
    const onlineExternal = makeThread({
      id: "thr-online",
      kind: "external",
      live: true,
      last_seen_at: "2026-12-20T10:00:00Z",
    });
    const locked = makeThread({ id: "thr-locked", state: "waiting_approval", live: false });
    assert.equal(
      pickThreadForMachine({
        machineId: "local",
        threads: [offlineRecent, onlineExternal, locked],
        localHostname: HOSTNAME,
        localProjects,
        curatedProjectsOnly: true,
      }),
      "thr-locked",
    );
    assert.equal(
      pickThreadForMachine({
        machineId: "local",
        threads: [offlineRecent, onlineExternal],
        localHostname: HOSTNAME,
        localProjects,
        curatedProjectsOnly: true,
      }),
      "thr-online",
    );
  });

  it("never selects delegated workers or unimported remote observed sessions", () => {
    const delegated = makeThread({ id: "thr-worker", origin: "delegated", state: "running" });
    const observed = makeThread({
      id: "remote::node-mac::obs-1",
      remote_node_id: "node-mac",
      kind: "external",
      origin: "observed",
      workdir: "/Users/dev/remote-api",
    });
    const managed = makeThread({
      id: "remote::node-mac::m1",
      remote_node_id: "node-mac",
      kind: "managed",
      workdir: "/Users/dev/remote-api",
    });
    assert.equal(
      pickThreadForMachine({
        machineId: "node-mac",
        threads: [delegated, observed, managed],
        localHostname: HOSTNAME,
        remoteProjects,
        curatedProjectsOnly: true,
      }),
      "remote::node-mac::m1",
    );
    assert.equal(
      pickThreadForMachine({
        machineId: "node-mac",
        threads: [delegated, observed],
        localHostname: HOSTNAME,
        remoteProjects,
        curatedProjectsOnly: true,
      }),
      null,
    );
  });

  it("respects curated project visibility on local and remote machines", () => {
    // Local thread in an unregistered directory is hidden in curated mode.
    assert.equal(
      pickThreadForMachine({
        machineId: "local",
        threads: [makeThread({ workdir: "/tmp/unregistered", project_id: null })],
        localHostname: HOSTNAME,
        localProjects,
        curatedProjectsOnly: true,
      }),
      null,
    );
    // Passive offline local observed history waits in the archive modal.
    assert.equal(
      pickThreadForMachine({
        machineId: "local",
        threads: [
          makeThread({
            kind: "external",
            origin: "observed",
            live: false,
            state: "idle",
            imported_at: null,
          }),
        ],
        localHostname: HOSTNAME,
        localProjects,
        curatedProjectsOnly: true,
      }),
      null,
    );
    // Remote managed thread outside the node's registered projects is hidden…
    assert.equal(
      pickThreadForMachine({
        machineId: "node-mac",
        threads: [
          makeThread({
            id: "remote::node-mac::stray",
            remote_node_id: "node-mac",
            kind: "managed",
            workdir: "/Users/dev/stray-dir",
          }),
        ],
        localHostname: HOSTNAME,
        remoteProjects,
        curatedProjectsOnly: true,
      }),
      null,
    );
    // …but an explicitly imported remote session inside a registered project stays pickable.
    assert.equal(
      pickThreadForMachine({
        machineId: "node-mac",
        threads: [
          makeThread({
            id: "remote::node-mac::imp-1",
            remote_node_id: "node-mac",
            kind: "external",
            origin: "observed",
            imported_at: "2026-12-21T10:00:00Z",
            workdir: "/Users/dev/remote-api",
            live: false,
          }),
        ],
        localHostname: HOSTNAME,
        remoteProjects,
        curatedProjectsOnly: true,
      }),
      "remote::node-mac::imp-1",
    );
  });

  it("keeps remote threads visible while loading (undefined) and enforces empty state once loaded ([])", () => {
    const remoteManaged = makeThread({
      id: "remote::node-mac::m1",
      remote_node_id: "node-mac",
      kind: "managed",
      workdir: "/Users/dev/remote-api",
    });
    assert.equal(
      pickThreadForMachine({
        machineId: "node-mac",
        threads: [remoteManaged],
        localHostname: HOSTNAME,
        remoteProjects: undefined,
        curatedProjectsOnly: true,
      }),
      "remote::node-mac::m1",
    );
    assert.equal(
      pickThreadForMachine({
        machineId: "node-mac",
        threads: [remoteManaged],
        localHostname: HOSTNAME,
        remoteProjects: [],
        curatedProjectsOnly: true,
      }),
      null,
    );
  });

  it("an unimported remote observed session becomes pickable once it demands attention", () => {
    const thread = makeThread({
      id: "remote::node-mac::obs-2",
      remote_node_id: "node-mac",
      kind: "external",
      origin: "observed",
      workdir: "/Users/dev/remote-api",
      pending_approvals: 2,
    });
    assert.equal(
      isVisibleInMachineWorkspace(thread, {
        localHostname: HOSTNAME,
        remoteProjects,
        curatedProjectsOnly: true,
      }),
      true,
    );
    assert.equal(
      pickThreadForMachine({
        machineId: "node-mac",
        threads: [thread],
        localHostname: HOSTNAME,
        remoteProjects,
        curatedProjectsOnly: true,
      }),
      "remote::node-mac::obs-2",
    );
  });
});
