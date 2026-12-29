import { useSyncExternalStore } from "react";
import {
  normalizeAppError,
  type NormalizedAppError,
  type ReportErrorOptions,
} from "./api-error";

export interface ErrorStoreState {
  activeModal: NormalizedAppError | null;
  toasts: NormalizedAppError[];
}

const MAX_TOASTS = 3;

let state: ErrorStoreState = {
  activeModal: null,
  toasts: [],
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function getErrorStoreSnapshot(): ErrorStoreState {
  return state;
}

export function subscribeErrorStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function reportError(
  input: unknown,
  overrides: ReportErrorOptions = {},
): NormalizedAppError {
  const normalized = normalizeAppError(input, overrides);
  if (normalized.severity === "toast") {
    const deduped = state.toasts.filter(
      (item) => !(item.code === normalized.code && item.title === normalized.title),
    );
    state = {
      ...state,
      toasts: [...deduped, normalized].slice(-MAX_TOASTS),
    };
    emit();
    return normalized;
  }
  if (normalized.severity === "modal") {
    state = {
      ...state,
      activeModal: normalized,
    };
    emit();
  }
  return normalized;
}

export function openErrorModal(
  input: unknown,
  overrides: ReportErrorOptions = {},
): NormalizedAppError {
  return reportError(input, { ...overrides, severity: "modal" });
}

export function pushErrorToast(
  input: unknown,
  overrides: ReportErrorOptions = {},
): NormalizedAppError {
  return reportError(input, { ...overrides, severity: "toast" });
}

export function dismissErrorModal(): void {
  if (!state.activeModal) return;
  state = { ...state, activeModal: null };
  emit();
}

export function dismissErrorToast(id: string): void {
  const next = state.toasts.filter((item) => item.id !== id);
  if (next.length === state.toasts.length) return;
  state = { ...state, toasts: next };
  emit();
}

export function promoteToastToModal(id: string): void {
  const found = state.toasts.find((item) => item.id === id);
  if (!found) return;
  state = {
    activeModal: { ...found, severity: "modal" },
    toasts: state.toasts.filter((item) => item.id !== id),
  };
  emit();
}

export function clearAllErrors(): void {
  if (!state.activeModal && state.toasts.length === 0) return;
  state = { activeModal: null, toasts: [] };
  emit();
}

export function useErrorStore(): ErrorStoreState {
  return useSyncExternalStore(subscribeErrorStore, getErrorStoreSnapshot, getErrorStoreSnapshot);
}
