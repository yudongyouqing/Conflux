# Statement of Intent: Native Workbench & Local Skill Manager

Confirmed: 2026-12-07

## Intent

- **Outcome**: Upgrade Conflux into a daily primary AI coding workbench by shipping four native-grade capabilities:
  1. **Session Provenance & Choice-Waiting Lock (`#406`)**: Distinguish CLI vs App vs IDE sessions across Codex, Claude Code, and Antigravity, and keep external sessions reliably locked (`waiting_user_input`) whenever they pause for user choices.
  2. **Native Interactive Choice UX & SDK/Protocol Alignment (`#407`)**: Adopt official `@anthropic-ai/claude-agent-sdk` for managed Claude (reusing local CLI auth) and align managed Codex with live `codex app-server` wire schemas (`item/tool/requestUserInput`, nested `answers`), paired with a bottom-docked native interactive choice UI (single/multi-select, option descriptions, `1`–`9` shortcuts, "Other" free text, cancel).
  3. **Local Skill Manager (`#409`)**: Dedicated `ActivityRail` Skills view (and `Ctrl+K` shortcut) classifying all local skills by **Agent (Claude / Codex / Antigravity / Shared `.agents`) × Scope (Global / Project)**, with a per-skill deployment map across projects (including sync/drift hash indicators), independent Copy deployment, non-destructive disable/enable, and in-app `SKILL.md` view/edit/delete.
  4. **Native `/` Slash Commands & Skills Autocomplete (`#408`)**: Aggregate runtime-native commands (Claude `supportedCommands()`, Codex `thread/compact/start` / `review/start`, etc.), local skills from Skill Manager, and Conflux host commands (`/model`, `/fork`, `/export`, `/clear`) in a composer `/` popover where selecting inserts `/cmd ` and a second `Enter` executes.
- **User**: The developer operating multiple coding agents across multiple local repositories every day.
- **Why now**: Sidebar denoising, live inbox, and FTS5 history search (`#403`/`#404`) removed the navigation friction; the remaining blocker to staying in Conflux full-time is native interaction fidelity (choices, `/` commands), choice-waiting lock safety, and unified local skill governance.
- **Success**: Daily Claude/Codex development happens comfortably inside Conflux with native choices and `/` commands; external sessions clearly show CLI/App/IDE provenance and never silently unlock while waiting on user choices; the Skills view provides instant visibility and safe control over every skill across agents and projects.
- **Constraint**: Always prefer official native SDKs/protocols when available (`@anthropic-ai/claude-agent-sdk` reusing local CLI auth, `codex app-server` JSON-RPC); for runtimes without a public bidirectional SDK (Antigravity), faithfully emulate native UX without reverse-engineering private protocols or corrupting local CLI/App configs.
- **Out of scope**: Remote skill marketplace install/browsing, cross-machine skill cloud sync, reverse-engineering Antigravity private bidirectional protocols, hijacking/killing live external processes to submit choices remotely, or replacing a full code IDE editor.

## Confirmed Design Decisions (Design Grill-Me)

1. **Skill deployment & disable mechanics (`#409`)**:
   - Deploying a skill to another Agent or Project always creates an **independent Copy** (no Windows symlink/junction fragility; per-project customization and clean Git commits).
   - Per-skill deployment map compares content hashes to show `已同步` vs `已本地定制`.
   - Disabling is non-destructive: Codex uses native `skills/config/write`; Claude/Antigravity/Shared move to sibling `.skills-disabled/<name>` for one-click restore.
   - UI entry point: dedicated **Skills** icon tab in `ActivityRail` + `Ctrl+K` command palette jump.
2. **External vs Managed choice boundary (`#406` / `#407`)**:
   - External sessions blocked on choices stay read-only locked (`waiting_user_input`), surface in Live Inbox as `等待选择`, render a structured read-only choice card in `TranscriptView`, and offer focus-terminal / Worktree fork without killing the live external process.
   - Managed & resumed/taken-over sessions render the full interactive Choice Dock above the composer.
3. **`/` Slash command execution safety (`#408`)**:
   - Selecting any item from the `/` popover (`Enter` / `Tab` / click) **only inserts `/cmd ` into the composer and closes the popover**; executing requires a **second `Enter`** to prevent misfires.
   - Available on both managed sessions and unlocked external sessions (host commands execute locally; runtime commands/skills route through normal takeover send).
