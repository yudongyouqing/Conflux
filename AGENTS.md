# Repository Guidelines

## Governance & Collaboration

- Before starting newly discovered work, search issues (open one if missing), branch from latest `dev` as `<type>/<issue>-<slug>` (use `feat`, never `feature`; worktrees under `.worktrees/<branch>`), and use Conventional Commits.
- **Explicit pushes**: Announce branch and commits in conversation before any push; never route around a permission denial.
- **Tiered merge**: `docs`/`chore` PRs (no behavior change) may auto-merge when green; `feat`/`fix` PRs stay open for manual user merge.
- Use `gh` CLI for PR operations. Initiate `dev -> main` PRs only with user confirmation. Delete merged local branches when done.
- Maintain `AGENTS.md` and `CLAUDE.md` in parallel (English/Chinese).

## End-to-End Closure (No Half-Built Features)

Every user-facing feature, SDK capability, or bug fix MUST close the full loop before being reported as done — **never** ship orphaned backend routes, unused `api.*` helpers, or hidden controls that users cannot reach in real sessions:

- **Full-stack vertical slice**: Wire the complete chain — provider protocol / core logic → HTTP/SSE route → `apps/web/src/api.ts` → discoverable UI surface → end-to-end tests. Do not mark an SDK capability "complete" while its `api.*` method has zero callers in `apps/web/src/`.
- **Frontend ↔ Backend & Desktop ACL closure**: Every new HTTP route must be consumed by its intended UI component; every new `#[tauri::command]` registered in `apps/desktop-tauri/src-tauri/src/lib.rs` MUST also be declared in `permissions/conflux-commands.json` and granted in `capabilities/default.json` for `http://127.0.0.1:*` / `http://localhost:*` (Tauri v2.13+ rejects unpermitted app commands from local-server origins in release builds).
- **Real-state logic closure**: Verify beyond the happy path — test cold-start / stopped managed threads, `observed` (discovered) sessions, empty states, error/retry states, and live packaged behavior (`npm run build:desktop` + real app check), not only mocked unit tests.
- **UI restraint**: Surface new capabilities cleanly inside existing popovers/drawers or icon-first controls with hover tooltips rather than piling redundant text pills onto the primary composer bar.

## Product Design, Motion & Copy Craft

Bad visual polish, janky motion, and unnatural experience are **bugs**, not afterthoughts:

- **Visual hierarchy**: No decorative micro-text, no redundant explanatory paragraphs, no slogans in functional views, and no over-stuffed screens. Avoid container-in-container over-carding — group with whitespace, subtle `bg-tile` fills, and hairlines first; reserve borders for inputs, dividers, and selected states. Every color, shadow, and gradient must carry a functional reason. High information density is welcome only with clear visual hierarchy.
- **Interaction & spatial motion**: Keep complexity underneath and the surface simple. Overlays and modals must preserve spatial continuity (`ModalShell` scrim + scale enter/exit; `AnchoredPopover` with trigger-anchored `transform-origin` and shorter exit than enter). Expand secondary controls smoothly on demand (`SmoothDisclosure`, never snapping `<details>`). Give immediate visual feedback on every user action; stay restrained in daily ops and reserve staged entrance rhythm for rare moments (first-load onboarding). Never use `transition-all` (name exact changing properties), always add `overscroll-contain` on scrollable overlays/drawers, and always respect `prefers-reduced-motion`.
- **Human copy**: One clear thought per sentence. Zero PRD-speak, consultant-speak, or internal architecture jargon (`Shadow DOM`, `semantic design tokens`, `protocol-level hard constraints`, `transcript`, etc.). Keep natural developer terms (`Worktree`, `MCP`, `Git`, `PR`, `CLI`, `Token`, `Skill`, `Agent`) without forced paraphrasing. If 30% of copy can be cut without losing meaning, cut it. Keep background work invisible.
- **Product craft**: Working is only the baseline. Polish even one-time onboarding, keep one unified design language across Web and Desktop, and let humans lead aesthetic and product judgment.

## Non-Automated Environment Caveats

- Run `npm run test:process-e2e -w apps/server` serially (parallel suite load exceeds the 2s process-inspection timeout).
- Cross-machine HTTP access requires starting with `-H 0.0.0.0`.
- Run `npm run hooks:install` once per clone to auto-refresh the local desktop bundle (`npm run refresh:desktop`) after merging into `dev` or `main` (set `CONFLUX_SKIP_POST_MERGE_REFRESH=1` to skip).
