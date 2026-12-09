# Repository Guidelines

## Governance & Collaboration

- Before starting newly discovered work, search issues (open one if missing), branch from latest `dev` as `<type>/<issue>-<slug>` (use `feat`, never `feature`; worktrees under `.worktrees/<branch>`), and use Conventional Commits.
- **Explicit pushes**: Announce branch and commits in conversation before any push; never route around a permission denial.
- **Tiered merge**: `docs`/`chore` PRs (no behavior change) may auto-merge when green; `feat`/`fix` PRs stay open for manual user merge.
- Use `gh` CLI for PR operations. Initiate `dev -> main` PRs only with user confirmation. Delete merged local branches when done.
- Maintain `AGENTS.md` and `CLAUDE.md` in parallel (English/Chinese).

## Non-Automated Environment Caveats

- Run `npm run test:process-e2e -w apps/server` serially (parallel suite load exceeds the 2s process-inspection timeout).
- Cross-machine HTTP access requires starting with `-H 0.0.0.0`.
- Run `npm run hooks:install` once per clone to auto-refresh the local desktop bundle (`npm run refresh:desktop`) after merging into `dev` or `main` (set `CONFLUX_SKIP_POST_MERGE_REFRESH=1` to skip).
