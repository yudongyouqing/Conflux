# Performance Baseline

Conflux measures server, SQLite, and browser performance locally without sending telemetry off the machine.

## Runtime Instrumentation

- **Server HTTP**: Pino logs one `http request completed` entry per request (`method`, `url`, `statusCode`, `durationMs`). Redirect logs via `CONFLUX_LOG_FILE` to compare releases locally.
- **Browser graph view**: Emits `[conflux:perf] graph build` with node count, edge count, and build duration when graph state updates.

## Running Benchmarks Locally

### 1. Browser & Graph Render (`perf:web`)

```sh
npm run perf:web
```

Builds the production web bundle, serves it on an ephemeral loopback port, and measures headless browser readiness, zoom responsiveness, and main-thread long tasks across 25 / 100 / 300-node fixtures (chains, trees, disconnected graphs). Set `PERF_SAMPLES` (>= 3) to adjust sample count. Raw JSON output is written to `test-results/performance/browser.json` and retained as a CI artifact in `browser-performance`.

### 2. Server HTTP & SQLite (`perf:server`)

```sh
npm run perf:server
```

Seeds isolated SQLite fixtures (`small`, `medium`, `large`) and benchmarks workspace tree loading, thread detail/events queries, incremental polling, and write throughput. Raw output is written to `test-results/performance/server-database.json` and retained as a CI artifact in `server-performance`.

### 3. Cross-Process SQLite Contention (`perf:contention`)

```sh
npm run perf:contention
```

Runs concurrent server + MCP/worker processes against a shared SQLite WAL database to measure `SQLITE_BUSY` retry behavior and tail latency under contention.

### 4. Long-Running Soak (`perf:soak`)

```sh
npm run perf:soak
```

Exercises sustained HTTP polling and paced write loops over an extended window to check heap growth, file descriptor stability, and latency drift. (SSE subscription behavior is not exercised here — the event-storm benchmark below covers it.)

### 5. Multi-Agent Event Storm & FTS Retrieval (`perf:storm`)

```sh
npm run perf:storm
```

Drives a reproducible multi-agent event storm against the in-process event bus, SQLite FTS index, and write paths. Phases:

- **FTS retrieval**: trigram external-content FTS5 latency for ≥3-char CJK phrases, English phrases, and 1–2-char CJK LIKE fallback, over a seeded corpus; asserts via `EXPLAIN QUERY PLAN` that ranked search rides the FTS5 incremental top-k (`ORDER BY rank`) with no `USE TEMP B-TREE FOR ORDER BY`.
- **Event storm**: concurrent event publish burst with multiple SSE subscribers; verifies one serialization per publish (frame broadcast), counts events/sec, and confirms `transcript.delta` frames stay transient (live subscribers receive full payloads, the replay ring buffer retains none).
- **Batched writes**: deferred (single shared transaction per ~35ms window) vs immediate `thread_events` inserts, with durability checks after `closeDb`.

Raw output is written to `test-results/performance/event-storm.json`. Tune with `PERF_STORM_EVENTS`, `PERF_STORM_SUBSCRIBERS`, `PERF_STORM_FTS_THREADS`, `PERF_STORM_FTS_ENTRIES`, and `PERF_STORM_FTS_SAMPLES`.

### 6. Benchmark Harness Self-Tests

```sh
npm run test:perf:server
```

Verifies the measurement scripts (including the event-storm script) and report schemas without requiring external services.
