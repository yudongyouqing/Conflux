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

Exercises sustained SSE, polling, and write loops over an extended window to check heap growth, file descriptor stability, and latency drift.

### 5. Benchmark Harness Self-Tests

```sh
npm run test:perf:server
```

Verifies the measurement scripts and report schemas without requiring external services.
