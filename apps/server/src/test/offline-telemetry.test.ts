import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentThread } from "@conflux/shared";
import {
  getDiscoveredModelContextWindow,
  parseAcpSessionModels,
  recordDiscoveredRuntimeModels,
} from "../core/cli-probe.js";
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
    assert.equal(codexUsage.rate_limits?.[0].utilization, 42);

    // 3. AGY transcript: occupancy includes the cached conversation prefix,
    //    not just the fresh input delta.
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
          cache_creation_tokens: 3_000,
          output_tokens: 5_000,
        }),
      ].join("\n"),
    );
    const agyUsage = readOfflineContextUsage(
      makeThread({ runtime: "antigravity", transcript_path: agyPath }),
      { homeDir: root },
    );
    assert.ok(agyUsage);
    assert.equal(agyUsage.total_tokens, 208_000);
    assert.equal(agyUsage.context_window, 1_000_000);
    assert.equal(agyUsage.percent_used, 20.8);
    assert.equal(agyUsage.cache_read_tokens, 80_000);
    assert.equal(agyUsage.cache_creation_tokens, 3_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discovered context windows feed offline telemetry before the hardcoded defaults", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-offline-discovered-"));
  try {
    // An ACP session advertises per-model windows: the parser keeps them on the
    // discovered options without inventing numbers for rows that lack one.
    const parsed = parseAcpSessionModels({
      configOptions: [
        {
          id: "model",
          currentValue: "gemini-4-carbon",
          options: [
            { value: "gemini-4-carbon", name: "Carbon", contextWindow: 655_360 },
            { value: "gemini-4-neon", name: "Neon" },
          ],
        },
      ],
    })!;
    assert.deepEqual(
      parsed.modelOptions.map((o) => [o.id, o.context_window ?? null]),
      [
        ["gemini-4-carbon", 655_360],
        ["gemini-4-neon", null],
      ],
    );

    // recordDiscoveredRuntimeModels → getDiscoveredModelContextWindow: effort
    // suffixes resolve to the base id, unknown models and other runtimes do not.
    recordDiscoveredRuntimeModels("antigravity", ["gemini-4-carbon"], null, parsed.modelOptions, null);
    assert.equal(getDiscoveredModelContextWindow("antigravity", "gemini-4-carbon@high"), 655_360);
    assert.equal(getDiscoveredModelContextWindow("antigravity", "gemini-4-carbon"), 655_360);
    assert.equal(getDiscoveredModelContextWindow("antigravity", "gemini-4-neon"), null);
    assert.equal(getDiscoveredModelContextWindow("antigravity", "gemini-unknown"), null);
    assert.equal(getDiscoveredModelContextWindow("claude", "gemini-4-carbon"), null);
    assert.equal(getDiscoveredModelContextWindow("antigravity", null), null);

    // readOfflineContextUsage: the discovered window replaces the hardcoded
    // 1M default for that model, and an effort-suffixed thread.model matches too.
    const carbonPath = join(root, "agy-carbon.jsonl");
    writeFileSync(
      carbonPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-16T04:00:00Z",
        model: "gemini-4-carbon",
        input_tokens: 60_000,
        output_tokens: 5_360,
      }),
    );
    const carbonUsage = readOfflineContextUsage(
      makeThread({ runtime: "antigravity", transcript_path: carbonPath, model: "gemini-4-carbon@high" }),
      { homeDir: root },
    );
    assert.ok(carbonUsage);
    assert.equal(carbonUsage.context_window, 655_360);
    assert.equal(carbonUsage.percent_used, 10);

    // A model without a discovered window keeps the hardcoded default …
    const neonPath = join(root, "agy-neon.jsonl");
    writeFileSync(
      neonPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-16T04:00:00Z",
        model: "gemini-4-neon",
        input_tokens: 60_000,
        output_tokens: 5_360,
      }),
    );
    const neonUsage = readOfflineContextUsage(
      makeThread({ runtime: "antigravity", transcript_path: neonPath }),
      { homeDir: root },
    );
    assert.equal(neonUsage?.context_window, 1_000_000);

    // … while occupancy beyond a discovered window still escalates to 1M.
    const overflowPath = join(root, "agy-overflow.jsonl");
    writeFileSync(
      overflowPath,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-16T04:00:00Z",
        model: "gemini-4-carbon",
        input_tokens: 700_000,
        output_tokens: 5_360,
      }),
    );
    const overflow = readOfflineContextUsage(
      makeThread({ runtime: "antigravity", transcript_path: overflowPath }),
      { homeDir: root },
    );
    assert.equal(overflow?.context_window, 1_000_000);

    // An explicit 1M beta outranks the discovered window (the Claude parser is
    // the one that threads `sdk_config.betas` into the inference).
    const betaPath = join(root, "claude-beta.jsonl");
    writeFileSync(
      betaPath,
      JSON.stringify({
        type: "assistant",
        message: { model: "claude-test-carbon", usage: { input_tokens: 1000, output_tokens: 100 } },
      }),
    );
    recordDiscoveredRuntimeModels("claude", ["claude-test-carbon"], null, [
      { id: "claude-test-carbon", context_window: 400_000 },
    ]);
    const beta = readOfflineContextUsage(
      makeThread({
        runtime: "claude",
        transcript_path: betaPath,
        sdk_config: { betas: ["context-1m-2025-08-07"] } as AgentThread["sdk_config"],
      }),
      { homeDir: root },
    );
    assert.equal(beta?.context_window, 1_000_000);
    // Without the beta the same discovered window applies to the Claude path.
    const claudeDiscovered = readOfflineContextUsage(
      makeThread({ runtime: "claude", transcript_path: betaPath }),
      { homeDir: root },
    );
    assert.equal(claudeDiscovered?.context_window, 400_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex offline rate limits map reported window_minutes onto the semantic 5h/7d buckets", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-offline-codex-windows-"));
  try {
    const path = join(root, "codex.jsonl");
    writeFileSync(
      path,
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T01:00:00Z",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 80_000, output_tokens: 4_000, total_tokens: 84_000 },
            model_context_window: 260_000,
          },
          rate_limits: {
            primary: { used_percent: 42, resets_at: 1_800_000_000, window_minutes: 300 },
            secondary: { used_percent: 91.2, resets_at: 1_810_000_000, window_minutes: 10080 },
          },
        },
      }),
    );
    const usage = readOfflineContextUsage(
      makeThread({ runtime: "codex", transcript_path: path }),
      { homeDir: root },
    );
    assert.ok(usage);
    assert.deepEqual(
      usage.rate_limits?.map((r) => [
        r.rate_limit_type,
        r.status,
        r.utilization,
        r.window_duration_mins,
        r.label ?? null,
      ]),
      [
        ["five_hour", "allowed", 42, 300, null],
        ["seven_day", "allowed_warning", 91.2, 10080, null],
      ],
    );

    // Without a window length the slot-keyed names stay as they were.
    const legacyPath = join(root, "codex-legacy.jsonl");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T01:05:00Z",
        payload: {
          type: "token_count",
          info: null,
          rate_limits: { primary: { used_percent: 55 } },
        },
      }),
    );
    const legacy = readOfflineContextUsage(
      makeThread({ runtime: "codex", transcript_path: legacyPath }),
      { homeDir: root },
    );
    assert.equal(legacy?.rate_limits?.[0]?.rate_limit_type, "codex_primary");
    assert.equal(legacy?.rate_limits?.[0]?.window_duration_mins, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readOfflineContextUsage skips zero-usage placeholder rows in favor of the latest real usage row", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-offline-placeholder-"));
  try {
    // Claude: a trailing all-zero assistant row must not answer the query.
    const claudePath = join(root, "claude.jsonl");
    writeFileSync(
      claudePath,
      [
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-16T01:00:00Z",
          message: {
            model: "claude-opus-4-7",
            usage: { input_tokens: 1000, cache_read_input_tokens: 45_000, output_tokens: 500 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-16T01:01:00Z",
          message: {
            model: "claude-opus-4-7",
            usage: { input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 0 },
          },
        }),
      ].join("\n"),
    );
    const claudeUsage = readOfflineContextUsage(
      makeThread({ runtime: "claude", transcript_path: claudePath }),
      { homeDir: root },
    );
    assert.ok(claudeUsage);
    assert.equal(claudeUsage.total_tokens, 46_500);
    assert.equal(claudeUsage.updated_at, "2026-12-16T01:00:00Z");

    // AGY: a trailing zero planner row is skipped the same way; a real row
    // whose tokens live entirely in the cache still reports real occupancy.
    const agyPath = join(root, "agy.jsonl");
    writeFileSync(
      agyPath,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-16T02:00:00Z",
          model: "gemini-4-neon-high",
          input_tokens: 7_156,
          cache_read_tokens: 283_262,
          output_tokens: 1_901,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-16T02:01:00Z",
          model: "gemini-4-neon-high",
          input_tokens: 0,
          cache_read_tokens: 0,
          output_tokens: 0,
        }),
      ].join("\n"),
    );
    const agyUsage = readOfflineContextUsage(
      makeThread({ runtime: "antigravity", transcript_path: agyPath }),
      { homeDir: root },
    );
    assert.ok(agyUsage);
    assert.equal(agyUsage.total_tokens, 292_319, "the cached prefix dominates real occupancy");
    assert.equal(agyUsage.percent_used, 29.2);
    assert.equal(agyUsage.updated_at, "2026-12-16T02:00:00Z");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("readOfflineContextUsage never reports Codex cumulative total_token_usage as window occupancy", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-offline-codex-cumulative-"));
  try {
    // Newest token_count row lacks per-request usage: its freshest window /
    // cumulative / rate limits are kept, occupancy comes from the older row.
    const partialPath = join(root, "codex-partial.jsonl");
    writeFileSync(
      partialPath,
      [
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-16T01:00:00Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 80_000, output_tokens: 4_000, total_tokens: 84_000 },
              total_token_usage: { total_tokens: 100_000 },
              model_context_window: 260_000,
            },
          },
        }),
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-16T01:05:00Z",
          payload: {
            type: "token_count",
            info: {
              total_token_usage: { total_tokens: 950_000 },
              model_context_window: 260_000,
            },
            rate_limits: { primary: { used_percent: 55 } },
          },
        }),
      ].join("\n"),
    );
    const partialUsage = readOfflineContextUsage(
      makeThread({ runtime: "codex", transcript_path: partialPath }),
      { homeDir: root },
    );
    assert.ok(partialUsage);
    assert.equal(partialUsage.total_tokens, 84_000, "occupancy comes from the last row that has it");
    assert.equal(partialUsage.percent_used, 32.3);
    assert.equal(partialUsage.cumulative_tokens, 950_000, "the freshest running total wins");
    assert.equal(partialUsage.context_window, 260_000);
    assert.equal(partialUsage.rate_limits?.[0]?.utilization, 55);

    // No row ever carried per-request usage: report zero occupancy with the
    // session facts instead of a fake 250%+ cumulative reading.
    const cumulativeOnlyPath = join(root, "codex-cumulative-only.jsonl");
    writeFileSync(
      cumulativeOnlyPath,
      JSON.stringify({
        type: "event_msg",
        timestamp: "2026-12-16T01:10:00Z",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { total_tokens: 720_000 },
            model_context_window: 272_000,
          },
        },
      }),
    );
    const cumulativeOnly = readOfflineContextUsage(
      makeThread({ runtime: "codex", transcript_path: cumulativeOnlyPath }),
      { homeDir: root },
    );
    assert.ok(cumulativeOnly);
    assert.equal(cumulativeOnly.total_tokens, 0);
    assert.equal(cumulativeOnly.percent_used, null);
    assert.equal(cumulativeOnly.cumulative_tokens, 720_000);
    assert.equal(cumulativeOnly.context_window, 272_000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Codex offline usage takes rate limits and timestamp from the newest row, even when it lacks info", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-offline-codex-freshness-"));
  try {
    const path = join(root, "codex.jsonl");
    writeFileSync(
      path,
      [
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-16T01:00:00Z",
          payload: {
            type: "token_count",
            info: {
              last_token_usage: { input_tokens: 80_000, output_tokens: 4_000, total_tokens: 84_000 },
              total_token_usage: { total_tokens: 100_000 },
              model_context_window: 260_000,
            },
            rate_limits: { primary: { used_percent: 42 } },
          },
        }),
        // Newest row has no info object at all, yet carries fresher rate limits.
        JSON.stringify({
          type: "event_msg",
          timestamp: "2026-12-16T01:05:00Z",
          payload: {
            type: "token_count",
            info: null,
            rate_limits: { primary: { used_percent: 55 }, secondary: { used_percent: 70 } },
          },
        }),
      ].join("\n"),
    );
    const usage = readOfflineContextUsage(
      makeThread({ runtime: "codex", transcript_path: path }),
      { homeDir: root },
    );
    assert.ok(usage);
    assert.equal(usage.total_tokens, 84_000, "occupancy comes from the older row that has it");
    assert.equal(usage.percent_used, 32.3);
    assert.equal(usage.cumulative_tokens, 100_000);
    assert.deepEqual(
      usage.rate_limits?.map((r) => [r.rate_limit_type, r.utilization]),
      [
        ["codex_primary", 55],
        ["codex_secondary", 70],
      ],
      "the newest row's rate limits win over the occupancy row's older ones",
    );
    assert.equal(usage.updated_at, "2026-12-16T01:05:00Z", "the newest row's timestamp wins");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Claude offline usage attaches persisted rate_limit_event rows around the occupancy row", () => {
  const root = mkdtempSync(join(tmpdir(), "conflux-offline-claude-limits-"));
  try {
    const path = join(root, "claude.jsonl");
    writeFileSync(
      path,
      [
        // Stale five_hour reading: a fresher row must win for the same bucket.
        JSON.stringify({
          type: "rate_limit_event",
          timestamp: "2026-12-16T00:30:00Z",
          rate_limit_info: { status: "allowed", rateLimitType: "five_hour", utilization: 10 },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-16T01:00:00Z",
          message: {
            model: "claude-opus-4-7",
            usage: { input_tokens: 1000, cache_read_input_tokens: 45_000, output_tokens: 1000 },
          },
        }),
        // Limit rows without usage counters can sit older than the final usage
        // row; the scan still picks them up as the latest known state.
        JSON.stringify({
          type: "rate_limit_event",
          timestamp: "2026-12-16T00:55:00Z",
          rate_limit_info: {
            status: "allowed",
            rateLimitType: "five_hour",
            utilization: 0.42,
            resetsAt: 1_800_000_000,
          },
        }),
        // Inlined payload shape on the event row itself is tolerated too.
        JSON.stringify({
          type: "rate_limit_event",
          timestamp: "2026-12-16T00:56:00Z",
          status: "allowed_warning",
          rateLimitType: "seven_day",
          utilization: 85,
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-12-16T01:02:00Z",
          message: {
            model: "claude-opus-4-7",
            usage: { input_tokens: 2000, cache_read_input_tokens: 60_000, output_tokens: 1200 },
          },
        }),
      ].join("\n"),
    );
    const usage = readOfflineContextUsage(
      makeThread({ runtime: "claude", transcript_path: path }),
      { homeDir: root },
    );
    assert.ok(usage);
    assert.equal(usage.total_tokens, 63_200);
    assert.deepEqual(
      usage.rate_limits?.map((r) => [r.rate_limit_type, r.status, r.utilization, r.resets_at]),
      [
        ["seven_day", "allowed_warning", 85, null],
        ["five_hour", "allowed", 42, 1_800_000_000_000],
      ],
      "freshest row per bucket wins; fraction utilization scales, epoch seconds normalize",
    );

    // Transcripts without any persisted limit rows keep the payload lean.
    const barePath = join(root, "claude-bare.jsonl");
    writeFileSync(
      barePath,
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-12-16T01:00:00Z",
        message: {
          model: "claude-opus-4-7",
          usage: { input_tokens: 1000, cache_read_input_tokens: 45_000, output_tokens: 1000 },
        },
      }),
    );
    const bare = readOfflineContextUsage(
      makeThread({ runtime: "claude", transcript_path: barePath }),
      { homeDir: root },
    );
    assert.ok(bare);
    assert.equal(bare.rate_limits, undefined);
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

    // 3. AGY mcp_config.json (plus Antigravity's canonical global config under ~/.gemini/config/)
    mkdirSync(join(root, ".gemini", "antigravity"), { recursive: true });
    writeFileSync(
      join(root, ".gemini", "antigravity", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          notion: { url: "https://mcp.notion.so", headers: { Authorization: "Bearer topsecret" } },
        },
      }),
    );
    mkdirSync(join(root, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(root, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["-y", "mcp-github"] },
        },
      }),
    );
    const agyServers = readOfflineMcpServers(
      makeThread({ runtime: "antigravity", workdir }),
      { homeDir: root },
    );
    assert.deepEqual(
      agyServers.map((s) => [s.name, s.status, s.scope, s.source]),
      [
        ["github", "configured", "user", "stdio"],
        ["notion", "configured", "user", "http"],
      ],
    );
    assert.equal(JSON.stringify(agyServers).includes("topsecret"), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
