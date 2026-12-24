## Summary & Motivation

<!-- Explain WHY this change is needed, WHAT user-visible behavior changed, and the root cause if fixing a bug. -->

Closes #

## Key Changes & Architecture Boundary

<!-- List modified modules/files and explicitly note any new HTTP/SSE routes, Tauri commands/ACL, shared/plugin-sdk contracts, DB migrations, or persisted keys. -->

- ...

## Compatibility, Security & Rollback

- **Breaking / Migration**: None
- **Security / Permissions / Secrets**: None
- **Rollback**: Revert this PR cleanly (`git revert <sha>`)

## Verification Evidence

<!-- Paste exact commands run and observed pass counts (do not leave unchecked claims without notes). -->

- `npm run build` / `npm run lint` / `npm run check:tokens` / `npm run check:invariants` / `npm run check:secrets`:
- `apps/server` (`npm test -w apps/server`, serial `npm run test:process-e2e -w apps/server`):
- `apps/web` (`npm test -w apps/web`, `npm run test:e2e:web`, `node scripts/e2e/chat-first-smoke.mjs`):
- `apps/desktop-tauri` (`npm run test:desktop` / `npm run build:desktop`):

## Visual / Runtime Proof (if UI or Desktop changed)

<!-- Attach before/after screenshots, Playwright geometry checks, or desktop runtime verification (including empty, cold-start/stopped, observed, and error states). -->

## Documentation Sync

- [ ] Updated bilingual docs if behavior/rules changed (`AGENTS.md` / `CLAUDE.md`, `README.md` / `docs/README.en.md`, VitePress guides), or N/A
