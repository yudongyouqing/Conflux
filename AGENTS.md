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

## Non-Automated Environment Caveats

- Run `npm run test:process-e2e -w apps/server` serially (parallel suite load exceeds the 2s process-inspection timeout).
- Cross-machine HTTP access requires starting with `-H 0.0.0.0`.
- Run `npm run hooks:install` once per clone to auto-refresh the local desktop bundle (`npm run refresh:desktop`) after merging into `dev` or `main` (set `CONFLUX_SKIP_POST_MERGE_REFRESH=1` to skip).
