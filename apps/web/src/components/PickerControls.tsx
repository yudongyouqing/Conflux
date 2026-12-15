import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Check, ChevronDown, Search } from "lucide-react";

export interface PickerOption {
  value: string;
  label: string;
  detail?: string;
  count?: number;
  icon: ReactNode;
}

export function PickerSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: PickerOption[];
  onChange: (value: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  const selected = options.find((o) => o.value === value) ?? options[0];
  useEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    root.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus();
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  function close() {
    setOpen(false);
    button.current?.focus();
  }

  return (
    <div
      ref={root}
      className="relative min-w-0"
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
      }}
    >
      <button
        type="button"
        aria-label={label}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        title={selected.detail ?? selected.label}
        ref={button}
        className="picker-field w-full font-medium"
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        {selected.icon}
        <span className="truncate">{selected.label}</span>
        <ChevronDown className="ml-auto h-3.5 w-3.5 shrink-0 text-ink-muted" />
      </button>
      {open && (
        <div
          id={id}
          role="listbox"
          aria-label={label}
          className="picker-menu cfx-glass cfx-popover-menu absolute top-full z-40 mt-1 max-h-60 min-w-full overflow-auto overscroll-contain rounded-lg border border-line-strong p-1"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              close();
            } else if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
              e.preventDefault();
              const list = Array.from(e.currentTarget.querySelectorAll<HTMLElement>('[role="option"]'));
              const current = list.indexOf(e.target as HTMLElement);
              const index =
                e.key === "Home"
                  ? 0
                  : e.key === "End"
                    ? list.length - 1
                    : current + (e.key === "ArrowDown" ? 1 : -1);
              list[index]?.focus();
            }
          }}
        >
          {options.map((option) => (
            <button
              key={option.value}
              type="button"
              role="option"
              tabIndex={-1}
              aria-selected={option.value === value}
              title={option.detail}
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs text-ink hover:bg-tile-hover focus:bg-tile-active focus:outline-none"
              onClick={() => {
                if (option.value !== value) onChange(option.value);
                close();
              }}
            >
              {option.icon}
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{option.label}</span>
                {option.detail && (
                  <span className="block truncate text-2xs text-ink-muted">{option.detail}</span>
                )}
              </span>
              {option.count != null && <span className="tabular-nums text-ink-muted">{option.count}</span>}
              <Check className={option.value === value ? "h-3.5 w-3.5" : "invisible h-3.5 w-3.5"} />
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function PickerFilters({
  placeholder,
  query,
  onSearch,
  children,
  autoFocus,
  onDown,
  testId,
}: {
  placeholder: string;
  query: string;
  onSearch: (text: string) => void;
  children: ReactNode;
  autoFocus?: boolean;
  onDown?: () => void;
  testId?: string;
}) {
  return (
    <div className="picker-filters">
      <div className="picker-field">
        <Search className="h-3.5 w-3.5 shrink-0 text-ink-muted" />
        <input
          autoFocus={autoFocus}
          value={query}
          placeholder={placeholder}
          aria-label={placeholder}
          data-testid={testId}
          onChange={(e) => onSearch(e.target.value)}
          className="min-w-0 flex-1 bg-transparent placeholder:text-ink-faint focus:outline-none"
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" && !e.nativeEvent.isComposing) onDown?.();
          }}
        />
      </div>
      {children}
    </div>
  );
}

export function PickerEmpty({
  title,
  action,
  onClick,
}: {
  title: string;
  action: string;
  onClick: () => void;
}) {
  return (
    <div className="py-8 text-center text-xs text-ink-muted">
      <div>{title}</div>
      <button
        type="button"
        className="mt-3 rounded-md border border-line-strong px-3 py-1 hover:bg-tile-hover"
        onClick={onClick}
      >
        {action}
      </button>
    </div>
  );
}
