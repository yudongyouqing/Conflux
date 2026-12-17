import type { ReactNode } from "react";

interface HoverTooltipProps {
  /** Primary short title shown in the floating hover card. */
  label: string;
  /** Optional concise secondary line (e.g. live status, token counts, paths). */
  detail?: string | null;
  /** Suppress the hover card while the trigger's own popover is open. */
  disabled?: boolean;
  /** Horizontal alignment relative to the trigger (defaults to centered; use "right" near right edge). */
  align?: "center" | "right" | "left";
  children: ReactNode;
}

/**
 * Lightweight, theme-aware floating hover tooltip for icon-first composer controls.
 * Uses pure CSS group-hover transitions (zero React state churn) and respects all
 * Conflux design tokens (dark / light / custom plugin themes).
 */
export function HoverTooltip({
  label,
  detail,
  disabled = false,
  align = "center",
  children,
}: HoverTooltipProps) {
  const alignClass =
    align === "right"
      ? "right-0"
      : align === "left"
        ? "left-0"
        : "left-1/2 -translate-x-1/2";

  return (
    <span className="group/tip relative inline-flex items-center">
      {children}
      {!disabled && (
        <span
          role="tooltip"
          className={`pointer-events-none absolute bottom-full z-50 mb-2 ${alignClass} flex max-w-64 origin-bottom translate-y-1 scale-[0.97] flex-col rounded-lg border border-line-strong bg-elev/95 px-2.5 py-1.5 text-left opacity-0 shadow-card backdrop-blur-md transition-[transform,opacity] duration-150 ease-out group-hover/tip:translate-y-0 group-hover/tip:scale-100 group-hover/tip:opacity-100 group-has-[:focus-visible]/tip:translate-y-0 group-has-[:focus-visible]/tip:scale-100 group-has-[:focus-visible]/tip:opacity-100`}
        >
          <span className="whitespace-nowrap text-2xs font-medium text-ink">{label}</span>
          {detail && (
            <span className="mt-0.5 whitespace-pre-line break-words text-2xs leading-snug text-ink-muted">
              {detail}
            </span>
          )}
        </span>
      )}
    </span>
  );
}
