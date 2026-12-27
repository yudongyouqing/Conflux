# Repository Guidelines

## Governance & Collaboration

- Before starting newly discovered work, search issues (open one if missing), branch from latest `dev` as `<type>/<issue>-<slug>` (use `feat`, never `feature`; worktrees under `.worktrees/<branch>`), and use Conventional Commits.
- **Explicit pushes**: Announce branch and commits in conversation before any push; never route around a permission denial.
- **Tiered merge**: `docs`/`chore` PRs (no behavior change) may auto-merge when green; `feat`/`fix` PRs stay open for manual user merge.
- Use `gh` CLI for PR operations. Initiate `dev -> main` PRs only with user confirmation. Delete merged local branches when done.
- **Release versioning (`v<YY>.<date>.<build>`)**: All future releases use calendar-based tags `v<YY>.<MMDD>.<build>` (e.g., `v26.1227.1`; `package.json`, `Cargo.toml`, and `tauri.conf.json` use the SemVer-valid numeric form `<YY>.<date>.<build>` without leading zeros on segments, e.g. `26.1227.1` or `26.105.1` for Jan 5). Increment `<build>` from `1` for multiple releases on the same date.
- **Release documentation sync**: Every new version release (`dev -> main` or version bump) MUST update the official VitePress site (`docs/`, including `docs/index.md`, `docs/en/index.md`, `docs/guide/**`, `docs/en/guide/**`, `docs/public/llms.txt`), bilingual READMEs (`README.md` / `docs/README.en.md`), `CHANGELOG.md`, and any other user-facing docs so documentation never lags behind shipped features — and verify `npm run docs:build` passes cleanly.
- Maintain `AGENTS.md` and `CLAUDE.md` in parallel (English/Chinese).

## Pull Request Standards

Every PR targeting `dev` (or `main` for release PRs) must follow mature open-source review standards so maintainers can audit intent, blast radius, and verification without guessing:

- **Scope & Sizing**: One cohesive issue or capability per PR (`<type>(<scope>): <summary> (#<issue>)`); never bundle unrelated fixes or drive-by refactors. Keep PRs small enough to review cleanly, or split multi-slice work into stacked/independent PRs. Always target `dev` unless explicitly opening a user-confirmed `dev -> main` release PR.
- **Required PR Sections** (must all be explicitly populated — never leave placeholders or unchecked generic boxes without context):
  1. **Summary & Motivation**: State **why** the change is needed, **what** user-visible behavior changed, and the problem/root cause it addresses.
  2. **Linked Issue**: Include `Closes #<issue>` (or `Refs #<issue>` for partial slices) in the PR description.
  3. **Key Changes & Architecture Boundary**: List touched packages/modules and explicitly call out any new or modified HTTP/SSE routes, `#[tauri::command]` + ACL capabilities, `@conflux/shared` / `@conflux/plugin-sdk` contracts, DB migrations, or persisted state keys (`localStorage` / config files).
  4. **Compatibility, Security & Rollback**: Note breaking changes, backward compatibility for existing sessions/configs/data directories, security/permission/secret boundaries, and how to revert safely if needed (write `None` explicitly when no breaking change applies).
  5. **Verification Evidence**: Report **exact commands run and observed results** (never claim passes from memory or alter assertions/thresholds to force green):
     - Always run & report: `npm run build`, `npm run lint`, `npm run check:tokens`, `npm run check:invariants`, `npm run check:secrets`.
     - Run & report affected suites: `npm test -w apps/server`, `npm run test:process-e2e -w apps/server` (serial), `npm test -w apps/web`, `npm run test:desktop`, `npm run test:e2e:web`, `node scripts/e2e/chat-first-smoke.mjs` (explicitly state scope if any check was not applicable).
  6. **Visual / Runtime Proof** (mandatory for UI, motion, or desktop changes): Attach before/after screenshots, Playwright layout/geometry verification, or desktop build/runtime confirmation covering non-happy paths (empty, stopped/cold-start, `observed`, error/retry).
  7. **Documentation Sync**: Confirm whether bilingual docs (`AGENTS.md` / `CLAUDE.md`, `README.md` / `docs/README.en.md`, VitePress guides) were updated or why no doc change is required.
- **Pre- & Post-Merge Hygiene**: Resolve conflicts cleanly before merge; never ship dead code, `WIP` commits, debug logs, secrets, local DB/env files, or newly suppressed lint/TS rules (`eslint-disable`, `@ts-ignore`). After merge, remove the merged local/remote branch and `.worktrees/<branch>`.

## End-to-End Closure (No Half-Built Features)

Every user-facing feature, SDK capability, or bug fix MUST close the full loop before being reported as done — **never** ship orphaned backend routes, unused `api.*` helpers, or hidden controls that users cannot reach in real sessions:

- **Full-stack vertical slice**: Wire the complete chain — provider protocol / core logic → HTTP/SSE route → `apps/web/src/api.ts` → discoverable UI surface → end-to-end tests. Do not mark an SDK capability "complete" while its `api.*` method has zero callers in `apps/web/src/`.
- **Frontend ↔ Backend & Desktop ACL closure**: Every new HTTP route must be consumed by its intended UI component; every new `#[tauri::command]` registered in `apps/desktop-tauri/src-tauri/src/lib.rs` MUST also be declared in `permissions/conflux-commands.json` and granted in `capabilities/default.json` for `http://127.0.0.1:*` / `http://localhost:*` (Tauri v2.13+ rejects unpermitted app commands from local-server origins in release builds).
- **Real-state logic closure**: Verify beyond the happy path — test cold-start / stopped managed threads, `observed` (discovered) sessions, empty states, error/retry states, and live packaged behavior (`npm run build:desktop` + real app check), not only mocked unit tests.
- **Requirement & regression closure**: Whenever iterating on or restyling an existing interaction (e.g., switching a docked sidebar to a floating card), explicitly re-audit every prior user constraint on that surface (such as non-overlapping/non-occluding chat layout, hidden numeric counts, or workspace-vs-session boundaries) and lock those invariants with unit or Playwright geometry assertions so earlier requirements are never silently dropped.
- **Packaging & delivery closure**: Any new desktop resource, staging flag, or runtime capability MUST close the full path `staging script → Tauri bundle config → runtime resolution → real packaged build` — never leave a staged or runtime-resolved feature unwired in `tauri.bundle.conf.json` or release workflows.
- **Release & post-push verification closure**: Pushing a tag or merging a release PR is **not** done — MUST track GitHub Actions (`Release` and `Deploy GitHub Pages`) until every platform job and `Publish GitHub Release` finish green, verify `gh release view <tag>` confirms `Latest` plus all signed platform installers and `latest.json`, and verify `main`/`dev` sync before reporting a release complete.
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
