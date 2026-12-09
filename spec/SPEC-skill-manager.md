# Spec: Local Skill Manager (`skill-manager`) — V1

- **Module id**: `skill-manager`
- **Tracked Issue**: #409
- **Capability Map**: [spec/capability-map.md](./capability-map.md)
- **Status**: Proposed (awaiting review)

## Objective

Give Conflux users a dedicated, non-destructive **Local Skill Manager** to inventory, classify, inspect, toggle, deploy (Copy), edit, and delete skills across every local coding agent and repository without manually digging through dotfiles.

User stories:
1. I open the dedicated **Skills** tab in Conflux's left `ActivityRail` (or jump via `Ctrl+K`) and immediately filter skills by **Agent (`Claude` / `Codex` / `Antigravity` / `Shared .agents`)** and **Scope (`Global` / `Project`)**, plus search by name or description.
2. Clicking any skill opens its detail panel showing `SKILL.md` (with in-app preview & edit) and a **Deployment Map** listing every Agent & registered Project where this skill is installed, whether each target is enabled/disabled, and a content-hash sync badge (`已同步` vs `已本地定制`).
3. From that detail view, I can **Copy-deploy** the skill to another Agent or specific Project(s), **toggle enable/disable** non-destructively (Codex native config or sibling `.skills-disabled/`), edit `SKILL.md`, or delete a specific deployment with explicit confirmation.

## Tech Stack

- Shared types: `packages/shared/src/index.ts` (`SkillAgent`, `SkillScope`, `SkillDeployment`, `SkillInventoryEntry`, `SkillInventoryResponse`).
- Server service & HTTP routes: `apps/server/src/core/skills.ts`, `apps/server/src/http/routes/skills.ts`, wired into `apps/server/src/http/server.ts` and `apps/web/vite.config.ts` dev proxy (`/skills`).
- Web UI: `apps/web/src/components/SkillsView.tsx` (lazy-loaded), wired into `ActivityRail.tsx` (`screen === "skills"`), `CommandPalette.tsx`, and `App.tsx`.

## Commands

- Build shared: `node ./node_modules/typescript/bin/tsc -p packages/shared/tsconfig.json`
- Build server: `node ./node_modules/typescript/bin/tsc -p apps/server/tsconfig.json`
- Typecheck web: `node ./node_modules/typescript/bin/tsc -p apps/web/tsconfig.json --noEmit`
- Build web: `npm run build -w apps/web`
- Server skill tests: `node --import ./node_modules/tsx/dist/loader.mjs --test apps/server/src/test/skills-manager.test.ts`
- Web skill UI tests: `node --import ../../node_modules/tsx/dist/loader.mjs --test test/skills-ui.test.ts` (from `apps/web`)
- Static gates: `npm run lint && npm run check:tokens && npm run check:invariants && npm run check:secrets`

## Project Structure

- `packages/shared/src/index.ts` — Shared skill inventory, deployment map, toggle/deploy/edit/delete request & response types.
- `apps/server/src/core/skills.ts` — Local skill scanner, frontmatter parser, SHA-256 content hasher, Copy deployer, non-destructive disabler, safe `SKILL.md` reader/writer, and path-confinement guard.
- `apps/server/src/http/routes/skills.ts` — REST endpoints under `/skills/*`.
- `apps/server/src/http/server.ts` — Register `registerSkillRoutes(app, db)`.
- `apps/web/vite.config.ts` — Add `"/skills": API_TARGET` dev proxy entry.
- `apps/web/src/api.ts` & `apps/web/src/hooks.ts` — Client methods and `useSkillsInventory` / mutation hooks.
- `apps/web/src/components/SkillsView.tsx` — Dual-pane Skill Manager (left: Agent × Scope filter + search + skill list; right: `SKILL.md` preview/editor + Per-Skill Deployment Map + Copy Deploy / Toggle / Delete actions).
- `apps/web/src/components/ActivityRail.tsx`, `CommandPalette.tsx`, `App.tsx` — Add `"skills"` screen tab and `Ctrl+K` action.
- `apps/server/src/test/skills-manager.test.ts` — Comprehensive backend tests using isolated temp homes & projects.
- `apps/web/test/skills-ui.test.ts` — Frontend UI tests covering filtering, deployment map, deploy, toggle, edit, and delete.

## Code Style & Interface Contracts

### Discovered Directories (Agent × Scope)

| Agent id | Global root | Project-local root (`<project>`) | Disabled sibling dir |
|---|---|---|---|
| `shared` | `~/.agents/skills` | `<project>/.agents/skills` | `<parent>/.skills-disabled` |
| `claude` | `~/.claude/skills` | `<project>/.claude/skills` | `<parent>/.skills-disabled` |
| `codex` | `~/.codex/skills` | `<project>/.codex/skills` | Codex config (`~/.codex/config.toml` / `skills/config/write`) + fallback `<parent>/.skills-disabled` |
| `antigravity` | `~/.gemini/skills`, `~/.gemini/antigravity/skills`, `~/.gemini/antigravity-cli/skills` | `<project>/.gemini/skills`, `<project>/.gemini/antigravity/skills` | `<parent>/.skills-disabled` |

### Shared Data Contract

