import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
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

const EXIT_MS = 120;

function shouldAnimateExit(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (/jsdom/i.test(navigator.userAgent)) return false;
  if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return false;
  }
  return true;
}

/**
 * Frosted-glass panel anchored to a trigger button. Renders through a portal
 * so it never clips inside the composer or an overflow container, scales out
 * from the trigger's edge with spatial continuity, closes on outside press /
 * Escape / viewport change, and hands focus back to its trigger.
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
  const [rendered, setRendered] = useState(open);
  const [exiting, setExiting] = useState(false);

  // Measure on open, before paint, so the panel never flashes at the wrong spot.
  useLayoutEffect(() => {
    if (!open) return;
    setRect(anchorRef.current?.getBoundingClientRect() ?? null);
    setRendered(true);
    setExiting(false);
  }, [open, anchorRef]);

  useEffect(() => {
    if (open) return;
    if (!rendered) return;
    if (!shouldAnimateExit()) {
      setRendered(false);
      setExiting(false);
      return;
    }
    setExiting(true);
    const timer = window.setTimeout(() => {
      setRendered(false);
      setExiting(false);
    }, EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [open, rendered]);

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

  if ((!open && !rendered) || typeof document === "undefined") return null;

  const { style, resolvedPlacement } = computePopoverLayout(rect, placement, align, width);
  const originY = resolvedPlacement === "top" ? "bottom" : "top";
  const originX = align === "right" ? "right" : "left";
  const motionStyle: CSSProperties & { "--cfx-pop-y"?: string } = {
    ...style,
    transformOrigin: `${originX} ${originY}`,
    "--cfx-pop-y": resolvedPlacement === "top" ? "6px" : "-6px",
  };

  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      aria-label={ariaLabel}
      data-testid={testId}
      data-placement={resolvedPlacement}
      style={motionStyle}
      className={`cfx-glass-overlay fixed z-[70] overflow-y-auto overscroll-contain rounded-2xl border border-line-strong/80 p-3.5 shadow-overlay ${
        exiting ? "cfx-popover-exit" : "cfx-popover-enter"
      }`}
    >
      {children}
    </div>,
    document.body,
  );
}

function computePopoverLayout(
  rect: DOMRect | null,
  placement: "top" | "bottom",
  align: "left" | "right",
  width: number,
): { style: CSSProperties; resolvedPlacement: "top" | "bottom" } {
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const w = Math.max(180, Math.min(width, viewportW - 20));
  // No layout engine (unit tests): park it off-screen-free at a harmless spot.
  if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0)) {
    return {
      style: { left: 12, bottom: 60, width: w },
      resolvedPlacement: placement,
    };
  }
  const rawLeft = align === "right" ? rect.right - w : rect.left;
  const left = Math.max(10, Math.min(rawLeft, viewportW - w - 10));
  const spaceAbove = rect.top;
  const spaceBelow = viewportH - rect.bottom;
  const preferTop =
    placement === "top" ? spaceAbove > 180 || spaceAbove > spaceBelow : spaceBelow < 180 && spaceAbove > spaceBelow;
  if (preferTop) {
    return {
      style: { left, bottom: viewportH - rect.top + 8, width: w, maxHeight: Math.max(160, spaceAbove - 16) },
      resolvedPlacement: "top",
    };
  }
  return {
    style: { left, top: rect.bottom + 8, width: w, maxHeight: Math.max(160, spaceBelow - 16) },
    resolvedPlacement: "bottom",
  };
}
