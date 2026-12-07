# Spec: Native `/` Slash Commands & Skills Autocomplete (`slash-commands`) — V1

- **Module id**: `slash-commands`
- **Tracked Issue**: #408
- **Capability Map**: [spec/capability-map.md](./capability-map.md)
- **Depends on**: `native-choices-sdk` (#407), `skill-manager` (#409)
- **Status**: Proposed (awaiting review)

## Objective

Give Conflux's workbench composer native `/` slash-command discovery, keyboard-first autocomplete, and safe execution routing across **runtime-native commands**, **local skills** (from `skill-manager`), and **Conflux host commands** — matching the muscle memory of Claude Code and Codex CLI while preventing accidental misfires.

User stories:
1. When I type `/` at the beginning of the `AgentWorkbench` composer (on either a managed thread or an unlocked external thread), a clean command popover opens immediately with fuzzy filtering, descriptions, argument hints, and source badges (`运行时` / `Skill` / `Conflux`).
2. Pressing `Enter`, `Tab`, or clicking a command in the popover **only inserts `/command ` into the composer and closes the popover** — it never executes on the first `Enter`. Pressing `Enter` a **second time** submits/executes the command (with any arguments I typed).
3. Submitting a command routes cleanly:
   - **Conflux host commands** (`/export`, `/fork`, `/model`, `/clear`) execute locally (e.g. `/export` copies Markdown handoff, `/fork` opens Fork & Handoff, `/model <name>` switches or focuses the model selector, `/clear` opens a fresh workspace in the same directory).
   - **Codex native RPC commands** (`/compact` → `thread/compact/start`, `/review` → `review/start`) invoke official `codex app-server` JSON-RPC methods on live managed Codex threads, falling back cleanly if unavailable.
   - **Claude & Skill commands** (`/compact`, `/review`, `/interview-me`, custom skills) forward cleanly to the active agent turn (or normal takeover send on unlocked external threads).

## Tech Stack

- Shared types: `packages/shared/src/index.ts` (`SlashCommandSource`, `SlashCommandItem`, `ThreadCommandsResponse`, `ThreadCommandExecuteResponse`).
- Server command registry & execution routes: `apps/server/src/core/slash-commands.ts` (reusing `listSkillInventory` from `#409` and `ClaudeSdkConnection` `commands/list` from `#407`), wired into `apps/server/src/http/routes/threads.ts`.
- Web UI: `apps/web/src/api.ts`, `apps/web/src/hooks.ts`, `apps/web/src/components/AgentWorkbench.tsx`.

## Commands

- Build shared/server/web: `tsc` across `packages/shared`, `apps/server`, `apps/web` + `vite build` in `apps/web`.
- Server tests: `node --import ./node_modules/tsx/dist/loader.mjs --test apps/server/src/test/slash-commands.test.ts`
- Web UI tests: `npm test -w apps/web`
- Static gates: `npm run lint && npm run check:tokens && npm run check:invariants && npm run check:secrets`

## Project Structure

- `packages/shared/src/index.ts` — Add `SlashCommandSource` (`"runtime" | "skill" | "host"`), `SlashCommandItem`, `ThreadCommandsResponse`, and `ThreadCommandExecuteRequest` / `Response`.
- `apps/server/src/core/slash-commands.ts` — Aggregates:
  1. Runtime built-in & live SDK commands (Claude `commands/list` via `ClaudeSdkConnection` + known built-ins; Codex native `/compact`, `/review`, `/plan`).
  2. Enabled local skills relevant to the thread's runtime and project (`shared` + matching runtime agent, global + matching project scope) via `listSkillInventory`.
  3. Conflux host commands (`/export`, `/fork`, `/model`, `/clear`).
- `apps/server/src/core/threads/executor.ts` — Add `listThreadCommands(threadId)` and `executeNativeSlashCommand(threadId, command, args)` (routing Codex `/compact` → `thread/compact/start` and `/review` → `review/start`, and passing through Claude native commands).
- `apps/server/src/http/routes/threads.ts` — Add `GET /threads/:id/commands` and `POST /threads/:id/commands/execute`.
- `apps/web/src/api.ts` & `apps/web/src/hooks.ts` — Add `getThreadCommands` / `executeThreadCommand` and `useThreadCommands(threadId)`.
- `apps/web/src/components/AgentWorkbench.tsx` — Add `/` trigger detection at line start (`/^\/([^\s]*)$/`), keyboard-navigable `slash-command-popover` (`ArrowUp`/`ArrowDown`/`Tab`/`Enter`/`Esc`), **insert-only on first selection**, and smart host/runtime routing on second `Enter`.
- `apps/server/src/test/slash-commands.test.ts` & `apps/web/test/discovery-ui.test.ts` — Server and UI tests.

## Code Style & Contracts

```ts
export type SlashCommandSource = "runtime" | "skill" | "host";

export interface SlashCommandItem {
  name: string;            // without leading '/', e.g. "compact", "export", "interview-me"
  description: string;
  argument_hint?: string;
  source: SlashCommandSource;
  scope?: "global" | "project" | null;
  native_rpc?: boolean;    // true when backed by a dedicated runtime RPC (e.g. Codex thread/compact/start)
}
```

Interaction contract (confirmed in Design Grill-Me):
- Opening popover: composer value matches `/^\/([^\s]*)$/` (single token starting with `/` — once a space is typed for arguments, popover closes so typing arguments is never interrupted).
- First `Enter` / `Tab` / click while popover is open: sets composer text to `/${cmd.name} `, closes popover, keeps focus in textarea, and **does NOT execute**.
- Second `Enter` (popover closed):
  - If `/export` → invokes `handleExportMarkdown()`.
  - If `/fork` → opens Fork & Handoff modal (`onSetForkModalOpen(true)`).
  - If `/model <id>` → switches model via `handleModelSwitch(id)`; if bare `/model` → focuses model selector or shows notice.
  - If `/clear` → triggers new workspace/session flow or shows clear notice.
  - If Codex native RPC (`/compact`, `/review`) on a live managed Codex thread → calls `POST /threads/:id/commands/execute`.
  - Otherwise (Claude commands, Skills, or unlocked external threads) → sends the prompt cleanly through `handleSend(...)`.

## Testing Strategy

- **Server tests (`slash-commands.test.ts`)**:
  - Verify `GET /threads/:id/commands` merges host commands, runtime commands (including live `ClaudeSdkConnection` `supportedCommands()`), and enabled local skills filtered by runtime + project (excluding disabled skills and unrelated-agent skills).
  - Verify `POST /threads/:id/commands/execute` routes Codex `/compact` to `thread/compact/start` and `/review` to `review/start`.
- **Web UI tests**:
  - Typing `/ex` opens `slash-command-popover` filtered to `/export`; first `Enter` inserts `"/export "` into the textarea WITHOUT triggering export; second `Enter` calls `GET /threads/:id/export?format=markdown` and clears the composer.
  - Typing `/comp` on a managed Codex thread inserts `"/compact "` on first `Enter` and calls `POST /threads/:id/commands/execute` on second `Enter`.

## Boundaries

- **Always**: Reuse `listSkillInventory` from `#409` (single source of truth, zero duplicated disk scanners); enforce the two-step `Enter` rule strictly; respect `sessionLocked` (composer stays disabled while locked).
- **Ask first**: Adding new host commands that mutate Git state or delete threads.
- **Never**: Auto-execute a slash command on the first `Enter` while the autocomplete popover is open; expose disabled skills in `/` autocomplete.

## Success Criteria

1. Typing `/` in `AgentWorkbench` opens a fast, filterable popover combining runtime commands, enabled local skills for the active Agent/project, and Conflux host commands.
2. First `Enter` / `Tab` / click always inserts `/cmd ` without executing; second `Enter` executes via local host action, Codex native RPC, or normal agent turn / external takeover.
3. All server tests, web UI tests, build, lint, style tokens, repo invariants, and secret scans pass cleanly.

## Out of Scope (Deferred)

- **Multi-argument structured slash-command forms**: Free-text arguments after `/cmd ` cover V1.
- **Custom user-defined Conflux host macros**: Deferred to V2.

## Open Questions

None — two-step Enter behavior, host vs runtime routing, and unlocked external session support were all confirmed in Design Grill-Me.
