import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ExternalLink,
  GitPullRequest,
  Inbox,
  RefreshCw,
  Table2,
  Tags,
} from "lucide-react";
import type {
  PluginCommandRunResponse,
  PluginDeclarativeViewModel,
  PluginViewAction,
  PluginViewInfo,
  PluginViewSection,
} from "@conflux/shared";
import { api, apiUrl } from "../api";
import { usePluginViewModel } from "../hooks";
import { MarkdownText } from "./MarkdownText";

/**
 * Lightweight plugin panel renderer.
 *
 * Two deliberately light modes — never an iframe Webview:
 * 1. **Declarative primitives** (`renderer: "declarative"`): the plugin returns a
 *    `PluginDeclarativeViewModel` over HTTP and Conflux renders it natively with
 *    `--tk-*` semantic tokens (zero plugin JS on the client).
 * 2. **Shadow DOM Web Components** (`renderer: "web-component"`): the trusted
 *    plugin's path-confined ESM defines a custom element that is mounted inside
 *    an `attachShadow({ mode: "open" })` root with synced `--tk-*` tokens and a
 *    scoped bridge, wrapped in a React ErrorBoundary.
 */

// ---------------------------------------------------------------------------
// Shared ErrorBoundary
// ---------------------------------------------------------------------------

interface PluginViewErrorBoundaryProps {
  title: string;
  children: ReactNode;
}

interface PluginViewErrorBoundaryState {
  error: Error | null;
}

/** Exported for direct boundary tests; every plugin panel renders inside one. */
export class PluginViewErrorBoundary extends Component<
  PluginViewErrorBoundaryProps,
  PluginViewErrorBoundaryState
> {
  state: PluginViewErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): PluginViewErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <div
          data-testid="plugin-view-error"
          className="flex flex-col items-start gap-2 rounded-lg border border-danger/40 bg-danger-soft px-3.5 py-3"
        >
          <div className="flex items-center gap-1.5 text-xs font-semibold text-danger">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            {this.props.title}渲染失败
          </div>
          <div className="font-mono text-2xs leading-relaxed text-danger">
            {this.state.error.message}
          </div>
          <button
            type="button"
            data-testid="plugin-view-error-retry"
            onClick={() => this.setState({ error: null })}
            className="inline-flex h-6 items-center gap-1 rounded border border-line bg-surface px-2 text-2xs text-ink-muted hover:text-ink"
          >
            <RefreshCw className="h-3 w-3" />
            重试
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

// ---------------------------------------------------------------------------
// Declarative primitives
// ---------------------------------------------------------------------------

function sectionIcon(section: PluginViewSection) {
  if (section.type === "table") return Table2;
  if (section.type === "list") return GitPullRequest;
  if (section.type === "kv") return Tags;
  if (section.type === "empty") return Inbox;
  return undefined;
}

function SectionShell({
  section,
  children,
}: {
  section: PluginViewSection;
  children: ReactNode;
}) {
  const Icon = sectionIcon(section);
  const title = "title" in section && section.title ? section.title : null;
  if (!title && !Icon) return <>{children}</>;
  return (
    <div className="space-y-1.5">
      {title && (
        <div className="flex items-center gap-1.5 text-2xs font-semibold text-ink-faint">
          {Icon && <Icon className="h-3 w-3 shrink-0" />}
          <span className="truncate">{title}</span>
        </div>
      )}
      {children}
    </div>
  );
}