```ts
export type SkillAgent = "shared" | "claude" | "codex" | "antigravity";
export type SkillScope = "global" | "project";

export interface SkillDeployment {
  id: string;                 // stable key derived from agent + scope + projectId + dirName
  skill_name: string;         // frontmatter `name` or folder basename
  dir_name: string;           // folder name on disk
  agent: SkillAgent;
  scope: SkillScope;
  project_id: number | null;
  project_name: string | null;
  project_root: string | null;
  skill_dir: string;          // absolute directory containing SKILL.md
  skill_file: string;         // absolute path to SKILL.md
  enabled: boolean;
  is_symlink: boolean;
  content_hash: string;       // sha256 of SKILL.md (short 12-char hex)
  sync_state: "canonical" | "synced" | "customized";
  updated_at: string;
}

export interface SkillInventoryEntry {
  skill_name: string;         // canonical logical skill identifier
  description: string;
  agents: SkillAgent[];       // distinct agents where deployed
  scopes: SkillScope[];       // distinct scopes where deployed
  enabled_count: number;
  disabled_count: number;
  deployments: SkillDeployment[];
}
```

### HTTP API Surface

- `GET /skills` — Returns `{ skills: SkillInventoryEntry[], projects: Array<{ id, name, root_path }>, scanned_at: string }`.
- `GET /skills/content?path=...` — Reads raw `SKILL.md` content for a known discovered deployment (strictly verified inside allowed skill roots).
- `PUT /skills/content` — Body `{ skill_file: string, content: string }`; updates `SKILL.md` atomically and returns updated metadata/hash.
- `POST /skills/deploy` — Body `{ source_dir: string, target_agent: SkillAgent, target_scope: SkillScope, project_id?: number | null, overwrite?: boolean }`; performs **independent recursive Copy** (`cpSync`) into the target skill directory (returns `409` if target already exists and `overwrite !== true`).
- `POST /skills/toggle` — Body `{ skill_dir: string, agent: SkillAgent, enabled: boolean }`; non-destructively disables/re-enables a deployment (for `codex`, updates Codex disabled skill state / `skills/config/write` or sibling `.skills-disabled`; for `claude`/`antigravity`/`shared`, moves folder atomically between `<skillsRoot>/<dirName>` and `<parent>/.skills-disabled/<dirName>`).
- `DELETE /skills/deployment` — Body `{ skill_dir: string }`; removes a single skill deployment directory ONLY after verifying the resolved path is a direct child of an allowed skill root (never allows deleting parent roots or arbitrary paths).

## Testing Strategy

- **Server tests (`apps/server/src/test/skills-manager.test.ts`)**:
  - Uses isolated temp `homeDir` + temp project dirs registered in in-memory SQLite (never touches the developer's real `~`).
  - Covers scanning across all 4 agent roots × global/project scopes, YAML frontmatter parsing, SHA-256 `synced` vs `customized` hash drift detection, Copy deployment (`409` conflict without `overwrite`, clean copy with `overwrite`), non-destructive disable/re-enable round-trip, `SKILL.md` read/write, safe delete, and path-traversal rejection (`400`/`403` on `../` or outside-root paths).
- **Web UI tests (`apps/web/test/skills-ui.test.ts`)**:
  - Covers rendering `SkillsView`, filtering by Agent pill and Global/Project scope pill, searching, selecting a skill to inspect its `SKILL.md` and project deployment map (showing `已同步` / `已本地定制`), toggling enable/disable, Copy-deploying to a project, editing & saving `SKILL.md`, and deleting with confirmation.

## Boundaries

- **Always**: Validate every filesystem path against the explicit allowlist of discovered global/project skill roots (resolve realpath + reject traversal); preserve existing files when disabling; keep `SkillsView` lazy-loaded so initial web entry bundle stays under budget.
- **Ask first**: Any modification to `~/.codex/config.toml` outside the skill enablement key, any DB schema migration, or adding remote network fetching.
- **Never**: Delete a skill root directory itself; touch files outside allowed skill directories; mutate a user's real home directory during unit tests; use symlinks/junctions when deploying (always independent Copy per confirmed decision).

## Success Criteria

1. Opening Conflux → Skills lists every local skill across `~/.agents/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.gemini/*skills`, and all registered projects' local skill folders, accurately grouped and filterable by **Agent × Global/Project**.
2. Clicking a skill displays its `SKILL.md` content and a clear **Per-Skill Deployment Map** showing every Agent & Project where it is deployed plus whether each copy is `已同步` or `已本地定制`.
3. Copy-deploying to a project creates an independent copy on disk; editing `SKILL.md` in one project marks it `已本地定制` without changing the global copy; toggling disable/enable works cleanly without data loss; deleting removes only that deployment after confirmation.
4. All server tests, web UI tests, build, lint, style tokens, repo invariants, and secret scans pass cleanly.

## Out of Scope (Deferred)

- **Remote Skill Marketplace / `npx skills add` UI**: Deferred to V2; local inventory & governance comes first.
- **Cross-machine skill sync over Federation**: Deferred to V2.
- **Creating brand-new skills from scratch via wizard**: Deferred to V2 (editing existing `SKILL.md` and deploying copies cover V1).

## Open Questions

None — Copy deployment, non-destructive toggle, Agent × Global/Project taxonomy, and `ActivityRail` placement were all locked down in Design Grill-Me.
