"use strict";

/**
 * Deterministic Mica CLI shim for bridge tests.
 *
 * Emulates the control-channel contract (list/new-tab/new-window/split/focus/
 * send/read/badge/watch) so that independent exec invocations behave like one
 * running Mica instance. State lives next to MICA_SHIM_STATE:
 * - <state>.json        panes + watcher registry. Written through an
 *                       exclusive lock file + atomic rename: concurrent shim
 *                       processes (open/split vs watch announce vs the test's
 *                       own mutations) used to tear and clobber each other's
 *                       whole-file writes, surfacing as phantom bad_target
 *                       errors under CI load.
 * - <state>.<log>.ndjson append-only records (opens/focuses/sent/badges/events)
 *
 * Append-only single-line writes don't clobber each other, so logs need no
 * locking; only the JSON state file is read-modify-write and thus locked.
 *
 * When required as a module (instead of run as a CLI) the lock/atomic helpers
 * are exported so tests mutate the same state through the same discipline.
 */

const fs = require("node:fs");
const path = require("node:path");

const STATE_PATH = process.env.MICA_SHIM_STATE || "";

const logFile = (name) => `${STATE_PATH}.${name}.ndjson`;

function appendLog(name, record) {
  fs.mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  fs.appendFileSync(logFile(name), JSON.stringify(record) + "\n");
}

function readLog(name) {
  try {
    return fs
      .readFileSync(logFile(name), "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function argValue(flag) {
  const prefix = `--${flag}=`;
  for (const a of process.argv) {
    if (a.startsWith(prefix)) return a.slice(prefix.length);
  }
  const idx = process.argv.indexOf(`--${flag}`);
  if (idx >= 0 && idx + 1 < process.argv.length) return process.argv[idx + 1];
  return null;
}

function hasFlag(flag) {
  return process.argv.includes(`--${flag}`);
}

function textAfterSeparator() {
  const idx = process.argv.indexOf("--");
  if (idx < 0) return null;
  return process.argv.slice(idx + 1).join(" ");
}

// ---------------------------------------------------------------------------
// Locked + atomic state file access, shared by every writer process.
// ---------------------------------------------------------------------------

const LOCK_TIMEOUT_MS = 2_000;
const RETRY_SLEEP_MS = 4;

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Run `fn` while holding the exclusive state lock (O_EXCL sentinel file).
 * A crashed holder degrades to lock-free execution after the bounded wait —
 * the old racy behavior, never a deadlock.
 */
function withStateLock(statePath, run) {
  const lockPath = `${statePath}.lock`;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      fs.openSync(lockPath, "wx");
      break; // acquired
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() >= deadline) return run(); // stale lock: degrade, don't hang
      sleepSync(RETRY_SLEEP_MS);
    }
  }
  try {
    return run();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // already gone
    }
  }
}

/**
 * Atomic whole-file replace: write a fresh temp file, then rename over the
 * target. Windows rename onto a file another process is reading can fail
 * transiently (sharing violation) — bounded retry covers that window.
 */