/** Only allow safe http(s) links in declarative list items (blocks javascript:/data:). */
function safeExternalHref(href: string | undefined): string | null {
  if (typeof href !== "string" || !href.trim()) return null;
  try {
    const parsed = new URL(href.trim());
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

function ListSectionView({ section }: { section: Extract<PluginViewSection, { type: "list" }> }) {
  if (section.items.length === 0) {
    return (
      <div data-testid="plugin-view-section-list" className="rounded-lg border border-line bg-paper px-3 py-3 text-center text-2xs text-ink-faint">
        列表为空
      </div>
    );
  }
  return (
    <ul data-testid="plugin-view-section-list" className="space-y-1">
      {section.items.map((item, idx) => {
        const content = (
          <>
            <span className="flex min-w-0 flex-wrap items-center gap-1.5">
              <span className="truncate text-xs font-medium text-ink">{item.label}</span>
              {item.badge && (
                <span className="shrink-0 rounded bg-elev px-1.5 py-0.2 font-mono text-2xs text-ink-faint">
                  {item.badge}
                </span>
              )}
            </span>
            {item.description && (
              <span className="truncate font-mono text-2xs text-ink-faint">{item.description}</span>
            )}
          </>
        );
        const safeHref = safeExternalHref(item.href);
        return (
          <li
            key={`${item.label}-${idx}`}
            data-testid={`plugin-view-list-item-${idx}`}
            className="flex flex-col gap-0.5 rounded-lg border border-line bg-paper px-2.5 py-2"
          >
            {safeHref ? (
              <a
                href={safeHref}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center justify-between gap-2 hover:border-line-strong"
              >
                {content}
                <ExternalLink className="h-3 w-3 shrink-0 text-ink-faint" />
              </a>
            ) : (
              content
            )}
          </li>
        );
      })}
    </ul>
  );
}

function TableSectionView({ section }: { section: Extract<PluginViewSection, { type: "table" }> }) {
  return (
    <div data-testid="plugin-view-section-table" className="overflow-x-auto rounded-lg border border-line bg-paper">
      <table className="w-full border-collapse text-2xs">
        {section.columns.length > 0 && (
          <thead>
            <tr className="border-b border-line">
              {section.columns.map((col, idx) => (
                <th
                  key={`${col}-${idx}`}
                  className="whitespace-nowrap px-2.5 py-1.5 text-left font-semibold text-ink-faint"
                >
                  {col}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {section.rows.length === 0 ? (
            <tr>
              <td
                colSpan={Math.max(1, section.columns.length)}
                className="px-2.5 py-3 text-center text-ink-faint"
              >
                暂无数据
              </td>
            </tr>
          ) : (
            section.rows.map((row, rowIdx) => (
              <tr key={rowIdx} className="border-b border-line last:border-b-0">
                {row.map((cell, cellIdx) => (
                  <td key={cellIdx} className="px-2.5 py-1.5 text-ink-muted">
                    {cell === null ? "—" : String(cell)}
                  </td>
                ))}
              </tr>
            ))
          )}
        </tbody>
      </table>
    </div>
  );
}

function KvSectionView({ section }: { section: Extract<PluginViewSection, { type: "kv" }> }) {
  return (
    <dl data-testid="plugin-view-section-kv" className="divide-y divide-line rounded-lg border border-line bg-paper">
      {section.entries.map((entry, idx) => (
        <div
          key={`${entry.key}-${idx}`}
          data-testid={`plugin-view-kv-row-${idx}`}
          className="flex items-center justify-between gap-3 px-2.5 py-1.5"
        >
          <dt className="shrink-0 text-2xs text-ink-faint">{entry.key}</dt>
          <dd className="min-w-0 truncate font-mono text-2xs text-ink">{entry.value}</dd>
        </div>
      ))}
    </dl>
  );
}

function MarkdownSectionView({
  section,
}: {
  section: Extract<PluginViewSection, { type: "markdown" }>;
}) {
  return (
    <div
      data-testid="plugin-view-section-markdown"
      className="rounded-lg border border-line bg-paper px-3 py-2 text-xs text-ink-muted"
    >
      <MarkdownText tone="light">{section.markdown}</MarkdownText>
    </div>
  );
}

function EmptySectionView({ section }: { section: Extract<PluginViewSection, { type: "empty" }> }) {
  return (
    <div
      data-testid="plugin-view-section-empty"
      className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-line bg-paper px-3 py-6 text-center"
    >
      <Inbox className="h-4 w-4 text-ink-faint" />
      <div className="text-xs text-ink-muted">{section.message}</div>
    </div>
  );
}

function DeclarativeSection({ section }: { section: PluginViewSection }) {
  switch (section.type) {
    case "list":
      return <ListSectionView section={section} />;
    case "table":
      return <TableSectionView section={section} />;
    case "kv":
      return <KvSectionView section={section} />;
    case "markdown":
      return <MarkdownSectionView section={section} />;
    case "empty":
      return <EmptySectionView section={section} />;
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------
// Action dispatch (shared by declarative buttons and the WC bridge)
// ---------------------------------------------------------------------------

function usePluginActionRunner(pluginId: string, viewId: string) {
  const qc = useQueryClient();
  return useMemo(
    () => ({
      async run(action: PluginViewAction): Promise<PluginCommandRunResponse | null> {
        try {
          if (action.tool) {
            const res = await api.invokeTool(action.tool, {
              ...(action.input !== undefined ? { input: action.input } : {}),
              async_approval: true,
            });
            await qc.invalidateQueries({ queryKey: ["plugin-view-model"] });
            await qc.invalidateQueries({ queryKey: ["tool-approvals"] });
            return {
              plugin_id: pluginId,
              command: action.tool,
              mode: "tool",
              ok: res.status === "succeeded",
              output: res.output,
              message:
                res.status === "succeeded"
                  ? res.output_summary
                  : `${res.error_code ?? "TOOL_FAILED"}: ${res.error_message ?? res.status}`,
            };
          }
          if (action.command) {
            const res = await api.runPluginCommand(pluginId, action.command, { args: "" });
            await qc.invalidateQueries({ queryKey: ["plugin-view-model"] });
            return res;
          }
          return null;
        } catch (err) {
          return {
            plugin_id: pluginId,
            command: action.command ?? action.tool ?? action.id,
            mode: action.tool ? "tool" : "handler",
            ok: false,
            output: null,
            message: err instanceof Error ? err.message : String(err),
          };
        }
      },
      refresh(): void {
        void qc.invalidateQueries({ queryKey: ["plugin-view-model", pluginId, viewId] });
      },
    }),
    [qc, pluginId, viewId],
  );
}

function ActionButtons({
  actions,
  onRun,
}: {
  actions: PluginViewAction[];
  onRun: (action: PluginViewAction) => void;
}) {
  if (actions.length === 0) return null;
  return (
    <div data-testid="plugin-view-actions" className="flex flex-wrap items-center gap-1.5">
      {actions.map((action) => (
        <button
          key={action.id}
          type="button"
          data-testid={`plugin-view-action-${action.id}`}
          title={
            action.command
              ? `运行插件命令 ${action.command}`
              : action.tool
                ? `调用工具 ${action.tool}`
                : action.label
          }
          onClick={() => onRun(action)}
          className="inline-flex h-6 items-center gap-1 rounded border border-accent/50 bg-accent-soft px-2 text-2xs font-medium text-accent hover:bg-accent/15"
        >
          {action.label}
        </button>
      ))}
    </div>
  );
}

function DeclarativePluginView({
  pluginId,
  view,
  workdir,
}: {
  pluginId: string;
  view: PluginViewInfo;
  workdir: string | null;
}) {
  const modelQuery = usePluginViewModel({ pluginId, viewId: view.id, workdir });
  const runner = usePluginActionRunner(pluginId, view.id);
  const [actionNote, setActionNote] = useState<string | null>(null);

  const model: PluginDeclarativeViewModel | null = modelQuery.data?.model ?? null;

  useEffect(() => {
    if (!actionNote) return;
    const timer = window.setTimeout(() => setActionNote(null), 3200);
    return () => window.clearTimeout(timer);
  }, [actionNote]);

  const handleAction = async (action: PluginViewAction) => {
    const res = await runner.run(action);
    if (res) setActionNote(res.ok ? (res.message ?? "已执行") : (res.message ?? "执行失败"));
    runner.refresh();
  };

  return (
    <PluginViewErrorBoundary title={view.title}>
      <div data-testid={`plugin-view-declarative-${view.id}`} className="space-y-3">
        {(model?.title || model?.subtitle) && (
          <div className="border-b border-line pb-2">
            {model?.title && (
              <div data-testid="plugin-view-title" className="text-xs font-semibold text-ink">
                {model.title}
              </div>
            )}
            {model?.subtitle && (
              <div className="mt-0.5 truncate font-mono text-2xs text-ink-faint">
                {model.subtitle}
              </div>
            )}
          </div>
        )}

        {modelQuery.isLoading ? (
          <div className="py-8 text-center text-xs text-ink-faint">正在加载插件视图…</div>
        ) : modelQuery.isError ? (
          <div className="rounded-lg border border-danger/40 bg-danger-soft px-3 py-2.5 font-mono text-2xs text-danger">
            视图加载失败：{modelQuery.error instanceof Error ? modelQuery.error.message : String(modelQuery.error)}
          </div>
        ) : (
          <div data-testid="plugin-view-sections" className="space-y-3">
            {(model?.sections ?? []).map((section, idx) => (
              <SectionShell key={idx} section={section}>
                <DeclarativeSection section={section} />
              </SectionShell>
            ))}
          </div>
        )}

        {actionNote && (
          <div
            data-testid="plugin-view-action-note"
            className="rounded-md border border-info/35 bg-info-soft px-2.5 py-1.5 font-mono text-2xs text-info"
          >
            {actionNote}
          </div>
        )}

        {model?.actions && model.actions.length > 0 && (
          <ActionButtons actions={model.actions} onRun={(action) => void handleAction(action)} />
        )}

        <button
          type="button"
          data-testid={`plugin-view-refresh-${view.id}`}
          onClick={() => runner.refresh()}
          className="inline-flex h-6 items-center gap-1 rounded border border-line bg-surface px-2 text-2xs text-ink-muted hover:text-ink"
        >
          <RefreshCw className={`h-3 w-3 ${modelQuery.isFetching ? "animate-spin" : ""}`} />
          刷新视图
        </button>
      </div>
    </PluginViewErrorBoundary>
  );
}

// ---------------------------------------------------------------------------
// Shadow DOM Web Component host
// ---------------------------------------------------------------------------

/** Semantic tokens synced into the shadow host so plugin CSS always themes correctly. */
const THEME_TOKENS = [
  "--tk-ink",
  "--tk-rail",
  "--tk-paper",
  "--tk-surface",
  "--tk-elev",
  "--tk-line",
  "--tk-line-strong",
  "--tk-accent",
  "--tk-accent-deep",
  "--tk-accent-soft",
  "--tk-on-accent",
  "--tk-success",
  "--tk-success-soft",
  "--tk-warning",
  "--tk-warning-soft",
  "--tk-danger",
  "--tk-danger-soft",
  "--tk-info",
  "--tk-info-soft",
  "--tk-neutral",
  "--tk-neutral-soft",
  "--tk-scrim",
] as const;

function collectThemeTokens(): Record<string, string> {
  const computed = getComputedStyle(document.documentElement);
  const out: Record<string, string> = {};
  for (const token of THEME_TOKENS) {
    const value = computed.getPropertyValue(token).trim();
    if (value) out[token] = value;
  }
  return out;
}

function syncThemeTokens(shadowHost: HTMLElement): void {
  for (const [token, value] of Object.entries(collectThemeTokens())) {
    shadowHost.style.setProperty(token, value);
  }
}

/** Base styles inside the shadow root: tokens only, no hardcoded colors. */
const SHADOW_BASE_CSS = `
:host { display: block; }
.cfx-plugin-wc-root {
  color: rgb(var(--tk-ink));
  background: rgb(var(--tk-paper));
  border: 1px solid rgb(var(--tk-line));
  border-radius: 8px;
  padding: 10px;
  min-height: 44px;
  font-size: 12px;
  line-height: 1.5;
  box-sizing: border-box;
}
`;

/** Scoped bridge surface handed to the mounted custom element. */
export interface PluginWebComponentBridge {
  pluginId: string;
  invokeTool: (
    name: string,
    input: Record<string, unknown>,
  ) => Promise<{ ok: boolean; message: string | null }>;
  runCommand: (
    commandName: string,
    args?: string,
  ) => Promise<{ ok: boolean; message: string | null }>;
  getThemeTokens: () => Record<string, string>;
}

type WebComponentElement = HTMLElement & { conflux?: PluginWebComponentBridge };

interface WebComponentPluginViewProps {
  pluginId: string;
  view: PluginViewInfo;
  workdir: string | null;
  /** Injectable ESM loader (tests); defaults to a native dynamic import. */
  loadModule?: (url: string) => Promise<unknown>;
}

function WebComponentPluginView({
  pluginId,
  view,
  workdir,
  loadModule,
}: WebComponentPluginViewProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const runner = usePluginActionRunner(pluginId, view.id);
  const [reloadNonce, setReloadNonce] = useState(0);
  // Async load failures cannot propagate through the ErrorBoundary (they are
  // not render-phase errors), so they surface through explicit state instead.
  const [failed, setFailed] = useState<string | null>(null);

  const bridge = useMemo<PluginWebComponentBridge>(
    () => ({
      pluginId,
      invokeTool: async (name, input) => {
        const res = await runner.run({ id: `bridge-tool-${name}`, label: name, tool: name, input });
        return { ok: res?.ok ?? false, message: res?.message ?? null };
      },
      runCommand: async (commandName, args = "") => {
        try {
          const res = await api.runPluginCommand(pluginId, commandName, { args });
          return { ok: res.ok, message: res.message };
        } catch (err) {
          return { ok: false, message: err instanceof Error ? err.message : String(err) };
        }
      },
      getThemeTokens: collectThemeTokens,
    }),
    [pluginId, runner],
  );

  useEffect(() => {
    const hostEl = hostRef.current;
    const tagName = view.tagName ?? "";
    if (!hostEl || !tagName || !view.uiFile) return;
    let disposed = false;
    // attachShadow({ mode: "open" }) keeps the plugin's DOM/CSS isolated from
    // the app while custom properties still inherit through the boundary.
    const shadow = hostEl.shadowRoot ?? hostEl.attachShadow({ mode: "open" });
    shadow.innerHTML = "";
    const style = document.createElement("style");
    style.textContent = SHADOW_BASE_CSS;
    shadow.appendChild(style);
    const mount = document.createElement("div");
    mount.className = "cfx-plugin-wc-root";
    shadow.appendChild(mount);
    // Pin the current semantic tokens onto the shadow host explicitly and
    // re-sync live whenever the active theme changes on <html>.
    syncThemeTokens(hostEl);
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined") {
      observer = new MutationObserver(() => {
        if (!disposed) syncThemeTokens(hostEl);
      });
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme", "style", "class"],
      });
    }

    const baseAssetUrl = apiUrl(api.pluginViewAssetUrl(pluginId, view.id));
    const assetUrl = reloadNonce > 0 ? `${baseAssetUrl}?v=${reloadNonce}` : baseAssetUrl;
    const loader = loadModule ?? ((url: string) => import(/* @vite-ignore */ url));
    setFailed(null);
    void loader(assetUrl)
      .then(() => {
        if (disposed) return;
        if (typeof customElements === "undefined" || customElements.get(tagName) === undefined) {
          throw new Error(`插件模块未注册自定义元素 <${tagName}>`);
        }
        const el = document.createElement(tagName) as WebComponentElement;
        el.conflux = bridge;
        el.setAttribute("data-workdir", workdir ?? "");
        el.setAttribute("data-plugin", pluginId);
        mount.appendChild(el);
      })
      .catch((err: unknown) => {
        if (disposed) return;
        setFailed(err instanceof Error ? err.message : String(err));
      });

    return () => {
      disposed = true;
      observer?.disconnect();
      shadow.innerHTML = "";
    };
  }, [pluginId, view.id, view.tagName, view.uiFile, workdir, bridge, loadModule, reloadNonce]);

  return (
    <PluginViewErrorBoundary title={view.title}>
      <div data-testid={`plugin-view-web-component-${view.id}`}>
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="font-mono text-2xs text-ink-faint">
            &lt;{view.tagName}&gt; · Web Component 视图（已信任插件）
          </span>
          <button
            type="button"
            data-testid={`plugin-view-wc-reload-${view.id}`}
            onClick={() => setReloadNonce((n) => n + 1)}
            className="inline-flex h-6 items-center gap-1 rounded border border-line bg-surface px-2 text-2xs text-ink-muted hover:text-ink"
          >
            <RefreshCw className="h-3 w-3" />
            重新挂载
          </button>
        </div>
        {failed !== null && (
          <div
            data-testid="plugin-view-error"
            className="flex flex-col items-start gap-1.5 rounded-lg border border-danger/40 bg-danger-soft px-3.5 py-3"
          >
            <div className="flex items-center gap-1.5 text-xs font-semibold text-danger">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              {view.title}挂载失败
            </div>
            <div className="font-mono text-2xs leading-relaxed text-danger">{failed}</div>
          </div>
        )}
        {/* The plugin's custom element lives inside this host's open shadow root. */}
        <div
          ref={hostRef}
          data-testid={`plugin-view-shadow-host-${view.id}`}
          className={failed !== null ? "hidden" : "block"}
        />
      </div>
    </PluginViewErrorBoundary>
  );
}

// ---------------------------------------------------------------------------
// Public renderer
// ---------------------------------------------------------------------------

export interface PluginViewRendererProps {
  pluginId: string;
  view: PluginViewInfo;
  workdir?: string | null;
  /** Injectable ESM loader for tests; production uses native dynamic import. */
  loadModule?: (url: string) => Promise<unknown>;
}

export function PluginViewRenderer({
  pluginId,
  view,
  workdir = null,
  loadModule,
}: PluginViewRendererProps) {
  const safeWorkdir = typeof workdir === "string" && workdir.trim() ? workdir.trim() : null;
  if (view.renderer === "web-component") {
    return (
      <WebComponentPluginView
        pluginId={pluginId}
        view={view}
        workdir={safeWorkdir}
        {...(loadModule !== undefined ? { loadModule } : {})}
      />
    );
  }
  return <DeclarativePluginView pluginId={pluginId} view={view} workdir={safeWorkdir} />;
}
