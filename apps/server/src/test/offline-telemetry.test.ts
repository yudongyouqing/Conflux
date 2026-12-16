import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentThread } from "@conflux/shared";
import {
  readOfflineContextUsage,
  readOfflineMcpServers,
} from "../core/threads/offline-telemetry.js";

function makeThread(overrides: Partial<AgentThread> = {}): AgentThread {
  return {
    id: "thr-offline",
    project_id: 1,
    name: "offline-test",
    kind: "external",
    origin: "observed",
    runtime: "claude",
    state: "idle",
    approval_mode: "ask",
    incoming_call_mode: "auto",
    host: "localhost",
    workdir: "/tmp/demo",
    worktree_path: null,
    worktree_branch: null,
    base_branch: null,
    model: null,
    instructions: null,
    extra_env: null,
    provider_thread_id: null,
    active_turn_id: null,
    pid: null,
    parent_thread_id: null,
    last_synced_context_id: 0,
    last_seen_at: "2026-12-16T00:00:00Z",
    created_at: "2026-12-16T00:00:00Z",
    updated_at: "2026-12-16T00:00:00Z",
    live: false,
    ...overrides,
  };
}

test("readOfflineContextUsage parses Claude, Codex, and AGY transcripts without a live subprocess", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-offline-usage-"));
  try {
    // 1. Claude transcript
    const claudePath = join(root, "claude.jsonl");
    writeFileSync(
      claudePath,
      [
        JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-16T01:00:00Z",
          message: {
            model: "claude-opus-4-7",
            usage: {
              input_tokens: 1000,
              cache_read_input_tokens: 45_000,
              cache_creation_input_tokens: 3000,
              output_tokens: 1000,
            },
          },
        }),
      ].join("\n"),
    );
    const claudeUsage = readOfflineContextUsage(
      makeThread({ runtime: "claude", transcript_path: claudePath }),
      { homeDir: root },
    );
    assert.ok(claudeUsage);
    assert.equal(claudeUsage.total_tokens, 50_000);
    assert.equal(claudeUsage.context_window, 200_000);
    assert.equal(claudeUsage.percent_used, 25);
    assert.equal(claudeUsage.model, "claude-opus-4-7");

    // 1b. Claude 1M context window inferred when observed tokens exceed 200K
    const claude1mPath = join(root, "claude-1m.jsonl");
    writeFileSync(
      claude1mPath,
      JSON.stringify({
        type: "assistant",
        message: {
          model: "glm-5.4",
          usage: { input_tokens: 1000, cache_read_input_tokens: 790_000, output_tokens: 1604 },
        },
      }),
    );
    const claude1mUsage = readOfflineContextUsage(
      makeThread({ runtime: "claude", transcript_path: claude1mPath }),
      { homeDir: root },
    );
    assert.ok(claude1mUsage);
    assert.equal(claude1mUsage.context_window, 1_000_000);
    assert.equal(claude1mUsage.percent_used, 79.3);

    // 2. Codex transcript (with context window + rate limits)
    const codexPath = join(root, "codex.jsonl");
    writeFileSync(
      codexPath,
      [
        JSON.stringify({ type: "turn_context", payload: { model: "gpt-5.4" } }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-16T02:00:00Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: {
                input_tokens: 80_000,
                cached_input_tokens: 20_000,
                output_tokens: 4_000,
                total_tokens: 104_000,
              },
              total_token_usage: { total_tokens: 210_000 },
              model_context_window: 260_000,
            },
            rate_limits: {
              primary: { used_percent: 42, resets_at: 1_800_000_000 },
            },
          },
        }),
      ].join("\n"),
    );
    const codexUsage = readOfflineContextUsage(
      makeThread({ runtime: "codex", transcript_path: codexPath }),
      { homeDir: root },
    );
    assert.ok(codexUsage);
    assert.equal(codexUsage.total_tokens, 104_000);
    assert.equal(codexUsage.context_window, 260_000);
    assert.equal(codexUsage.percent_used, 40);
    assert.equal(codexUsage.cumulative_tokens, 210_000);
    assert.equal(codexUsage.rate_limits?.[0].rate_limit_type, "codex_primary");
    assert.equal(codexUsage.rate_limits?.[0].utilization, 0.42);

    // 3. AGY transcript
    const agyPath = join(root, "agy.jsonl");
    writeFileSync(
      agyPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-16T03:00:00Z",
          model: "gemini-4-neon-high",
          input_tokens: 120_000,
          cache_read_tokens: 80_000,
          output_tokens: 5_000,
        }),
      ].join("\n"),
    );
    const agyUsage = readOfflineContextUsage(
      makeThread({ runtime: "antigravity", transcript_path: agyPath }),
      { homeDir: root },
    );
    assert.ok(agyUsage);
    assert.equal(agyUsage.total_tokens, 125_000);
    assert.equal(agyUsage.context_window, 1_000_000);
    assert.equal(agyUsage.percent_used, 12.5);
    assert.equal(agyUsage.cache_read_tokens, 80_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readOfflineMcpServers reads Claude, Codex, and AGY local configs without leaking secrets", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-offline-mcp-"));
  const workdir = join(root, "repo");
  mkdirSync(workdir, { recursive: true });
  try {
    // 1. Claude global + project + disabled
    writeFileSync(
      join(root, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["-y", "mcp-github"], env: { GITHUB_TOKEN: "ghp_secret" } },
          legacy: { url: "https://example.com/mcp", headers: { Authorization: "Bearer secret" } },
        },
      }),
    );
    writeFileSync(
      join(workdir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          localdb: { command: "node", args: ["db.js"] },
        },
      }),
    );
    mkdirSync(join(workdir, ".claude"), { recursive: true });
    writeFileSync(
      join(workdir, ".claude", "settings.json"),
      JSON.stringify({ disabledMcpjsonServers: ["legacy"] }),
    );
    const claudeServers = readOfflineMcpServers(
      makeThread({ runtime: "claude", workdir }),
      { homeDir: root },
    );
    assert.deepEqual(
      claudeServers.map((s) => [s.name, s.status, s.scope, s.source]),
      [
        ["github", "configured", "user", "stdio"],
        ["legacy", "disabled", "user", "http"],
        ["localdb", "configured", "project", "stdio"],
      ],
    );
    assert.equal(JSON.stringify(claudeServers).includes("secret"), false, "never leak env/headers");

    // 2. Codex config.toml
    mkdirSync(join(root, ".codex"), { recursive: true });
    writeFileSync(
      join(root, ".codex", "config.toml"),
      [
        "[mcp_servers.docs]",
        'url = "https://docs.example.com/mcp"',
        "",
        "[mcp_servers.off_srv]",
        'command = "npx"',
        "enabled = false",
      ].join("\n"),
    );
    const codexServers = readOfflineMcpServers(
      makeThread({ runtime: "codex", workdir }),
      { homeDir: root },
    );
    assert.deepEqual(
      codexServers.map((s) => [s.name, s.status, s.scope, s.source]),
      [
        ["docs", "configured", "user", "http"],
        ["off_srv", "disabled", "user", "stdio"],
      ],
    );

    // 3. AGY mcp_config.json
    mkdirSync(join(root, ".gemini", "antigravity"), { recursive: true });
    writeFileSync(
      join(root, ".gemini", "antigravity", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          notion: { url: "https://mcp.notion.so", headers: { Authorization: "Bearer topsecret" } },
        },
      }),
    );
    const agyServers = readOfflineMcpServers(
      makeThread({ runtime: "antigravity", workdir }),
      { homeDir: root },
    );
    assert.deepEqual(
      agyServers.map((s) => [s.name, s.status, s.scope, s.source]),
      [["notion", "configured", "user", "http"]],
    );
    assert.equal(JSON.stringify(agyServers).includes("topsecret"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
