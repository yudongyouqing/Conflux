import type { IncomingCallMode } from "@conflux/shared";

export function incomingModeLabel(mode: IncomingCallMode, withPrefix = false): string {
  const base = mode === "auto" ? "自动接听" : mode === "ask" ? "需我放行" : "免打扰";
  return withPrefix ? `来电：${base}` : base;
}

export function incomingModeClass(mode: IncomingCallMode): string {
  if (mode === "auto") return "border-success/35 bg-success-soft text-success";
  if (mode === "ask") return "border-warning/35 bg-warning-soft text-warning";
  return "border-danger/35 bg-danger-soft text-danger";
}
