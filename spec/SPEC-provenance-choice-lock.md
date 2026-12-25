# Spec: Session Provenance & Choice-Waiting Lock (`provenance-choice-lock`) — V1

- **Module id**: `provenance-choice-lock`
- **Tracked Issue**: #406
- **Capability Map**: [spec/capability-map.md](./capability-map.md)
- **Status**: Proposed (awaiting review)

## Objective

Give Conflux users instant visibility into **which client** owns every discovered external session (`CLI` vs `App` vs `IDE` vs `SDK`) and guarantee that Conflux **never silently unlocks** an external session while it is paused waiting for the user to answer an interactive choice prompt (`AskUserQuestion`, `request_user_input`, `ask_question`).

User stories:
1. As a developer running Codex Desktop App, Codex CLI, Claude Code, and Antigravity IDE/CLI side-by-side, I can tell at a glance in the Live Inbox and Project Tree whether each session came from `CLI`, `App`, `IDE`, or `SDK`.
2. When an external agent asks me a multiple-choice question and I take 5–15 minutes to think before clicking in the original app/terminal, Conflux keeps the session locked with status `等待选择` instead of expiring the lock after 2–5 minutes.
3. When I open that locked external session in Conflux, I see the question and numbered options rendered as a readable card (not buried inside a collapsed JSON tool block), along with a clear banner explaining that it is waiting for my choice and a Worktree-fork escape hatch.

## Tech Stack

- Monorepo: TypeScript 5.x, Node.js 22 (`node:test`), SQLite (`better-sqlite3`), React 18 + Tailwind CSS semantic tokens + TanStack Query.
- Shared types: `packages/shared/src/index.ts` (`@conflux/shared`).
- Discovery scanners: `apps/server/src/core/discovery/` (`types.ts`, `claude-scanner.ts`, `codex-scanner.ts`, `agy-scanner.ts`).
- Web UI: `apps/web/src/components/` (`brand-icons.tsx`, `WorkspaceSidebar.tsx`, `AgentWorkbench.tsx`).

## Commands

- Build shared: `node ./node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json`
- Build server: `node ./node_modules/typescript/bin/tsc -p apps/server/tsconfig.json`
- Typecheck web: `node ./node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit`
- Build web: `npm run build -w apps/web` (or `node ../../node_modules/vite/bin/vite.js build` from `apps/web`)
- Server scanner tests: `node --test apps/server/dist/test/discovery-scanners.test.js`
- Full server tests: `npm test -w apps/server`
- Full web UI tests: `npm test -w apps/web`
- Static gates: `npm run lint && npm run check:tokens && npm run check:invariants && npm run check:secrets`
- Process E2E (serial): `npm run test:process-e2e -w apps/server`

## Project Structure

- `packages/shared/src/index.ts` — Add `"waiting_user_input"` to `SessionLockReason`.
- `apps/server/src/core/discovery/types.ts` — Shared `isUserInputToolName`, `WAITING_INPUT_NO_PID_TIMEOUT_MS` (60 min), and `resolveScanLock` support for `waitingUserInput`.
- `apps/server/src/core/discovery/claude-scanner.ts` — Extract `source_variant` (`claude-cli` / `claude-app` / `claude-ide` / `claude-sdk`) from `~/.claude/sessions/*.json` & JSONL `entrypoint`; detect pending `AskUserQuestion` in tail records.
- `apps/server/src/core/discovery/codex-scanner.ts` — Extract `source_variant` (`codex-app` / `codex-ide` / `codex-cli` / `conflux`) from `session_meta.payload.originator` / `source`; detect pending `request_user_input` / `elicitation_request` (immune to trailing `agent_message`); evaluate lock after PID matching.
- `apps/server/src/core/discovery/agy-scanner.ts` — Detect pending `ask_question` / `WAITING_FOR_USER` on `PLANNER_RESPONSE` and bypass `STALE_LOCK_TIMEOUT_MS` while presence lock is held.
- `apps/web/src/components/brand-icons.tsx` — Extend `runtimeDisplayLabel` and export `sourceVariantTag`.
- `apps/web/src/components/WorkspaceSidebar.tsx` — Render `CLI`/`App`/`IDE`/`SDK` badges and `等待选择` lock status in Inbox and Project Tree.
- `apps/web/src/components/AgentWorkbench.tsx` — Render `waiting_user_input` lock banner copy and `TranscriptChoiceCard` for external interactive choice tool calls.
- `apps/server/src/test/discovery-scanners.test.ts` — Scanner unit tests for provenance & choice-waiting lock lifecycle.
- `apps/web/test/discovery-ui.test.ts` — UI tests for provenance badges, `等待选择` status, lock banner, and `TranscriptChoiceCard`.

## Code Style & Interface Contracts

Verified local runtime metadata mappings:

