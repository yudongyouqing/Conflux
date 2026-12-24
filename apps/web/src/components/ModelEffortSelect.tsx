import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, ChevronRight } from "lucide-react";

export interface ModelEffortOption {
  value: string;
  label: string;
  description?: string;
  efforts?: string[];
  defaultEffort?: string | null;
}

interface ModelEffortSelectProps {
  options: ModelEffortOption[];
  modelValue: string;
  effortValue: string;
  onChange: (nextModel: string, nextEffort: string) => void;
  icon?: ReactNode;
  ariaLabel: string;
  /** Kept for API compatibility; no native `title` tooltip renders (double-tooltip with hover cards). */
  title?: string;
  testId?: string;
  placement?: "top" | "bottom";
  align?: "left" | "right";
  fullWidth?: boolean;
  disabled?: boolean;
  buttonRef?: RefObject<HTMLButtonElement>;
}

export function formatEffortLabel(lvl: string): string {
  const normalized = lvl.trim().toLowerCase();
  if (!normalized) return "";
  if (normalized === "xhigh") return "XHigh";
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

/**
 * Compact 3-bar reasoning depth glyph rendered beside each effort option in the
 * level-2 flyout submenu. Uses pure theme `currentColor` so it adapts to every
 * Conflux theme automatically.
 */
function EffortBarsGlyph({ level, index, total }: { level: string; index: number; total: number }) {
  const normalized = level.trim().toLowerCase();
  let activeBars = 2;
  if (normalized === "none" || normalized === "off" || normalized === "minimal") {
    activeBars = 0;
  } else if (normalized === "low") {
    activeBars = 1;
  } else if (normalized === "medium" || normalized === "med") {
    activeBars = 2;
  } else if (normalized === "high") {
    activeBars = 3;
  } else if (normalized === "xhigh" || normalized === "max") {
    activeBars = 4;
  } else if (total > 1) {
    activeBars = Math.max(1, Math.min(4, Math.round(((index + 1) / total) * 4)));
  }

  const barCount = total >= 4 || activeBars >= 4 ? 4 : 3;
  const heights = barCount === 4 ? [4, 7, 10, 12] : [5, 8, 12];

  return (
    <span className="inline-flex h-3 w-3.5 shrink-0 items-end gap-[1.5px]" aria-hidden="true">
      {heights.map((h, i) => (
        <span
          key={i}
          style={{ height: `${h}px` }}
          className={`w-[2px] rounded-full transition-opacity ${
            i < activeBars ? "bg-current opacity-85" : "bg-current opacity-20"
          }`}
        />
      ))}
    </span>
  );
}

const SUBMENU_CLOSE_DELAY_MS = 140;

/**
 * Antigravity-style two-level cascading compound dropdown for selecting
 * `Model ▸ Thinking Effort` from a single compact trigger pill.
 *
 * - Level 1 lists available models. Models with effort levels show a trailing
 *   chevron (plus the active effort pill on the selected model) and fly out a
 *   Level 2 submenu to the right (or left when near the viewport edge) on hover,
 *   click, or `ArrowRight`.
 * - Clicking a Level 2 effort option commits `(model, effort)` in one action
 *   and closes both popovers.
 * - Clicking a model without efforts immediately commits `(model, "")`.
 */
export function ModelEffortSelect({
  options,
  modelValue,
  effortValue,
  onChange,
  icon,
  ariaLabel,
  testId,
  placement = "top",
  align = "left",
  fullWidth = false,
  disabled = false,
  buttonRef,
}: ModelEffortSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [openSubModel, setOpenSubModel] = useState<string | null>(null);
  const [activeSubIdx, setActiveSubIdx] = useState(0);
  const [subFocused, setSubFocused] = useState(false);
  const [triggerRect, setTriggerRect] = useState<DOMRect | null>(null);
  const [menuRect, setMenuRect] = useState<DOMRect | null>(null);
  const [subAnchorTop, setSubAnchorTop] = useState<number | null>(null);

  const internalRef = useRef<HTMLButtonElement>(null);
  const triggerRef = buttonRef ?? internalRef;
  const menuRef = useRef<HTMLDivElement>(null);
  const subMenuRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const closeSubTimerRef = useRef<number | null>(null);

  const selectedOption = options.find((o) => o.value === modelValue) ?? options[0];
  const selectedEfforts = selectedOption?.efforts ?? [];
  const displayedEffort =
    selectedEfforts.length > 0
      ? effortValue && selectedEfforts.includes(effortValue)
        ? effortValue
        : selectedOption?.defaultEffort && selectedEfforts.includes(selectedOption.defaultEffort)
          ? selectedOption.defaultEffort
          : selectedEfforts[0]
      : "";

  const clearSubTimer = useCallback(() => {
    if (closeSubTimerRef.current !== null) {
      window.clearTimeout(closeSubTimerRef.current);
      closeSubTimerRef.current = null;
    }
  }, []);

  const closeAll = useCallback(
    (restoreFocus = false) => {
      clearSubTimer();
      setOpen(false);
      setOpenSubModel(null);
      setSubFocused(false);
      if (restoreFocus) {
        triggerRef.current?.focus();
      }
    },
    [clearSubTimer, triggerRef],
  );

  const resolveDefaultEffort = useCallback(
    (opt: ModelEffortOption): string => {
      const efforts = opt.efforts ?? [];
      if (efforts.length === 0) return "";
      if (opt.value === modelValue && effortValue && efforts.includes(effortValue)) {
        return effortValue;
      }
      if (opt.defaultEffort && efforts.includes(opt.defaultEffort)) {
        return opt.defaultEffort;
      }
      if (effortValue && efforts.includes(effortValue)) {
        return effortValue;
      }
      return efforts[0] ?? "";
    },
    [effortValue, modelValue],
  );

  const openSubmenuFor = useCallback(
    (opt: ModelEffortOption, focusSub = false) => {
      clearSubTimer();
      const efforts = opt.efforts ?? [];
      if (efforts.length === 0) {
        setOpenSubModel(null);
        setSubFocused(false);
        return;
      }
      const rowEl = rowRefs.current.get(opt.value);
      if (rowEl) {
        setSubAnchorTop(rowEl.getBoundingClientRect().top);
      }
      if (menuRef.current) {
        setMenuRect(menuRef.current.getBoundingClientRect());
      }
      const preferredEffort = resolveDefaultEffort(opt);
      const effortIdx = Math.max(0, efforts.indexOf(preferredEffort));
      setOpenSubModel(opt.value);
      setActiveSubIdx(effortIdx);
      setSubFocused(focusSub);
    },
    [clearSubTimer, resolveDefaultEffort],
  );

  const scheduleSubmenuClose = useCallback(() => {
    clearSubTimer();
    closeSubTimerRef.current = window.setTimeout(() => {
      setOpenSubModel(null);
      setSubFocused(false);
      closeSubTimerRef.current = null;
    }, SUBMENU_CLOSE_DELAY_MS);
  }, [clearSubTimer]);

  const openMenu = () => {
    if (disabled || options.length === 0) return;
    const r = triggerRef.current?.getBoundingClientRect() ?? null;
    setTriggerRect(r);
    const idx = Math.max(
      0,
      options.findIndex((o) => o.value === modelValue),
    );
    setActiveIdx(idx);
    setOpenSubModel(null);
    setSubFocused(false);
    setOpen(true);
  };

  useEffect(() => {
    return () => clearSubTimer();
  }, [clearSubTimer]);

  // Measure Level 1 menu once the portal mounts so Level 2 knows exact bounds.
  useEffect(() => {
    if (!open || !menuRef.current) return;
    setMenuRect(menuRef.current.getBoundingClientRect());
  }, [open]);

  const activeSubOption = openSubModel
    ? options.find((o) => o.value === openSubModel && (o.efforts?.length ?? 0) > 0) ?? null
    : null;
  const activeSubEfforts = activeSubOption?.efforts ?? [];

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (triggerRef.current && triggerRef.current.contains(target)) ||
        (menuRef.current && menuRef.current.contains(target)) ||
        (subMenuRef.current && subMenuRef.current.contains(target))
      ) {
        return;
      }
      closeAll(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        // Consume Escape here: dismissing this menu must not also close an
        // ancestor modal (e.g. NewWorkspaceModal) that listens for Escape.
        e.stopPropagation();
        if (subFocused && openSubModel) {
          setSubFocused(false);
          setOpenSubModel(null);
        } else {
          closeAll(true);
        }
        return;
      }

      if (subFocused && activeSubOption && activeSubEfforts.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setActiveSubIdx((i) => (i + 1) % activeSubEfforts.length);
        } else if (e.key === "ArrowUp") {
          e.preventDefault();
          setActiveSubIdx((i) => (i - 1 + activeSubEfforts.length) % activeSubEfforts.length);
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          setSubFocused(false);
          setOpenSubModel(null);
        } else if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          const pickedEffort = activeSubEfforts[activeSubIdx];
          if (pickedEffort) {
            onChange(activeSubOption.value, pickedEffort);
            closeAll(true);
          }
        }
        return;
      }

      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => {
          const next = (i + 1) % options.length;
          const nextOpt = options[next];
          if (openSubModel && nextOpt) {
            if ((nextOpt.efforts?.length ?? 0) > 0) {
              openSubmenuFor(nextOpt, false);
            } else {
              setOpenSubModel(null);
            }
          }
          return next;
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => {
          const next = (i - 1 + options.length) % options.length;
          const nextOpt = options[next];
          if (openSubModel && nextOpt) {
            if ((nextOpt.efforts?.length ?? 0) > 0) {
              openSubmenuFor(nextOpt, false);
            } else {
              setOpenSubModel(null);
            }
          }
          return next;
        });
      } else if (e.key === "ArrowRight") {
        const current = options[activeIdx];
        if (current && (current.efforts?.length ?? 0) > 0) {
          e.preventDefault();
          openSubmenuFor(current, true);
        }
      } else if (e.key === "Enter") {
        e.preventDefault();
        const picked = options[activeIdx];
        if (!picked) return;
        if ((picked.efforts?.length ?? 0) > 0) {
          openSubmenuFor(picked, true);
        } else {
          onChange(picked.value, "");
          closeAll(true);
        }
      }
    };

    const onViewportChange = () => closeAll(false);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onViewportChange);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [
    open,
    activeIdx,
    activeSubIdx,
    activeSubOption,
    activeSubEfforts,
    subFocused,
    openSubModel,
    options,
    onChange,
    closeAll,
    openSubmenuFor,
    triggerRef,
  ]);

  useEffect(() => {
    if (!open) return;
    const el = menuRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    el?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIdx]);

  const computeMenuStyle = (): React.CSSProperties => {
    if (!triggerRect) return { left: 12, bottom: 60 };
    const menuWidth = Math.max(triggerRect.width, 232);
    const spaceAbove = triggerRect.top;
    const spaceBelow = window.innerHeight - triggerRect.bottom;
    const preferTop =
      placement === "top"
        ? spaceAbove > 180 || spaceAbove > spaceBelow
        : spaceBelow < 180 && spaceAbove > spaceBelow;
    const rawLeft = align === "right" ? triggerRect.right - menuWidth : triggerRect.left;
    const left = Math.max(10, Math.min(rawLeft, window.innerWidth - menuWidth - 10));
    if (preferTop) {
      return {
        left,
        bottom: window.innerHeight - triggerRect.top + 8,
        minWidth: menuWidth,
        maxWidth: Math.min(300, window.innerWidth - 20),
      };
    }
    return {
      left,
      top: triggerRect.bottom + 8,
      minWidth: menuWidth,
      maxWidth: Math.min(300, window.innerWidth - 20),
    };
  };

  const computeSubMenuLayout = (): { style: React.CSSProperties; side: "right" | "left" } => {
    const subWidth = 156;
    const gap = 6;
    const parentRight = menuRect?.right ?? (triggerRect ? triggerRect.left + 232 : 244);
    const parentLeft = menuRect?.left ?? (triggerRect ? triggerRect.left : 12);
    const fitsRight = parentRight + gap + subWidth <= window.innerWidth - 10;
    const side: "right" | "left" = fitsRight ? "right" : "left";
    const left = fitsRight
      ? parentRight + gap
      : Math.max(10, parentLeft - subWidth - gap);

    const estimatedHeight = Math.min(260, 34 + activeSubEfforts.length * 36);
    const rawTop = (subAnchorTop ?? menuRect?.top ?? 80) - 6;
    const top = Math.max(10, Math.min(rawTop, window.innerHeight - estimatedHeight - 10));

    return {
      side,
      style: {
        left,
        top,
        minWidth: subWidth,
        maxWidth: 210,
      },
    };
  };

  const subLayout = activeSubOption ? computeSubMenuLayout() : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        data-testid={testId}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => (open ? closeAll(false) : openMenu())}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openMenu();
          }
        }}
        className={`inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors disabled:opacity-45 ${
          fullWidth ? "w-full justify-between" : "max-w-[250px]"
        } ${
          open
            ? "border-line-strong/80 bg-tile-active text-ink"
            : "border-line/70 bg-elev/80 text-ink-muted hover:bg-tile-hover hover:text-ink"
        }`}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {icon && <span className="shrink-0 opacity-75">{icon}</span>}
          <span className="truncate">{selectedOption?.label ?? ""}</span>
          {displayedEffort && (
            <span
              data-testid={testId ? `${testId}-effort-badge` : undefined}
              className="inline-flex shrink-0 items-center gap-1 text-2xs font-normal text-ink-faint"
            >
              <span aria-hidden="true" className="h-2.5 w-px shrink-0 bg-line-strong/70" />
              <EffortBarsGlyph
                level={displayedEffort}
                index={selectedEfforts.indexOf(displayedEffort)}
                total={selectedEfforts.length}
              />
              {formatEffortLabel(displayedEffort)}
            </span>
          )}
        </span>
        <ChevronDown
          className={`h-3 w-3 shrink-0 opacity-60 transition-transform duration-150 ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            {/* Level 1: Model picker */}
            <div
              ref={menuRef}
              role="menu"
              aria-label={ariaLabel}
              data-testid={testId ? `${testId}-menu` : undefined}
              style={computeMenuStyle()}
              onMouseEnter={clearSubTimer}
              onMouseLeave={scheduleSubmenuClose}
              onScroll={() => {
                if (activeSubOption) {
                  const rowEl = rowRefs.current.get(activeSubOption.value);
                  if (rowEl) setSubAnchorTop(rowEl.getBoundingClientRect().top);
                }
              }}
              className="cfx-glass-overlay fixed z-[70] max-h-72 overflow-y-auto overscroll-contain rounded-xl border border-line-strong/80 p-1.5 shadow-overlay"
            >
              {options.map((opt, idx) => {
                const isSelectedModel = opt.value === modelValue;
                const hasEfforts = (opt.efforts?.length ?? 0) > 0;
                const isSubOpen = openSubModel === opt.value;
                const isActive = idx === activeIdx || isSubOpen;

                return (
                  <button
                    key={opt.value}
                    ref={(el) => {
                      if (el) rowRefs.current.set(opt.value, el);
                      else rowRefs.current.delete(opt.value);
                    }}
                    type="button"
                    role="menuitem"
                    aria-haspopup={hasEfforts ? "menu" : undefined}
                    aria-expanded={hasEfforts ? isSubOpen : undefined}
                    data-active={isActive ? "true" : undefined}
                    data-testid={testId ? `${testId}-option-${opt.value}` : undefined}
                    onMouseEnter={() => {
                      clearSubTimer();
                      setActiveIdx(idx);
                      setSubFocused(false);
                      if (hasEfforts) {
                        openSubmenuFor(opt, false);
                      } else {
                        setOpenSubModel(null);
                      }
                    }}
                    onClick={() => {
                      if (hasEfforts) {
                        // Clicking a model row with efforts only pins its effort
                        // submenu open — the commit happens on a Level 2 effort
                        // click, so a click right after hovering never commits a
                        // surprising default effort and closes the menu.
                        setActiveIdx(idx);
                        openSubmenuFor(opt, true);
                      } else {
                        onChange(opt.value, "");
                        closeAll(true);
                      }
                    }}
                    className={`flex w-full items-center justify-between gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                      isActive
                        ? "bg-tile-active text-ink"
                        : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                    }`}
                  >
                    <span className="min-w-0 flex-1">
                      <span
                        className={`block truncate text-xs ${
                          isSelectedModel ? "font-semibold text-ink" : "font-medium text-ink"
                        }`}
                      >
                        {opt.label}
                      </span>
                      {opt.description && (
                        <span className="mt-0.5 block text-2xs leading-snug text-ink-faint">
                          {opt.description}
                        </span>
                      )}
                    </span>

                    <span className="inline-flex shrink-0 items-center gap-1.5">
                      {hasEfforts ? (
                        <>
                          {isSelectedModel && displayedEffort && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-accent-soft px-1.5 py-0.5 text-2xs font-medium text-accent">
                              <EffortBarsGlyph
                                level={displayedEffort}
                                index={selectedEfforts.indexOf(displayedEffort)}
                                total={selectedEfforts.length}
                              />
                              {formatEffortLabel(displayedEffort)}
                            </span>
                          )}
                          <ChevronRight
                            className={`h-3.5 w-3.5 transition-opacity ${
                              isSubOpen ? "text-ink opacity-90" : "opacity-50"
                            }`}
                          />
                        </>
                      ) : isSelectedModel ? (
                        <Check className="h-3.5 w-3.5 text-ink" />
                      ) : null}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* Level 2: Cascading thinking-effort submenu */}
            {activeSubOption && activeSubEfforts.length > 0 && subLayout && (
              <div
                ref={subMenuRef}
                role="menu"
                aria-label={`${activeSubOption.label} 思考强度`}
                data-testid={testId ? `${testId}-effort-submenu` : undefined}
                style={subLayout.style}
                onMouseEnter={clearSubTimer}
                onMouseLeave={scheduleSubmenuClose}
                className="cfx-glass-overlay fixed z-[75] rounded-xl border border-line-strong/80 p-1.5 shadow-overlay"
              >
                {/* Invisible hover bridge between Level 1 and Level 2 to prevent diagonal gap flicker */}
                <div
                  aria-hidden="true"
                  className={`pointer-events-auto absolute top-0 bottom-0 w-2.5 ${
                    subLayout.side === "right" ? "-left-2.5" : "-right-2.5"
                  }`}
                />
                <div className="flex items-center gap-1.5 px-2.5 pb-1 pt-0.5 text-2xs font-medium text-ink-faint">
                  <span className="truncate">{activeSubOption.label}</span>
                  <span aria-hidden="true" className="h-2 w-px shrink-0 bg-line-strong/70" />
                  <span className="shrink-0">思考强度</span>
                </div>
                {activeSubEfforts.map((lvl, idx) => {
                  const isCurrentSelection =
                    activeSubOption.value === modelValue && lvl === displayedEffort;
                  const isSubActive = subFocused && idx === activeSubIdx;
                  return (
                    <button
                      key={lvl}
                      type="button"
                      role="menuitemradio"
                      aria-checked={isCurrentSelection}
                      data-active={isSubActive ? "true" : undefined}
                      data-testid={testId ? `${testId}-effort-${lvl}` : undefined}
                      onMouseEnter={() => {
                        clearSubTimer();
                        setSubFocused(true);
                        setActiveSubIdx(idx);
                      }}
                      onClick={() => {
                        onChange(activeSubOption.value, lvl);
                        closeAll(true);
                      }}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                        isSubActive
                          ? "bg-tile-active text-ink"
                          : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                      }`}
                    >
                      <span className="inline-flex items-center gap-2">
                        <EffortBarsGlyph level={lvl} index={idx} total={activeSubEfforts.length} />
                        <span className={isCurrentSelection ? "font-semibold text-ink" : "font-medium text-ink"}>
                          {formatEffortLabel(lvl)}
                        </span>
                      </span>
                      <Check
                        className={`h-3.5 w-3.5 shrink-0 text-ink transition-opacity ${
                          isCurrentSelection ? "opacity-100" : "opacity-0"
                        }`}
                      />
                    </button>
                  );
                })}
              </div>
            )}
          </>,
          document.body,
        )}
    </>
  );
}
