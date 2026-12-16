import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

interface AnchoredPopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  children: ReactNode;
  ariaLabel: string;
  testId?: string;
  /** Which side of the anchor to prefer when both fit. */
  placement?: "top" | "bottom";
  align?: "left" | "right";
  width?: number;
}

/**
 * Frosted-glass panel anchored to a trigger button. Renders through a portal
 * so it never clips inside the composer or an overflow container, closes on
 * outside press / Escape / viewport change, and hands focus back to its
 * trigger — the same contract as the PillSelect menu.
 */
export function AnchoredPopover({
  open,
  onClose,
  anchorRef,
  children,
  ariaLabel,
  testId,
  placement = "top",
  align = "left",
  width = 300,
}: AnchoredPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);

  // Measure on open, before paint, so the panel never flashes at the wrong spot.
  useLayoutEffect(() => {
    if (!open) return;
    setRect(anchorRef.current?.getBoundingClientRect() ?? null);
  }, [open, anchorRef]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (anchorRef.current && anchorRef.current.contains(target)) ||
        (panelRef.current && panelRef.current.contains(target))
      ) {
        return;
      }
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
      anchorRef.current?.focus();
    };
    const onViewportChange = () => onClose();
    const onScroll = (e: Event) => {
      const target = e.target as Node | null;
      if (panelRef.current && target && panelRef.current.contains(target)) return;
      // Only a container that actually scrolls THIS popover's anchor moves it:
      // an unrelated sibling (e.g. the message timeline auto-scrolling during
      // streaming) must never slam the popover shut.
      if (target instanceof Node && anchorRef.current) {
        if (target.contains(anchorRef.current)) {
          onClose();
        }
        return;
      }
      // document / window scrolls affect every anchored position.
      onClose();
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", onViewportChange);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onViewportChange);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [open, onClose, anchorRef]);

  if (!open || typeof document === "undefined") return null;

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={ariaLabel}
      data-testid={testId}
      style={popoverStyle(rect, placement, align, width)}
      className="cfx-glass-overlay fixed z-[70] overflow-y-auto overscroll-contain rounded-2xl border border-line-strong/80 p-3.5 shadow-overlay"
    >
      {children}
    </div>,
    document.body,
  );
}

function popoverStyle(
  rect: DOMRect | null,
  placement: "top" | "bottom",
  align: "left" | "right",
  width: number,
): React.CSSProperties {
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const w = Math.max(180, Math.min(width, viewportW - 20));
  // No layout engine (unit tests): park it off-screen-free at a harmless spot.
  if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0)) {
    return { left: 12, bottom: 60, width: w };
  }
  const rawLeft = align === "right" ? rect.right - w : rect.left;
  const left = Math.max(10, Math.min(rawLeft, viewportW - w - 10));
  const spaceAbove = rect.top;
  const spaceBelow = viewportH - rect.bottom;
  const preferTop =
    placement === "top" ? spaceAbove > 180 || spaceAbove > spaceBelow : spaceBelow < 180 && spaceAbove > spaceBelow;
  if (preferTop) {
    return { left, bottom: viewportH - rect.top + 8, width: w, maxHeight: Math.max(160, spaceAbove - 16) };
  }
  return { left, top: rect.bottom + 8, width: w, maxHeight: Math.max(160, spaceBelow - 16) };
}
