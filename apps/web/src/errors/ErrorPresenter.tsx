import { useEffect, useRef, useState } from "react";
import { AlertCircle, Check, Copy, RefreshCw, Terminal, X } from "lucide-react";
import {
  formatAppErrorAttempts,
  formatAppErrorCopyText,
  type AppErrorPayload,
} from "@conflux/shared";
import { ModalShell } from "../components/ModalShell";
import { SmoothDisclosure } from "../components/SmoothDisclosure";
import {
  dismissErrorModal,
  dismissErrorToast,
  getErrorStoreSnapshot,
  promoteToastToModal,
  useErrorStore,
} from "./error-store";
import { normalizeAppError, type NormalizedAppError } from "./api-error";

async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function buildDiagnosticText(err: AppErrorPayload): string | null {
  const attemptsText = err.attempts?.length ? formatAppErrorAttempts(err.attempts) : "";
  const rawDetail = err.detail?.trim() ?? "";
  if (attemptsText && rawDetail && !rawDetail.includes(attemptsText)) {
    return `${attemptsText}\n\n${rawDetail}`;
  }
  return rawDetail || attemptsText || null;
}

export interface InlineErrorAlertTestIds {
  root?: string;
  summary?: string;
  copy?: string;
  dismiss?: string;
  detail?: string;
  detailToggle?: string;
  raw?: string;
  openModal?: string;
}

export interface InlineErrorAlertProps {
  error: string | AppErrorPayload | NormalizedAppError | { summary: string; detail: string | null } | null;
  onDismiss?: () => void;
  onOpenModal?: () => void;
  className?: string;
  testIdPrefix?: string;
  testIds?: InlineErrorAlertTestIds;
}

