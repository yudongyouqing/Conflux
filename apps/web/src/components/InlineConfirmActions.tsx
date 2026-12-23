import type { ReactNode } from "react";

interface InlineConfirmActionsProps {
  /**
   * data-testid prefix shared by the armed pair: wrapper `${prefix}-confirm`,
   * buttons `${prefix}-cancel` and `${prefix}-confirm-btn`.
   */
  prefix: string;
  busy: boolean;
  icon?: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  cancelCls: string;
  confirmCls: string;
}

/**
 * Cancel + danger-confirm button pair that arms destructive one-click actions
 * (merge PR, worktree cleanup). Escape disarms without closing the surrounding
 * popover; sites stay in charge of their own idle button and armed state.
 */
export function InlineConfirmActions({
  prefix,
  busy,
  icon,
  confirmLabel,
  onConfirm,
  onCancel,
  cancelCls,
  confirmCls,
}: InlineConfirmActionsProps) {
  return (
    <span
      data-testid={`${prefix}-confirm`}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onCancel();
        }
      }}
      className="inline-flex items-center gap-1"
    >
      {/* autoFocus lands keyboard focus on the safe choice when the pair arms,
          so a real Escape press actually reaches this wrapper's handler. */}
      <button
        type="button"
        autoFocus
        data-testid={`${prefix}-cancel`}
        onClick={onCancel}
        className={cancelCls}
      >
        取消
      </button>
      <button
        type="button"
        disabled={busy}
        data-testid={`${prefix}-confirm-btn`}
        onClick={onConfirm}
        className={confirmCls}
      >
        {icon}
        <span>{confirmLabel}</span>
      </button>
    </span>
  );
}
