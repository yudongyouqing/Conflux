# Spec: Plugin Core & UI Theme Plugins (`plugin-core-themes`) — V1

- **Module id**: `plugin-core-themes`
- **Tracked Issue**: #461
- **Capability Map**: [spec/capability-map-plugins.md](./capability-map-plugins.md)
- **Source Intent**: [docs/intent/plugin-tool-system.md](../docs/intent/plugin-tool-system.md)
- **Status**: Approved for Phase 1 Implementation

## Objective

Establish Conflux's foundational **Plugin System** (`conflux-plugin.json` manifest discovery, validation, SQLite enable/disable state, HTTP API, and dedicated `ActivityRail` Plugins Manager UI) and deliver its first end-to-end contribution point: **UI Theme Plugins** supporting both Conflux's 8-key semantic color palette and optional custom `styles.css` with live in-app editing and safe-mode recovery.

User stories:
1. I open the **Plugins** view from Conflux's `ActivityRail` (or `Ctrl+K` Command Palette) to see all discovered plugins across `builtin`, global (`~/.muiltchat/plugins`), and registered project (`.conflux/plugins`) scopes, including manifest validation errors if a plugin is malformed.
2. I can enable/disable any plugin, click **Rescan / Reload**, or create a new user UI Theme plugin from a one-click template directly inside `~/.muiltchat/plugins/`.
3. Enabled theme plugins contribute themes that appear alongside built-in themes in Settings & the Plugins view. Selecting a plugin theme applies its 8-key semantic palette (preserving Frame-0 preload & Tauri native chrome sync) AND mounts its sanitized `styles.css` via `<style data-conflux-plugin-theme="...">`.
4. I can edit a user/project theme plugin's palette colors and `styles.css` directly inside the Plugins view with instant live preview, and if custom CSS ever breaks the layout, I can trigger **Safe Mode / Reset Theme** in one click (or via `Ctrl+K`) to immediately unmount plugin CSS and restore the default theme.

## Tech Stack

- Shared contracts: `packages/shared/src/index.ts`
- Server core & SQLite migration: `apps/server/src/core/db.ts`, `apps/server/src/core/plugins.ts`
- Server HTTP routes: `apps/server/src/http/routes/plugins.ts`, wired into `apps/server/src/http/server.ts` and `apps/web/vite.config.ts` dev proxy (`/plugins`)
- Web theme engine & UI: `apps/web/src/theme.ts`, `apps/web/src/api.ts`, `apps/web/src/hooks.ts`, `apps/web/src/components/PluginsView.tsx` (lazy-loaded), wired into `ActivityRail.tsx`, `CommandPalette.tsx`, `SettingsView.tsx`, and `App.tsx`

## Commands

- Build shared: `npm run build -w packages/shared`
- Build server: `npm run build -w apps/server`
- Build web: `npm run build -w apps/web`
- Server plugin tests: `node --import ./node_modules/tsx/dist/loader.mjs --test apps/server/src/test/plugins-core.test.ts`
- Full server tests: `npm test -w apps/server`
- Web tests: `npm test -w apps/web`
- Static gates: `npm run lint && npm run check:tokens && npm run check:invariants && npm run check:secrets`

## Project Structure

