# Capability Map: Native Workbench & Local Skill Manager

Approved: 2026-12-07
Source intent: [docs/intent/native-workbench.md](../docs/intent/native-workbench.md)

| Module id | Issue | Responsibility | Depends on |
|---|---|---|---|
| `provenance-choice-lock` | #406 | External session CLI/App/IDE provenance extraction & badges, persistent `waiting_user_input` lock guard, external read-only choice card | — |
| `skill-manager` | #409 | Local skill inventory (`Agent × Global/Project`), per-skill project deployment map with hash drift, Copy deploy, non-destructive toggle (Codex native config / `.skills-disabled`), `SKILL.md` view/edit/delete | — |
| `native-choices-sdk` | #407 | Managed Claude `@anthropic-ai/claude-agent-sdk` integration (local CLI auth), managed Codex `item/tool/requestUserInput` protocol alignment, bottom-docked native interactive Choice UI (single/multi-select, descriptions, `1`–`9` shortcuts, Other, cancel) | `provenance-choice-lock` |
| `slash-commands` | #408 | Unified `/` command registry aggregating runtime-native commands, local skills from `skill-manager`, and Conflux host commands; composer `/` popover (insert on first Enter/Tab, execute on second Enter) | `native-choices-sdk`, `skill-manager` |

Build order: `provenance-choice-lock`, `skill-manager` → `native-choices-sdk` → `slash-commands`
