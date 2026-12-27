import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";

interface AnchoredPopoverProps {
  open: boolean;
  onClose: () => void;
  anchorRef: RefObject<HTMLElement | null>;
  ignoreOutsideRefs?: Array<RefObject<HTMLElement | null>>;
  children: ReactNode;
  ariaLabel: string;
  testId?: string;
  placement?: "top" | "bottom";
  align?: "left" | "right";
  width?: number;
  fixedRightPx?: number;
  maxHeightPx?: number;
  flush?: boolean;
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

// Frosted-glass panel anchored to a trigger button. Renders through a portal
export function AnchoredPopover({
  open,
  onClose,
  anchorRef,
  ignoreOutsideRefs,
  children,
  ariaLabel,
  testId,
  placement = "top",
  align = "left",
  width = 300,
  fixedRightPx,
  maxHeightPx,
  flush = false,
}: AnchoredPopoverProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [rendered, setRendered] = useState(open);
  const [exiting, setExiting] = useState(false);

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
    const isInsideIgnored = (target: Node | null): boolean =>
      Boolean(
        target &&
          ignoreOutsideRefs?.some((ref) => ref.current && ref.current.contains(target)),
      );
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        (anchorRef.current && anchorRef.current.contains(target)) ||
        (panelRef.current && panelRef.current.contains(target)) ||
        isInsideIgnored(target)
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
      if (isInsideIgnored(target)) return;
      if (target instanceof Node && anchorRef.current) {
        if (target.contains(anchorRef.current)) {
          onClose();
        }
        return;
      }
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
  }, [open, onClose, anchorRef, ignoreOutsideRefs]);

  if ((!open && !rendered) || typeof document === "undefined") return null;

  const { style, resolvedPlacement } = computePopoverLayout(
    rect,
    placement,
    align,
    width,
    maxHeightPx,
    fixedRightPx,
  );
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
      className={`cfx-glass-overlay fixed z-[70] overscroll-contain rounded-2xl border border-line-strong/80 shadow-overlay ${
        flush ? "overflow-hidden p-0" : "overflow-y-auto p-3.5"
      } ${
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
  maxHeightPx?: number,
  fixedRightPx?: number,
): { style: CSSProperties; resolvedPlacement: "top" | "bottom" } {
  const viewportW = window.innerWidth;
  const viewportH = window.innerHeight;
  const w = Math.max(180, Math.min(width, viewportW - 20));
  const capHeight = (available: number) =>
    maxHeightPx !== undefined ? Math.max(140, Math.min(available, maxHeightPx)) : Math.max(160, available);
  const horizontalStyle: CSSProperties =
    fixedRightPx !== undefined ? { right: fixedRightPx, width: w } : { width: w };
  if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0 && rect.left === 0)) {
    return {
      style: {
        ...(fixedRightPx !== undefined ? { right: fixedRightPx } : { left: 12 }),
        bottom: 60,
        width: w,
        ...(maxHeightPx !== undefined ? { maxHeight: maxHeightPx } : {}),
      },
      resolvedPlacement: placement,
    };
  }
  const rawLeft = align === "right" ? rect.right - w : rect.left;
  const left = Math.max(10, Math.min(rawLeft, viewportW - w - 10));
  const horiz = fixedRightPx !== undefined ? horizontalStyle : { left, width: w };
  const spaceAbove = rect.top;
  const spaceBelow = viewportH - rect.bottom;
  const preferTop =
    placement === "top" ? spaceAbove > 180 || spaceAbove > spaceBelow : spaceBelow < 180 && spaceAbove > spaceBelow;
  if (preferTop) {
    return {
      style: { ...horiz, bottom: viewportH - rect.top + 8, maxHeight: capHeight(spaceAbove - 16) },
      resolvedPlacement: "top",
    };
  }
  return {
    style: { ...horiz, top: rect.bottom + 8, maxHeight: capHeight(spaceBelow - 16) },
    resolvedPlacement: "bottom",
  };
}
