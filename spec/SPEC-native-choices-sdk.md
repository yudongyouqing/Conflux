# Spec: Native Interactive Choices & Official SDK/Protocol Alignment (`native-choices-sdk`) — V1

- **Module id**: `native-choices-sdk`
- **Tracked Issue**: #407
- **Capability Map**: [spec/capability-map.md](./capability-map.md)
- **Depends on**: `provenance-choice-lock` (#406)
- **Status**: Proposed (awaiting review)

## Objective

Upgrade Conflux's **Managed** and **Taken-Over** agent sessions so interactive user choices (`AskUserQuestion` in Claude Code, `item/tool/requestUserInput` in Codex `app-server`) feel indistinguishable from native CLI/Desktop clients, backed by official native SDKs and verified live wire schemas.

User stories:
1. When a managed **Claude Code** session asks a single-select or multi-select question (or needs tool permission), Conflux intercepts it through the official **`@anthropic-ai/claude-agent-sdk`** (`canUseTool` callback, reusing the user's local Claude CLI login without requiring a separate API key) and returns structured `updatedInput.answers`.
2. When a managed **Codex** session invokes `item/tool/requestUserInput` (verified from `codex-cli 0.174.0` generated protocol types), Conflux captures every question (`header`, `question`, `options`, `isOther`, `isSecret`) and responds with the exact nested schema `{ answers: { [id]: { answers: string[] } } }`.
3. In the workbench UI, pending interactive choices render in a **bottom-docked native Choice Dock** right above the composer (in addition to Live Inbox jump links), with:
   - Option descriptions clearly shown beneath each label
   - Single-select & multi-select (`multiSelect`) support
   - Explicit `"其他 / 自定义输入"` (`isOther`) free-text input (plus masked password input when `isSecret: true`)
   - Keyboard shortcuts: `1`–`9` to toggle/select options, `Enter` to submit, `Esc` to cancel

## Tech Stack

- Managed Claude runtime: `@anthropic-ai/claude-agent-sdk` (added to `apps/server/package.json`) behind `apps/server/src/core/managed-claude/` implementing `ManagedConnection` / `RuntimeAdapter`, with clean fallback / mockable test transport so unit tests stay offline and deterministic.
- Managed Codex runtime: `apps/server/src/core/managed-codex/` (`adapter.ts`, `approvals.ts`) aligned to live `codex app-server` v2 protocol (`item/tool/requestUserInput`, `ToolRequestUserInputParams`, `ToolRequestUserInputResponse`, `item/permissions/requestApproval`).
- Shared contracts: `packages/shared/src/index.ts`.
- Web UI: `apps/web/src/components/ChoiceDock.tsx` (or upgraded `ApprovalCard.tsx` + bottom dock inside `AgentWorkbench.tsx`).

## Commands

- Install SDK (on approval): `npm install @anthropic-ai/claude-agent-sdk -w apps/server`
- Build & typecheck: `tsc` across `packages/shared`, `apps/server`, `apps/web`, and `vite build` in `apps/web`.
- Server managed adapter tests: `node --import ./node_modules/tsx/dist/loader.mjs --test apps/server/src/test/managed-claude.test.ts apps/server/src/test/managed-codex.test.ts apps/server/src/test/v2-kernel.test.ts`
- Web UI tests: `npm test -w apps/web`
- Static gates: `npm run lint && npm run check:tokens && npm run check:invariants && npm run check:secrets`

## Project Structure

- `apps/server/package.json` — Add `@anthropic-ai/claude-agent-sdk`.
- `apps/server/src/core/managed-claude/sdk-connection.ts` — `ManagedConnection` backed by `@anthropic-ai/claude-agent-sdk` (`query()` streaming session, `canUseTool` bridge for approvals + `AskUserQuestion`, `interrupt()`, `supportedCommands()`, `supportedModels()`, reusing local Claude CLI executable & auth).
- `apps/server/src/core/managed-claude/adapter.ts` — Route managed Claude turns through `ClaudeSdkConnection` (retaining `ClaudeStreamConnection` for deterministic mock-process tests or fallback when explicit `execOverride` shim is injected in tests).
- `apps/server/src/core/managed-codex/adapter.ts` — Accept `item/tool/requestUserInput` (plus legacy aliases `item/userInput/request` / `requestUserInput`) and `item/permissions/requestApproval`; implement `formatApprovalResponse` so `userInput` approvals emit `{ answers: { [id]: { answers: string[] } } }` while command/file approvals keep `{ decision }`.
- `apps/server/src/core/threads/executor.ts` — Pass `approvalKind` into `adapter.formatApprovalResponse(decision, extra, approvalKind)` so each adapter formats `userInput` vs `commandExecution` wire responses accurately.
- `apps/web/src/components/ApprovalCard.tsx` — Upgrade `userInput` rendering with `multiSelect`, option `description`, `isOther` / `isSecret`, numbered badges (`1`–`9`), keyboard shortcuts, and bottom-docked layout support.
- `apps/web/src/components/AgentWorkbench.tsx` — Dock `userInput` pending approvals cleanly above the bottom composer (keeping command/file approvals visible as pinned alerts).
- `apps/server/src/test/managed-codex.test.ts`, `apps/server/src/test/managed-claude.test.ts`, `apps/web/test/v2-ui.test.ts` — Protocol wire-format & UI interaction tests.

## Code Style & Wire Protocol Contracts

Verified from live `codex-cli 0.174.0` (`codex app-server generate-ts`):

```ts
// Incoming ServerRequest from Codex app-server:
// method: "item/tool/requestUserInput"
// params: {
//   threadId: string,
//   turnId: string,
//   itemId: string,
//   isBlocking: boolean,
//   questions: Array<{
//     id: string,
//     header: string,
//     question: string,
//     isOther: boolean,
//     isSecret: boolean,
//     options: Array<{ label: string, description: string }> | null
//   }>
// }
//
// Outgoing JSON-RPC response expected by Codex app-server:
// { answers: { [questionId]: { answers: string[] } } }
```

Verified for `@anthropic-ai/claude-agent-sdk`:

```ts
// Incoming canUseTool("AskUserQuestion", input):
// input.questions: Array<{
//   header?: string,
//   question: string,
//   multiSelect?: boolean,
//   options?: Array<{ label: string, description?: string }>
// }>
//
// Outgoing allow response:
// { behavior: "allow", updatedInput: { ...input, answers: Record<string, string> } }
// (multiSelect answers joined with ", " per Claude AskUserQuestion convention)
```

## Testing Strategy

- **Server tests**:
  - `managed-codex`: verify `item/tool/requestUserInput` classifies as `userInput`, sanitizes `questions` (preserving `isOther`, `isSecret`, `options[].description`), and `formatApprovalResponse` outputs `{ answers: { q1: { answers: ["Option A", "Option B"] } } }`.
  - `managed-claude`: verify `ClaudeSdkConnection` bridges `canUseTool` (`AskUserQuestion` single & multi-select, Bash approval allow/deny), forwards `system/init` metadata (`slash_commands`, `models`), supports `interrupt`, and gracefully maps errors without leaking API keys.
- **Web UI tests**:
  - Verify `ApprovalCard` / bottom Choice Dock renders option descriptions, supports `multiSelect` toggling multiple pills, supports `isSecret` password input, supports `1`–`9` keyboard selection and `Enter` submit, and sends `{ decision: "accept", answers }` cleanly.

## Boundaries

- **Always**: Reuse local Claude CLI authentication (never require `ANTHROPIC_API_KEY` when local CLI is logged in); keep existing mock-process tests fast and offline; preserve backward compatibility for existing `commandExecution`/`fileChange` approval flows.
- **Ask first**: Adding `@anthropic-ai/claude-agent-sdk` to `apps/server/package.json` (explicitly requested & confirmed in intent; flagged here per Spec boundary rule).
- **Never**: Break `codex app-server` command/file approval responses; leak `isSecret` user answers into plain-text event logs or Markdown exports (redact `isSecret` answers before persisting `thread_events`!).

## Success Criteria

1. Managed Codex `item/tool/requestUserInput` requests are no longer declined; user selections round-trip in the exact `{ answers: { [id]: { answers: string[] } } }` schema.
2. Managed Claude runs on `@anthropic-ai/claude-agent-sdk` using local CLI auth, exposing `AskUserQuestion`, tool approvals, `interrupt`, and native `supportedCommands()` / `supportedModels()` metadata for `#408`.
3. Workbench displays pending `userInput` choices docked directly above the composer with descriptions, multi-select, `isOther`, `isSecret` masking + log redaction, and `1`–`9` keyboard shortcuts.
4. All server tests, web UI tests, build, lint, tokens, invariants, and secrets checks pass.

## Out of Scope (Deferred)

- **Antigravity native bidirectional SDK**: No public SDK exists; Antigravity stays on ACP / observed discovery.
- **`/` Slash command UI popover**: Tracked separately in `slash-commands` (#408), which consumes `supportedCommands()` exposed by this module.

## Open Questions

None — SDK selection (`@anthropic-ai/claude-agent-sdk` + `codex app-server`) and choice boundaries were confirmed in Intent & Design Grill-Me.
