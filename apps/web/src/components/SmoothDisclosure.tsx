import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";

interface SmoothDisclosureProps {
  summary: ReactNode;
  children: ReactNode;
  /** Controlled open state. Omit for uncontrolled mode. */
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  defaultOpen?: boolean;
  testId?: string;
  summaryTestId?: string;
  className?: string;
  summaryClassName?: string;
  bodyClassName?: string;
}

/**
 * Smooth height-animated disclosure built on Conflux's `.cfx-acc-*` CSS Grid
 * primitive (`0fr <-> 1fr`). Replaces native `<details>` where abrupt layout
 * snapping hurts spatial continuity.
 */
export function SmoothDisclosure({
  summary,
  children,
  open,
  onOpenChange,
  defaultOpen = false,
  testId,
  summaryTestId,
  className = "",
  summaryClassName = "",
  bodyClassName = "",
}: SmoothDisclosureProps) {
  const [internalOpen, setInternalOpen] = useState(defaultOpen);
  const isControlled = open !== undefined;
  const isOpen = isControlled ? open : internalOpen;

  const toggle = () => {
    const next = !isOpen;
    if (!isControlled) setInternalOpen(next);
    onOpenChange?.(next);
  };

  return (
    <div
      data-testid={testId}
      data-open={isOpen ? "true" : "false"}
      className={`cfx-acc-group ${className}`}
    >
      <button
        type="button"
        data-testid={summaryTestId}
        aria-expanded={isOpen}
        onClick={toggle}
        className={`cfx-acc-head flex w-full items-center justify-between gap-2 text-left ${summaryClassName}`}
      >
        <span className="min-w-0 flex-1">{summary}</span>
        <ChevronDown
          className="cfx-acc-chevron h-3.5 w-3.5 shrink-0 text-ink-faint"
          aria-hidden="true"
        />
      </button>
      <div className="cfx-acc-body" aria-hidden={!isOpen}>
        <div className="cfx-acc-inner">
          <div className={bodyClassName}>{children}</div>
        </div>
      </div>
    </div>
  );
}