export function InlineErrorAlert({
  error,
  onDismiss,
  onOpenModal,
  className = "",
  testIdPrefix = "inline-error",
  testIds,
}: InlineErrorAlertProps) {
  const [copied, setCopied] = useState(false);

  const normalized = (() => {
    if (!error) return null;
    if (
      typeof error === "object" &&
      "summary" in error &&
      typeof error.summary === "string" &&
      !("code" in error)
    ) {
      return normalizeAppError(
        {
          code: "UNKNOWN_ERROR",
          title: error.summary,
          message: error.summary,
          detail: error.detail,
          severity: "inline",
        },
        { severity: "inline" },
      );
    }
    return normalizeAppError(error, { severity: "inline" });
  })();
  const diagnostic = normalized ? buildDiagnosticText(normalized) : null;
  const summaryText = normalized
    ? normalized.message && normalized.message !== normalized.title && !diagnostic
      ? normalized.message
      : normalized.title
    : "";

  useEffect(() => {
    setCopied(false);
  }, [error]);

  if (!normalized) return null;

  const ids = {
    root: testIds?.root ?? `${testIdPrefix}-alert`,
    summary: testIds?.summary ?? `${testIdPrefix}-summary`,
    copy: testIds?.copy ?? `${testIdPrefix}-copy-btn`,
    dismiss: testIds?.dismiss ?? `${testIdPrefix}-dismiss-btn`,
    detail: testIds?.detail ?? `${testIdPrefix}-detail-disclosure`,
    detailToggle: testIds?.detailToggle ?? `${testIdPrefix}-detail-toggle`,
    raw: testIds?.raw ?? `${testIdPrefix}-detail`,
    openModal: testIds?.openModal ?? `${testIdPrefix}-open-modal-btn`,
  };

  const handleCopy = async () => {
    const payload = diagnostic ?? formatAppErrorCopyText(normalized);
    const ok = await copyText(payload);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div
      role="alert"
      data-testid={ids.root}
      className={`rounded-xl border border-danger/30 bg-danger-soft px-3.5 py-2.5 text-danger ${className}`}
    >
      <div className="flex items-start gap-2.5">
        <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex items-start justify-between gap-2">
            <p
              data-testid={ids.summary}
              className="m-0 break-words text-xs font-medium leading-relaxed text-danger"
            >
              {summaryText}
            </p>
            <div className="flex shrink-0 items-center gap-1">
              {onOpenModal && (
                <button
                  type="button"
                  data-testid={ids.openModal}
                  onClick={onOpenModal}
                  className="inline-flex h-6 items-center rounded-md border border-danger/30 bg-paper px-2 text-2xs font-medium text-danger transition-colors hover:bg-tile-hover"
                >
                  弹窗查看
                </button>
              )}
              {diagnostic && (
                <button
                  type="button"
                  data-testid={ids.copy}
                  onClick={() => void handleCopy()}
                  className="inline-flex h-6 items-center gap-1 rounded-md border border-danger/30 bg-paper px-2 text-2xs font-medium text-danger transition-colors hover:bg-tile-hover"
                >
                  {copied ? <Check className="h-3 w-3 text-success" /> : <Copy className="h-3 w-3" />}
                  <span>{copied ? "已复制" : "复制"}</span>
                </button>
              )}
              {onDismiss && (
                <button
                  type="button"
                  aria-label="关闭错误提示"
                  data-testid={ids.dismiss}
                  onClick={onDismiss}
                  className="inline-flex h-6 w-6 items-center justify-center rounded-md text-danger/80 transition-colors hover:bg-paper hover:text-danger"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
          {diagnostic && (
            <SmoothDisclosure
              testId={ids.detail}
              summaryTestId={ids.detailToggle}
              summary="查看详情"
              summaryClassName="text-2xs font-medium text-danger/90 hover:text-danger"
              bodyClassName="pt-1.5"
            >
              <pre
                data-testid={ids.raw}
                className="m-0 max-h-56 overflow-y-auto overscroll-contain whitespace-pre-wrap break-all rounded-lg border border-danger/20 bg-paper p-2.5 font-mono text-2xs leading-relaxed text-ink"
              >
                {diagnostic}
              </pre>
            </SmoothDisclosure>
          )}
        </div>
      </div>
    </div>
  );
}

export function ErrorPresenter() {
  const { activeModal, toasts } = useErrorStore();
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [copiedDetail, setCopiedDetail] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const copyCommandTimerRef = useRef<number | null>(null);
  const copyDetailTimerRef = useRef<number | null>(null);

  const clearCopyTimers = () => {
    if (copyCommandTimerRef.current !== null) {
      window.clearTimeout(copyCommandTimerRef.current);
      copyCommandTimerRef.current = null;
    }
    if (copyDetailTimerRef.current !== null) {
      window.clearTimeout(copyDetailTimerRef.current);
      copyDetailTimerRef.current = null;
    }
  };

  const modalId = activeModal?.id ?? null;
  useEffect(() => {
    clearCopyTimers();
    setCopiedCommand(false);
    setCopiedDetail(false);
    setRetrying(false);
  }, [modalId]);

  useEffect(() => clearCopyTimers, []);

  const diagnostic = activeModal ? buildDiagnosticText(activeModal) : null;
  const showSeparateBody = Boolean(
    activeModal && activeModal.message && activeModal.message.trim() !== activeModal.title.trim(),
  );

  const handleCopyCommand = async () => {
    if (!activeModal?.command) return;
    const ok = await copyText(activeModal.command);
    if (!ok) return;
    setCopiedCommand(true);
    if (copyCommandTimerRef.current !== null) window.clearTimeout(copyCommandTimerRef.current);
    copyCommandTimerRef.current = window.setTimeout(() => {
      copyCommandTimerRef.current = null;
      setCopiedCommand(false);
    }, 1800);
  };

  const handleCopyDiagnostic = async () => {
    if (!activeModal) return;
    const ok = await copyText(formatAppErrorCopyText(activeModal));
    if (!ok) return;
    setCopiedDetail(true);
    if (copyDetailTimerRef.current !== null) window.clearTimeout(copyDetailTimerRef.current);
    copyDetailTimerRef.current = window.setTimeout(() => {
      copyDetailTimerRef.current = null;
      setCopiedDetail(false);
    }, 1800);
  };

  const handleRetry = async () => {
    if (!activeModal?.onRetry || retrying) return;
    const retryFn = activeModal.onRetry;
    const currentId = activeModal.id;
    setRetrying(true);
    try {
      await retryFn();
      // Only close if the retry did not replace the modal with a fresh error.
      if (getErrorStoreSnapshot().activeModal?.id === currentId) {
        dismissErrorModal();
      }
    } finally {
      setRetrying(false);
    }
  };

  return (
    <>
      <ModalShell
        open={activeModal !== null}
        onClose={dismissErrorModal}
        testId="app-error-modal"
        ariaLabel={activeModal?.title ?? "错误详情"}
        backdropClassName="z-[70]"
        panelClassName="w-full max-w-lg rounded-2xl border border-line-strong bg-paper p-5 shadow-overlay"
      >
        {activeModal && (
          <div className="space-y-4">
            <div className="flex items-start gap-3">
              <div
                aria-hidden="true"
                className="mt-0.5 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-danger-soft text-danger"
              >
                <AlertCircle className="h-4 w-4" />
              </div>
              <div className="min-w-0 flex-1">
                <h2
                  data-testid="app-error-modal-title"
                  className="m-0 break-words text-sm font-semibold leading-snug text-ink"
                >
                  {activeModal.title}
                </h2>
                {showSeparateBody && (
                  <p
                    data-testid="app-error-modal-message"
                    className="m-0 mt-1.5 break-words text-xs leading-relaxed text-ink-muted"
                  >
                    {activeModal.message}
                  </p>
                )}
                {activeModal.hint && (
                  <p
                    data-testid="app-error-modal-hint"
                    className="m-0 mt-1.5 break-words text-xs leading-relaxed text-ink-faint"
                  >
                    {activeModal.hint}
                  </p>
                )}
              </div>
              <button
                type="button"
                aria-label="关闭弹窗"
                data-testid="app-error-modal-close"
                onClick={dismissErrorModal}
                className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {activeModal.command && (
              <div className="space-y-1.5 rounded-xl bg-tile px-3 py-2.5">
                <div className="flex items-center gap-1.5 text-2xs font-medium text-ink-muted">
                  <Terminal className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span>可执行排查 / 修复命令</span>
                </div>
                <div className="flex items-center gap-2">
                  <code
                    data-testid="app-error-modal-command"
                    className="min-w-0 flex-1 overflow-x-auto overscroll-contain whitespace-nowrap rounded-md border border-line-strong bg-elev px-2.5 py-1.5 font-mono text-2xs text-ink"
                  >
                    {activeModal.command}
                  </code>
                  <button
                    type="button"
                    data-testid="app-error-modal-copy-command"
                    onClick={() => void handleCopyCommand()}
                    className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
                  >
                    {copiedCommand ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedCommand ? "已复制" : "复制命令"}</span>
                  </button>
                </div>
              </div>
            )}

            {diagnostic && (
              <div className="rounded-xl bg-tile px-3 py-2.5">
                <SmoothDisclosure
                  testId="app-error-modal-details"
                  summaryTestId="app-error-modal-details-toggle"
                  summary="查看诊断明细"
                  summaryClassName="text-xs font-medium text-ink-muted hover:text-ink"
                  bodyClassName="pt-2 space-y-2"
                >
                  <pre
                    data-testid="app-error-modal-detail-body"
                    className="m-0 max-h-52 overflow-y-auto overscroll-contain whitespace-pre-wrap break-all rounded-lg border border-line bg-elev p-2.5 font-mono text-2xs leading-relaxed text-ink"
                  >
                    {diagnostic}
                  </pre>
                  <div className="flex justify-end">
                    <button
                      type="button"
                      data-testid="app-error-modal-copy-detail"
                      onClick={() => void handleCopyDiagnostic()}
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-line-strong bg-elev px-2.5 text-2xs font-medium text-ink transition-colors hover:bg-tile-hover"
                    >
                      {copiedDetail ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                      <span>{copiedDetail ? "已复制诊断" : "复制诊断信息"}</span>
                    </button>
                  </div>
                </SmoothDisclosure>
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              {activeModal.onRetry && (
                <button
                  type="button"
                  disabled={retrying}
                  data-testid="app-error-modal-retry"
                  onClick={() => void handleRetry()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg bg-accent px-3.5 text-xs font-medium text-on-accent transition-opacity hover:opacity-90 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${retrying ? "animate-spin" : ""}`} />
                  <span>{activeModal.retryLabel ?? "重试"}</span>
                </button>
              )}
              <button
                type="button"
                data-testid="app-error-modal-dismiss"
                onClick={dismissErrorModal}
                className="inline-flex h-8 items-center rounded-lg border border-line-strong bg-elev px-3.5 text-xs font-medium text-ink transition-colors hover:bg-tile-hover"
              >
                关闭
              </button>
            </div>
          </div>
        )}
      </ModalShell>

      {toasts.length > 0 && (
        <div
          data-testid="app-error-toast-stack"
          className="pointer-events-none fixed bottom-4 right-4 z-[60] flex w-full max-w-sm flex-col gap-2"
        >
          {toasts.map((toast) => (
            <div
              key={toast.id}
              role="alert"
              data-testid="app-error-toast"
              className="pointer-events-auto flex items-start gap-2.5 rounded-xl border border-danger/30 bg-paper px-3.5 py-2.5 shadow-overlay"
            >
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-danger" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="m-0 break-words text-xs font-medium leading-snug text-ink">
                  {toast.title}
                </p>
                <div className="mt-1.5 flex items-center gap-2">
                  <button
                    type="button"
                    data-testid="app-error-toast-details"
                    onClick={() => promoteToastToModal(toast.id)}
                    className="text-2xs font-medium text-accent hover:underline"
                  >
                    查看详情
                  </button>
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭通知"
                data-testid="app-error-toast-dismiss"
                onClick={() => dismissErrorToast(toast.id)}
                className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-tile-hover hover:text-ink"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
