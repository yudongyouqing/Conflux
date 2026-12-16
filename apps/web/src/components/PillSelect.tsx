import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

export interface PillSelectOption {
  value: string;
  label: string;
  description?: string;
}

interface PillSelectProps {
  options: PillSelectOption[];
  value: string;
  onChange: (value: string) => void;
  icon?: ReactNode;
  ariaLabel: string;
  /** Kept for API compatibility; no native `title` tooltip renders (double-tooltip with hover cards). */
  title?: string;
  testId?: string;
  placement?: "top" | "bottom";
  align?: "left" | "right";
  tone?: "default" | "warning";
  fullWidth?: boolean;
  disabled?: boolean;
  buttonRef?: RefObject<HTMLButtonElement>;
}

/**
 * ChatGPT / Antigravity style frosted-glass popover selector replacing native
 * OS `<select>` menus. Renders via portal so it never clips inside modals or
 * overflow-hidden containers, and supports full keyboard navigation.
 */
export function PillSelect({
  options,
  value,
  onChange,
  icon,
  ariaLabel,
  testId,
  placement = "top",
  align = "left",
  tone = "default",
  fullWidth = false,
  disabled = false,
  buttonRef,
}: PillSelectProps) {
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const internalRef = useRef<HTMLButtonElement>(null);
  const triggerRef = buttonRef ?? internalRef;
  const menuRef = useRef<HTMLDivElement>(null);

  const selectedOption = options.find((o) => o.value === value) ?? options[0];

  const openMenu = () => {
    if (disabled || options.length === 0) return;
    const r = triggerRef.current?.getBoundingClientRect() ?? null;
    setRect(r);
    const idx = Math.max(
      0,
      options.findIndex((o) => o.value === value),
    );
    setActiveIdx(idx);
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (triggerRef.current && triggerRef.current.contains(target)) ||
        (menuRef.current && menuRef.current.contains(target))
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        // Consume Escape here: dismissing this menu must not also close an
        // ancestor modal (e.g. NewWorkspaceModal) that listens for Escape.
        e.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveIdx((i) => (i + 1) % options.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveIdx((i) => (i - 1 + options.length) % options.length);
      } else if (e.key === "Enter") {
        e.preventDefault();
        const picked = options[activeIdx];
        if (picked) {
          onChange(picked.value);
          setOpen(false);
          triggerRef.current?.focus();
        }
      }
    };
    const onViewportChange = () => setOpen(false);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onViewportChange);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onViewportChange);
    };
  }, [open, activeIdx, options, onChange]);

  useEffect(() => {
    if (!open) return;
    const el = menuRef.current?.querySelector<HTMLElement>('[data-active="true"]');
    el?.scrollIntoView?.({ block: "nearest" });
  }, [open, activeIdx]);

  const computeMenuStyle = (): React.CSSProperties => {
    if (!rect) return { left: 12, bottom: 60 };
    const menuWidth = Math.max(rect.width, options.some((o) => o.description) ? 248 : 188);
    const spaceAbove = rect.top;
    const spaceBelow = window.innerHeight - rect.bottom;
    const preferTop = placement === "top" ? spaceAbove > 180 || spaceAbove > spaceBelow : spaceBelow < 180 && spaceAbove > spaceBelow;
    const rawLeft = align === "right" ? rect.right - menuWidth : rect.left;
    const left = Math.max(10, Math.min(rawLeft, window.innerWidth - menuWidth - 10));
    if (preferTop) {
      return {
        left,
        bottom: window.innerHeight - rect.top + 8,
        minWidth: menuWidth,
        maxWidth: Math.min(300, window.innerWidth - 20),
      };
    }
    return {
      left,
      top: rect.bottom + 8,
      minWidth: menuWidth,
      maxWidth: Math.min(300, window.innerWidth - 20),
    };
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        data-testid={testId}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => (open ? setOpen(false) : openMenu())}
        onKeyDown={(e) => {
          if (open) return;
          if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            openMenu();
          }
        }}
        className={`inline-flex h-7 items-center gap-1.5 rounded-full px-2.5 text-xs font-medium transition-colors disabled:opacity-45 ${
          fullWidth ? "w-full justify-between" : "max-w-[200px]"
        } ${
          tone === "warning"
            ? "bg-warning-soft text-warning hover:bg-warning-soft/80"
            : open
              ? "bg-tile-active text-ink"
              : "bg-surface/80 text-ink-muted hover:bg-tile-hover hover:text-ink"
        }`}
      >
        <span className="inline-flex min-w-0 items-center gap-1.5">
          {icon && <span className="shrink-0 opacity-75">{icon}</span>}
          <span className="truncate">{selectedOption?.label ?? ""}</span>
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
          <div
            ref={menuRef}
            role="listbox"
            aria-label={ariaLabel}
            data-testid={testId ? `${testId}-menu` : undefined}
            style={computeMenuStyle()}
            className="cfx-glass-overlay fixed z-[70] max-h-72 overflow-y-auto overscroll-contain rounded-2xl border border-line-strong/80 p-1.5 shadow-overlay"
          >
            {options.map((opt, idx) => {
              const selected = opt.value === value;
              const active = idx === activeIdx;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-active={active ? "true" : undefined}
                  data-testid={testId ? `${testId}-option-${opt.value}` : undefined}
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={() => {
                    onChange(opt.value);
                    setOpen(false);
                    triggerRef.current?.focus();
                  }}
                  className={`flex w-full items-start justify-between gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors ${
                    active ? "bg-tile-active text-ink" : "text-ink-muted hover:bg-tile-hover hover:text-ink"
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    <span className={`block truncate text-xs ${selected ? "font-semibold text-ink" : "font-medium text-ink"}`}>
                      {opt.label}
                    </span>
                    {opt.description && (
                      <span className="mt-0.5 block text-2xs leading-snug text-ink-faint">
                        {opt.description}
                      </span>
                    )}
                  </span>
                  {selected && <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-ink" />}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}