- `packages/shared/src/index.ts` — Plugin manifest, inventory, theme contribution, CSS sanitization error, toggle/create/update request & response types.
- `apps/server/src/core/db.ts` — Bump `SCHEMA_VERSION` by 1 and add `plugin_states` and `plugin_settings` tables idempotently.
- `apps/server/src/core/plugins.ts` — Manifest validator, multi-scope directory scanner (`builtin`, global `<dataDir>/plugins` / `<homeDir>/.muiltchat/plugins`, project `<projectRoot>/.conflux/plugins`), built-in sample UI theme plugin(s) (e.g. Tokyo Night Storm & Rosé Pine Dawn), CSS safety validator/sanitizer (rejects `@import` and external `http:`/`https:`/`//` `url(...)` references), SQLite state persistence, in-app theme template creator, and theme asset reader/writer with strict path confinement.
- `apps/server/src/http/routes/plugins.ts` — REST endpoints under `/plugins/*` using `ctx.sendHttpError` for uniform errors.
- `apps/server/src/http/server.ts` — Register `registerPluginRoutes(app, db, { pluginsHomeDir: opts.pluginsHomeDir ?? opts.skillsHomeDir })`.
- `apps/web/vite.config.ts` — Add `"/plugins": API_TARGET` dev proxy entry.
- `apps/web/src/theme.ts` — Extend theme engine with plugin theme application (`applyPluginTheme`, `clearPluginThemeCss`, `resetThemeSafeMode`) managing `<style id="conflux-plugin-theme-css" data-conflux-plugin-theme="...">` alongside existing 8-key RGB channel variables, `BOOT_THEME_KEY`, and `confluxDesktop.setNativeTheme`.
- `apps/web/src/components/PluginsView.tsx` — Lazy-loaded dual-pane Plugins Manager (left: scope filter + search + plugin list with status/error badges + "新建主题插件" button + "重新扫描" button; right: plugin metadata, toggle enable/disable, contributed themes preview & apply, live palette + `styles.css` editor for writable user/project theme plugins, safe-mode reset button, delete user plugin with confirmation).
- `apps/web/src/components/ActivityRail.tsx`, `CommandPalette.tsx`, `SettingsView.tsx`, `App.tsx` — Wire `"plugins"` screen tab, `Ctrl+K` "打开插件管理" & "重置默认主题（安全模式）", and display active plugin themes in `SettingsView` appearance selector.
- `apps/server/src/test/plugins-core.test.ts` — Backend unit & HTTP integration tests using isolated temp dirs and in-memory SQLite.
- `apps/web/test/plugins-ui.test.ts` — Frontend theme engine (`applyPluginTheme`, CSS mount/unmount, safe-mode reset) and `PluginsView` tests.

## Code Style & Interface Contracts

### Manifest Contract (`conflux-plugin.json`)

```ts
export type PluginScope = "builtin" | "global" | "project";
export type PluginKind = "declarative" | "executable";

export interface PluginThemeContribution {
  id: string;
  label: string;
  appearance: "dark" | "light";
  colors: {
    ink: string;
    paper: string;
    surface: string;
    line: string;
    lineStrong: string;
    accent: string;
    accentDeep: string;
    accentSoft: string;
  };
  /** Optional relative CSS file inside the plugin directory, e.g. "styles.css" */
  cssFile?: string;
}

export interface PluginManifest {
  id: string;            // kebab/dot id, e.g. "conflux.theme-tokyo-night"
  name: string;
  version: string;
  description?: string;
  author?: string;
  kind: PluginKind;
  main?: string;         // reserved for Phase 3 executable plugins
  contributes?: {
    themes?: PluginThemeContribution[];
    // tools / commands / views / hooks reserved for Phases 2-4
  };
}
```

### CSS Security & Confinement Rules

- Custom CSS files MUST resolve strictly inside the plugin's own directory (reject `..`, symlinks escaping plugin root, or files > 128 KB).
- Static CSS guard rejects `@import` rules and external network `url(http://...)`, `url(https://...)`, `url(//...)` to prevent silent data exfiltration via CSS. Inline `data:image/svg+xml` or relative safe rules without remote fetches are allowed.
- Disabling a theme plugin or clicking **Safe Mode Reset** immediately removes `<style id="conflux-plugin-theme-css">` and falls back to the built-in default theme.

### HTTP API Surface (`/plugins`)

- `GET /plugins` — Scans and returns `{ plugins: PluginInventoryEntry[], themes: ResolvedPluginTheme[], scanned_at: string }`.
- `POST /plugins/rescan` — Forces a fresh scan and returns the updated inventory.
- `POST /plugins/:id/toggle` — Body `{ enabled: boolean }`; persists to `plugin_states`, emits `plugin.updated` live event (or standard live event), and returns updated plugin entry.
- `POST /plugins/themes/create` — Body `{ id: string, name: string, label: string, appearance: "dark" | "light", colors: ThemeColors, css?: string }`; scaffolds a new declarative theme plugin under global plugins dir (`~/.muiltchat/plugins/<id>/conflux-plugin.json` + `styles.css`). Returns `409` if id already exists.
- `PUT /plugins/:id/theme` — Body `{ themeId: string, label?: string, appearance?: "dark" | "light", colors?: ThemeColors, css?: string }`; updates a writable (`global` or `project`, never `builtin`) theme plugin's manifest colors and/or `styles.css` atomically after validating colors and CSS guard.
- `DELETE /plugins/:id` — Deletes a user-created `global` plugin directory (never `builtin`) after verifying path confinement inside the global plugins root.

