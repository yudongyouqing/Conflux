import type { ReactNode } from "react";

interface InlineConfirmActionsProps {
  prefix: string;
  busy: boolean;
  icon?: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  cancelCls: string;
  confirmCls: string;
}

// Cancel + danger-confirm button pair that arms destructive one-click actions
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
