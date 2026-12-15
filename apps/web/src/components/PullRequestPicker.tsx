import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { PrSummary } from "@conflux/shared";
import { GitBranch, GitPullRequest, RefreshCw } from "lucide-react";
import { api } from "../api";
import { formatRelativeTime } from "../picker-utils";
import { PickerEmpty, PickerFilters, PickerSelect } from "./PickerControls";

export function usePulls(threadId: string | null) {
  const [limit, setLimit] = useState(100);
  const [selection, select] = useState<PrSummary | null>(null);
  const result = useQuery({
    queryKey: ["thread-pulls", threadId, limit],
    queryFn: () => api.listPulls(threadId!, limit),
    enabled: !!threadId,
    staleTime: 30_000,
    placeholderData: (previous) => previous,
    retry: false,
  });
  const pulls = result.data?.pulls ?? [];
  const selected = pulls.find((p) => p.url === selection?.url);
  return { result, pulls, select, selected, more: () => setLimit(limit + 100) };
}

export function PullRequestPicker({
  model,
  currentUrl,
  action,
}: {
  model: ReturnType<typeof usePulls>;
  currentUrl?: string;
  action?: React.ReactNode;
}) {
  const { result, pulls, select, selected } = model;
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("open");
  const [base, setBase] = useState("all");
  const [compact, setCompact] = useState(false);
  const root = useRef<HTMLElement>(null);
  const needle = query.trim().toLowerCase();
  const matches = pulls.filter(
    (p) =>
      (status === "all" || p.state.toLowerCase() === status) &&
      (base === "all" || p.baseRefName === base) &&
      [p.title, "#" + p.number, p.headRefName, p.baseRefName].some((s) => s.toLowerCase().includes(needle)),
  );
  const active = matches.find((p) => p.url === currentUrl);
  const head = pulls.find((p) => p.url === currentUrl);
  useEffect(() => {
    const card = root.current?.previousElementSibling;
    if (!card || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => {
      setCompact(!entry.isIntersecting && entry.boundingClientRect.bottom <= (entry.rootBounds?.top ?? 0));
    });
    observer.observe(card);
    return () => observer.disconnect();
  }, []);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (list.current) list.current.scrollTop = 0;
  }, [query, status, base]);
  const clear = () => {
    setQuery("");
    setStatus("open");
    setBase("all");
    select(null);
  };
  return (
    <section ref={root} data-testid="workspace-pr-list" className="relative min-w-0 shrink-0 space-y-2">
      {compact && head && (
        <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-line bg-elev px-3 py-2 text-xs shadow-card">
          <span className="font-medium">#{head.number}</span>
          <span className="min-w-16 flex-1 truncate" title={head.title}>
            {head.title}
          </span>
          {action}
        </div>
      )}
      <div className="flex items-center justify-between text-xs font-semibold">
        Pull Requests
        <button
          title="刷新 PR 列表"
          onClick={() => void result.refetch()}
          className="rounded p-1 hover:bg-tile-hover"
        >
          <RefreshCw size={13} className={result.isFetching ? "animate-spin" : ""} />
        </button>
      </div>
      <PickerFilters
        query={query}
        placeholder="搜索 PR 标题、编号、分支"
        onSearch={setQuery}
        onDown={() => list.current?.querySelector("button")?.focus()}
      >
        <PickerSelect
          label="PR 状态"
          value={status}
          onChange={setStatus}
          options={["all", "open", "merged", "closed"].map((value) => ({
            value,
            label: value === "all" ? "全部状态" : value.toUpperCase(),
            icon: <GitPullRequest size={14} />,
          }))}
        />
        <PickerSelect
          label="目标分支"
          value={base}
          onChange={setBase}
          options={[
            { value: "all", label: "全部分支", icon: <GitBranch size={14} /> },
            ...Array.from(new Set(pulls.map((p) => p.baseRefName)))
              .sort()
              .map((value) => ({
                value,
                label: value,
                icon: <GitBranch size={14} />,
              })),
          ]}
        />
      </PickerFilters>
      <div
        className="max-h-80 divide-y divide-line overflow-y-auto rounded-lg border border-line bg-paper"
        ref={list}
      >
        {result.isLoading ? (
          <div className="p-4 text-center text-xs">正在加载 PR…</div>
        ) : result.error ? (
          <PickerEmpty title={result.error.message} action="重试" onClick={() => void result.refetch()} />
        ) : !matches.length ? (
          <PickerEmpty title="没有匹配的 PR" action="清除筛选" onClick={clear} />
        ) : (
          matches.map((p) => (
            <button
              type="button"
              key={p.url}
              aria-pressed={p === active}
              className={"picker-row " + (p === active ? "bg-tile-active" : "")}
              onClick={() => select(p)}
              onKeyDown={(e) => {
                if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
                e.preventDefault();
                const row =
                  e.key === "ArrowDown"
                    ? e.currentTarget.nextElementSibling
                    : e.currentTarget.previousElementSibling;
                if (row instanceof HTMLElement) {
                  row.focus();
                  row.scrollIntoView?.({ block: "nearest" });
                  row.click();
                }
              }}
            >
              <GitPullRequest size={14} className="shrink-0 text-ink-muted" />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium" title={p.title}>
                  #{p.number} {p.title}
                </span>
                <span className="block truncate text-2xs text-ink-muted">
                  {p.headRefName} → {p.baseRefName} · {formatRelativeTime(p.updatedAt)}
                </span>
              </span>
              <span className="text-2xs text-ink-muted">{p.isDraft ? "Draft" : p.state}</span>
            </button>
          ))
        )}
      </div>
      {result.data?.more && (
        <button className="w-full text-xs text-ink-muted" disabled={result.isFetching} onClick={model.more}>
          加载更多 PR
        </button>
      )}
      {selected && (
        <button className="text-xs text-ink-muted hover:underline" onClick={() => select(null)}>
          返回当前分支
        </button>
      )}
    </section>
  );
}
