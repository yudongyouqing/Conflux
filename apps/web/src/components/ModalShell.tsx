import { useEffect, useState, type ReactNode } from "react";

interface ModalShellProps {
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  testId?: string;
  /** Accessible name when the dialog does not bind `ariaLabelledBy`. */
  ariaLabel?: string;
  ariaLabelledBy?: string;
  /** Layout placement: centered dialog (default) or top-anchored command palette. */
  align?: "center" | "top";
  /** Extra classes for the scrim container (e.g. custom z-index or padding). */
  backdropClassName?: string;
  /** Classes for the inner dialog panel (width, padding, flex layout). */
  panelClassName?: string;
  /** Disable closing via Escape or scrim click (e.g. while submitting). */
  dismissible?: boolean;
}

const EXIT_MS = 130;

function shouldAnimateExit(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (/jsdom/i.test(navigator.userAgent)) return false;
  if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    return false;
  }
  return true;
}

/**
 * Unified modal overlay primitive: dark-safe blurred scrim + glass panel with
 * spatial enter/exit motion, Escape/backdrop dismissal, and scroll containment.
 */
export function ModalShell({
  open,
  onClose,
  children,
  testId,
  ariaLabel,
  ariaLabelledBy,
  align = "center",
  backdropClassName = "",
  panelClassName = "",
  dismissible = true,
}: ModalShellProps) {
  const [rendered, setRendered] = useState(open);
  const [exiting, setExiting] = useState(false);

  useEffect(() => {
    if (open) {
      setRendered(true);
      setExiting(false);
      return;
    }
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
    if (!open || !dismissible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, dismissible, onClose]);

  if (!open && !rendered) return null;

  const alignClass =
    align === "top" ? "items-start justify-center px-4 pt-[12vh]" : "items-center justify-center p-4";

  return (
    <div
      data-testid={testId}
      onClick={(e) => {
        if (dismissible && e.target === e.currentTarget) {
          onClose();
        }
      }}
      className={`cfx-scrim fixed inset-0 z-50 flex ${alignClass} ${
        exiting ? "cfx-scrim-exit" : "cfx-scrim-enter"
      } ${backdropClassName}`}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        onClick={(e) => e.stopPropagation()}
        className={`cfx-glass-overlay overscroll-contain ${
          exiting ? "cfx-modal-exit" : "cfx-modal-enter"
        } ${panelClassName}`}
      >
        {children}
      </div>
    </div>
  );
}