```ts
// Codex session_meta.payload.{originator, source} -> source_variant
// "Codex Desktop"            -> "codex-app"
// "codex-tui" / "codex_exec" -> "codex-cli"
// "codex_vscode" / "vscode"  -> "codex-ide"
// "conflux"                  -> "conflux"

// Claude sessions/*.json & transcript entrypoint -> source_variant
// "claude-desktop"           -> "claude-app"
// "vscode" / "ide"           -> "claude-ide"
// "sdk-cli"                  -> "claude-sdk"
// "cli" (default)            -> "claude-cli"

// Interactive choice tool names (case-insensitive, stripping optional `ns:` prefix):
// AskUserQuestion, ask_user_question, ask_user, ask_question,
// request_user_input, requestUserInput
```

Locking contract:
- **Claude & Antigravity**: When `waitingUserInput === true` and `pidAlive` (or live presence lock) is true, lock stays engaged with `reason: "waiting_user_input"` regardless of `STALE_LOCK_TIMEOUT_MS`, capped at `WAITING_INPUT_PID_TIMEOUT_MS` (12h) — PID liveness is not identity, and after a CLI crash the OS may reuse the PID for an unrelated long-lived process. Antigravity opaque presence locks (no PID, no exclusive OS handle) use the shorter `WAITING_INPUT_NO_PID_TIMEOUT_MS` (60 min) cap, while an exclusively OS-locked file (EBUSY) is self-expiring hard liveness proof and never ages out. When the user answers (`tool_result` + closed turn) or the process exits (`pidAlive === false`), lock releases immediately.
- **Codex**:
  - Live matched CLI process (`pid !== null`) + `waitingUserInput`: stays locked indefinitely with `reason: "waiting_user_input"`.
  - Desktop App / IDE without a matched CLI PID (`pid === null`) + `waitingUserInput`: stays locked up to `WAITING_INPUT_NO_PID_TIMEOUT_MS` (60 min) instead of expiring after `CODEX_RECENT_ACTIVITY_MS` (2 min).
  - Unlocks immediately on `function_call_output` / `custom_tool_call_output` / `task_complete` / `turn_aborted`.
- UI components must strictly use Conflux semantic design tokens (no raw hex colors or arbitrary pixel font sizes outside token scale).

## Testing Strategy

- **Server unit tests (`discovery-scanners.test.ts`)**:
  - Fixture-based tests with 10-minute-old mtimes verifying `waiting_user_input` stays locked across Claude (live PID), Codex Desktop (no CLI PID, with trailing `agent_message`), and Antigravity (`default_api:ask_question` + presence lock).
  - Verify immediate unlock once `tool_result`/`function_call_output` + turn closure arrive, and verify dead-PID Claude/Antigravity sessions unlock cleanly.
  - Verify provenance extraction for `codex-app`, `codex-cli`, `claude-app`, `antigravity-ide`.
- **Web UI tests (`discovery-ui.test.ts`)**:
  - Verify `WorkspaceSidebar` renders `App` / `CLI` provenance pills and `等待选择` badge in Live Inbox.
  - Verify `AgentWorkbench` renders the `等待你的选项/输入` lock banner and structured `TranscriptChoiceCard` (header, question, numbered options, descriptions).

## Boundaries

- **Always**: Keep scanners non-blocking and cache-backed (zero extra disk reads on unchanged `(mtimeMs, size)` files); preserve existing `source_variant` DB column (no schema migration required); run full server/web tests + static gates before committing.
- **Ask first**: Any SQLite schema change, adding new npm dependencies, or pushing to remote.
- **Never**: Kill or inject keystrokes into a live external CLI/App process to answer choices remotely; never leave an exited/dead-PID session permanently locked; never put raw issue numbers in code comments (enforced by `check-repo-invariants.mjs`).

## Success Criteria

1. Real Codex Desktop, Codex CLI, Claude CLI/SDK, and Antigravity CLI/IDE sessions display accurate `App` / `CLI` / `IDE` / `SDK` badges in Conflux sidebar & header.
2. External sessions paused on `AskUserQuestion`, `request_user_input`, or `ask_question` remain locked with `reason: "waiting_user_input"` and `等待选择` status for > 5 minutes while alive, and unlock promptly once answered or exited.
3. Opening a choice-waiting external session shows a readable structured `TranscriptChoiceCard` with numbered options and descriptions.
4. All server tests, web UI tests, `tsc`, `vite build`, `eslint`, `check:tokens`, `check:invariants`, and `check:secrets` pass cleanly.

## Out of Scope (Deferred)

- **Clicking options inside Conflux for external sessions**: Explicitly excluded; interactive choice submission belongs to `native-choices-sdk` (#407) for Managed and taken-over sessions.
- **Native macOS/Windows window focus activation for non-Mica Desktop Apps**: Deferred to V2; existing Mica terminal focus and Worktree fork cover V1.

## Open Questions

None — all design forks were resolved in the pre-spec Design Grill-Me.