### SQLite Schema Addition (`apps/server/src/core/db.ts`)

```sql
CREATE TABLE IF NOT EXISTS plugin_states (
  plugin_id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  project_id INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1,
  trusted INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plugin_settings (
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT NOT NULL,
  is_secret INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (plugin_id, key)
);
```

## Testing Strategy

- **Server tests (`apps/server/src/test/plugins-core.test.ts`)**:
  - Isolated temp home/data dirs + temp project dirs in in-memory SQLite.
  - Covers built-in theme plugin discovery, global/project discovery & priority override, malformed manifest error reporting (non-fatal), enable/disable persistence, creating a new theme plugin (`409` on duplicate), editing colors + `styles.css`, rejecting `@import` / remote `url(https://...)` CSS, rejecting path traversal in `cssFile` and delete, and rejecting edits/deletes on `builtin` plugins (`403`/`400`).
- **Web tests (`apps/web/test/plugins-ui.test.ts`)**:
  - Covers `applyPluginTheme` setting 8-key CSS variables + mounting `<style id="conflux-plugin-theme-css">`, switching back to built-in theme removing the `<style>` tag, `resetThemeSafeMode` clearing plugin CSS & restoring default theme, and `PluginsView` rendering/filtering/toggling/live-editing flows.

## Boundaries

- **Always**: Keep `apps/server/src/core/plugins.ts` free of `console.*` / `process.stdout.write` / `shell: true` / adapter imports (`http`/`cli`/`mcp`); keep `PluginsView` lazy-loaded; follow Conflux design tokens (`npm run check:tokens` must pass with 0 violations); use `ctx.sendHttpError` for 404/error envelopes; keep tests completely isolated from the developer's real `~`.
- **Ask first**: Adding any new npm dependencies or changing existing unrelated routes/tables.
- **Never**: Execute `main` JS entrypoints in Phase 1 (deferred to Phase 3 `extension-host-github`); mutate the developer's real `~/.muiltchat` in tests; allow `builtin` plugins to be deleted or overwritten on disk; commit any code during delegated implementation.

## Success Criteria

1. Opening Conflux → **Plugins** (or `Ctrl+K`) lists built-in sample UI theme plugin(s) and any plugins in `~/.muiltchat/plugins/` or `<project>/.conflux/plugins/`, with clear scope badges, enable/disable switches, and non-fatal validation errors for broken manifests.
2. Users can create a new UI theme plugin in-app, edit its 8-key palette and custom `styles.css` with instant live preview, and immediately recover to default theme via **Safe Mode Reset** (`Ctrl+K` or button).
3. CSS sanitizer reliably blocks `@import` and remote `url(http/https/...)` and path traversal escapes.
4. Plugin themes integrate seamlessly with `SettingsView` appearance switcher, `BOOT_THEME_KEY` Frame-0 preload, and Tauri native chrome sync.
5. `npm run build`, `npm test -w apps/server`, `npm test -w apps/web`, `npm run lint`, `npm run check:tokens`, `npm run check:invariants`, and `npm run check:secrets` all pass cleanly.

## Out of Scope (Deferred)

- Tool Registry, 3-tier approval, and MCP dynamic tool exposure (`#462`, Phase 2).
- Node.js Extension Host child process, `@conflux/plugin-sdk`, and GitHub plugin (`#463`, Phase 3).
- Slash commands, Declarative + Shadow DOM Web Component views, Workflow `tool` nodes, and `event-bus` hooks (`#464`, Phase 4).
- Remote marketplace/store and `.cfx` archive packaging (V2+).