function saveStateAtomic(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}`;
  const payload = JSON.stringify(state, null, 2);
  const deadline = Date.now() + 500;
  for (;;) {
    fs.writeFileSync(tmp, payload);
    try {
      fs.renameSync(tmp, statePath);
      return;
    } catch (err) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // best effort
      }
      if (Date.now() >= deadline || !["EPERM", "EACCES", "EBUSY", "EAGAIN"].includes(err.code)) {
        throw err;
      }
      sleepSync(RETRY_SLEEP_MS);
    }
  }
}

/** Read with a short bounded retry for transient mid-replace moments. */
function loadStateRetrying(statePath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return JSON.parse(fs.readFileSync(statePath, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") lastErr = err;
      sleepSync(RETRY_SLEEP_MS);
    }
  }
  if (lastErr) {
    // Torn reads should be impossible with atomic replaces; surface rather
    // than silently treating corrupt state as "no instance".
    throw lastErr;
  }
  return null;
}

function loadState() {
  if (!STATE_PATH) return null;
  return loadStateRetrying(STATE_PATH);
}

function saveState(state) {
  saveStateAtomic(STATE_PATH, state);
}

function fail(msg) {
  process.stderr.write(msg + "\n");
  process.exit(1);
}

function nextPaneId(panes) {
  return panes.reduce((max, p) => Math.max(max, p.pane_id), 0) + 1;
}

function makePane(panes, paneId, cwd) {
  return {
    window_id: 1,
    tab_index: panes.length,
    pane_id: paneId,
    pid: null,
    cwd: cwd,
    title: `mica-shim-${paneId}`,
    is_active: true,
    is_focused: true,
    is_quick_terminal: false,
    prompt_state: "idle",
    last_exit_code: null,
    badge: null,
  };
}

function collectEnv() {
  const env = {};
  for (let i = 0; i < process.argv.length; i++) {
    if (process.argv[i] === "--env" && i + 1 < process.argv.length) {
      const [k, ...rest] = process.argv[i + 1].split("=");
      if (k === "MICA_PANE_ID") fail("MICA_PANE_ID cannot be overridden");
      env[k] = rest.join("=");
      i++;
    }
  }
  return env;
}

const command = process.argv[2];

if (require.main === module) {
  // Optional wedged-control-channel simulation for timeout regression tests:
  // hold silence until the caller's exec timeout kills us.
  if ((process.env.MICA_SHIM_HANG || "").split(",").filter(Boolean).includes(command)) {
    setInterval(() => {}, 60_000);
  } else {
    runCommand(command);
  }
}

function runCommand(command) {
  switch (command) {
    case "list": {
      const state = loadState();
      if (!state) process.exit(1); // no running instance, per contract
      process.stdout.write(JSON.stringify(state.panes) + "\n");
      break;
    }

    case "new-tab":
    case "new-window":
    case "split": {
      const isSplit = command === "split";
      const cwd = argValue("cwd") || process.cwd();
      const cmdArg = argValue("command");
      const env = collectEnv();
      const direction = isSplit ? argValue("direction") || "right" : null;
      const target = isSplit && argValue("target") != null ? Number(argValue("target")) : null;
      // Load-and-save inside the lock: pane creation is read-modify-write,
      // and concurrent open/split/watch-announce must not lose updates.
      const locked = withStateLock(STATE_PATH, () => {
        let state = loadStateRetrying(STATE_PATH);
        if (!state) {
          // Only whole-tab/whole-window opens cold-start a "GUI"; split
          // anchors to a live instance and fails without one, per contract.
          if (isSplit) return { error: "no_instance: mica split requires a running instance" };
          state = { panes: [], watchers: [] };
        }
        if (target != null && !state.panes.find((p) => p.pane_id === target)) {
          return { error: "bad_target: pane not found" };
        }
        const paneId = nextPaneId(state.panes);
        const pane = makePane(state.panes, paneId, cwd);
        state.panes.push(pane);
        saveState(state);
        return { paneId, pane };
      });
      if (locked.error) fail(locked.error);
      appendLog("opens", {
        mode: command,
        ...(isSplit ? { direction, target } : {}),
        cwd,
        command: cmdArg,
        env,
      });
      appendLog("events", {
        type: "pane_created",
        window_id: locked.pane.window_id,
        tab_index: locked.pane.tab_index,
        pane_id: locked.paneId,
        pid: null,
        cwd,
      });
      process.stdout.write(JSON.stringify(locked.pane) + "\n");
      break;
    }

    case "close": {
      const paneId = argValue("pane") != null ? Number(argValue("pane")) : null;
      const tabIndex = argValue("tab") != null ? Number(argValue("tab")) : null;
      if (paneId == null && !Number.isFinite(tabIndex)) fail("close requires --pane or --tab");
      // Read-modify-write under the shared lock; panes of one tab share
      // tab_index, so --tab closes them all (mirrors the real close_tab).
      const removedIds = withStateLock(STATE_PATH, () => {
        const state = loadStateRetrying(STATE_PATH);
        if (!state) return [];
        const kept = state.panes.filter((p) =>
          paneId != null ? p.pane_id !== paneId : p.tab_index !== tabIndex,
        );
        const gone = state.panes.filter((p) => !kept.includes(p)).map((p) => p.pane_id);
        if (gone.length > 0) {
          state.panes = kept;
          saveState(state);
        }
        return gone;
      });
      appendLog("closes", { pane_id: paneId, tab: tabIndex, closed: removedIds });
      for (const id of removedIds) {
        appendLog("events", { type: "pane_closed", pane_id: id });
      }
      break;
    }

    case "title": {
      const state = loadState();
      const paneId = Number(argValue("pane"));
      const pane = state?.panes.find((p) => p.pane_id === paneId);
      if (!pane) fail("bad_target: pane not found");
      const set = argValue("set");
      const clear = hasFlag("clear");
      if (set == null && !clear) fail("title requires --set or --clear");
      const title = clear ? pane.title : set;
      appendLog("titles", { pane_id: paneId, clear, title });
      process.stdout.write(JSON.stringify({ title, tab_index: pane.tab_index }) + String.fromCharCode(10));
      break;
    }

    case "focus": {
      const state = loadState();
      const paneId = Number(argValue("pane"));
      if (!state?.panes.find((p) => p.pane_id === paneId)) fail("bad_target: pane not found");
      appendLog("focuses", { pane_id: paneId });
      break;
    }

    case "send": {
      const state = loadState();
      const paneId = Number(argValue("pane"));
      const text = textAfterSeparator();
      if (text == null) fail("send requires text after --");
      if (!state?.panes.find((p) => p.pane_id === paneId)) fail("bad_target: pane not found");
      appendLog("sent", { pane_id: paneId, text, literal: hasFlag("literal") });
      break;
    }

    case "read": {
      const state = loadState();
      const paneId = Number(argValue("pane"));
      const pane = state?.panes.find((p) => p.pane_id === paneId);
      if (!pane) fail("bad_target: pane not found");
      const lastSent = [...readLog("sent")].reverse().find((s) => s.pane_id === paneId);
      const lines = Number(argValue("lines") || 0);
      const body = [
        `shim@host:${pane.cwd ?? ""}$ ${lastSent ? lastSent.text : ""}`,
        `simulated screen for pane #${paneId}${hasFlag("scrollback") ? " (scrollback)" : ""}`,
      ].join("\n");
      process.stdout.write(
        JSON.stringify({
          pane_id: paneId,
          cols: 120,
          rows: 30,
          text: body + (lines > 0 ? `\n(lines=${lines})` : ""),
          truncated: false,
        }) + "\n",
      );
      break;
    }

    case "badge": {
      const state = loadState();
      const paneId = Number(argValue("pane"));
      const stateName = argValue("state");
      const text = argValue("text");
      const sticky = hasFlag("sticky");
      if (!state?.panes.find((p) => p.pane_id === paneId)) fail("bad_target: pane not found");
      const badge = { state: stateName, text: text ?? null, sticky };
      appendLog("badges", { pane_id: paneId, ...badge });
      appendLog("events", { type: "badge_changed", pane_id: paneId, badge });
      break;
    }

    case "watch": {
      // Single NDJSON stream over the append-only event log; starts AFTER
      // existing history (only future events, like the real watcher).
      // Liveness is announced through a dedicated beat file so tests can wait
      // for a freshly spawned watcher without racing killed predecessors.
      const beatPath = `${STATE_PATH}.beat`;
      let cursor = readLog("events").length;
      let announced = false;
      const tick = () => {
        const state = loadState();
        if (!state) {
          // Instance gone after we were attached: exit quietly per contract.
          if (announced) process.exit(0);
          setTimeout(tick, 30);
          return;
        }
        if (!announced) {
          withStateLock(STATE_PATH, () => {
            const fresh = loadState();
            if (!fresh) return;
            fresh.watchers = fresh.watchers || [];
            fresh.watchers.push({ pid: process.pid, at: Date.now() });
            saveState(fresh);
          });
          announced = true;
        }
        const events = readLog("events");
        for (; cursor < events.length; cursor++) {
          process.stdout.write(JSON.stringify(events[cursor]) + "\n");
        }
        try {
          fs.writeFileSync(beatPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
        } catch {
          /* beat is best-effort */
        }
        setTimeout(tick, 30);
      };
      tick();
      break;
    }

    default:
      fail(`unknown or missing command: ${command ?? ""}`);
  }
}

module.exports = { withStateLock, saveStateAtomic, loadStateRetrying };
