import { useMemo, useState } from "react";
import type { ThreadElicitation } from "@conflux/shared";
import { Check, ExternalLink, Loader2, MessageSquarePlus, X } from "lucide-react";
import { api } from "../api";

/**
 * MCP elicitation card: an MCP server asked the user for structured input
 * (JSON-Schema form) or to finish a browser flow (URL notice). Styled after
 * ApprovalCard's dock variant so both sit in the same bottom dock.
 */

interface FormField {
  key: string;
  label: string;
  type: "string" | "number" | "boolean" | "enum";
  required: boolean;
  enumValues: Array<{ value: string; label: string }>;
  placeholder?: string;
}

/** Only http(s) links may leave the card; everything else renders as text. */
function safeUrl(url: string): string | null {
  return /^https?:\/\//i.test(url) ? url : null;
}

/** Project a JSON-Schema `properties` map onto simple form fields. */
export function parseFormFields(schema: Record<string, unknown> | null | undefined): FormField[] {
  if (!schema || typeof schema !== "object") return [];
  const properties = schema.properties;
  if (!properties || typeof properties !== "object" || Array.isArray(properties)) return [];
  const required = new Set(
    Array.isArray(schema.required)
      ? schema.required.filter((r): r is string => typeof r === "string")
      : [],
  );
  const DANGEROUS_KEYS = new Set(["__proto__", "constructor", "prototype"]);
  const out: FormField[] = [];
  for (const [key, raw] of Object.entries(properties as Record<string, unknown>).slice(0, 16)) {
    if (!key || DANGEROUS_KEYS.has(key)) continue;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const prop = raw as Record<string, unknown>;
    const label =
      typeof prop.title === "string" && prop.title.trim()
        ? prop.title.trim()
        : typeof prop.description === "string" && prop.description.trim()
          ? prop.description.trim().slice(0, 80)
          : key;
    const enumRaw = Array.isArray(prop.enum) ? prop.enum : undefined;
    if (enumRaw) {
      const enumValues = enumRaw
        .map((v) => {
          if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
            const value = String(v);
            return { value, label: value };
          }
          if (v && typeof v === "object") {
            const rec = v as Record<string, unknown>;
            const value = typeof rec.value === "string" ? rec.value : "";
            const text =
              typeof rec.label === "string" ? rec.label : typeof rec.title === "string" ? rec.title : value;
            return value ? { value, label: text } : null;
          }
          return null;
        })
        .filter((v): v is { value: string; label: string } => v !== null)
        .slice(0, 32);
      if (enumValues.length > 0) {
        out.push({ key, label, type: "enum", required: required.has(key), enumValues });
        continue;
      }
    }
    const type = prop.type;
    if (type === "number" || type === "integer") {
      out.push({ key, label, type: "number", required: required.has(key), enumValues: [] });
    } else if (type === "boolean") {
      out.push({ key, label, type: "boolean", required: required.has(key), enumValues: [] });
    } else {
      out.push({
        key,
        label,
        type: "string",
        required: required.has(key),
        enumValues: [],
        ...(typeof prop.description === "string" && prop.description.trim()
          ? { placeholder: prop.description.trim().slice(0, 120) }
          : {}),
      });
    }
  }
  return out;
}

interface ElicitationCardProps {
  threadId: string;
  elicitation: ThreadElicitation;
  onResolved?: () => void;
}

export function ElicitationCard({ threadId, elicitation, onResolved }: ElicitationCardProps) {
  const fields = useMemo(
    () => (elicitation.mode === "form" ? parseFormFields(elicitation.requested_schema) : []),
    [elicitation.mode, elicitation.requested_schema],
  );
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState<"accept" | "decline" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const url = elicitation.mode === "url" && elicitation.url ? safeUrl(elicitation.url) : null;

  const respond = async (action: "accept" | "decline" | "cancel") => {
    if (submitting !== null) return;
    if (action === "accept") {
      const missing = fields.filter((f) => f.required && !(values[f.key] ?? "").trim());
      if (missing.length > 0) {
        setError(`请填写必填字段：${missing.map((f) => f.label).join("、")}`);
        return;
      }
      const badNums = fields.filter((f) => {
        if (f.type !== "number") return false;
        const raw = (values[f.key] ?? "").trim();
        return raw.length > 0 && !Number.isFinite(Number(raw));
      });
      if (badNums.length > 0) {
        setError(`请输入有效数字：${badNums.map((f) => f.label).join("、")}`);
        return;
      }
    }
    setSubmitting(action);
    setError(null);
    try {
      let content: Record<string, unknown> | undefined;
      if (action === "accept" && fields.length > 0) {
        content = {};
        for (const field of fields) {
          const raw = (values[field.key] ?? "").trim();
          if (!raw) continue;
          if (field.type === "number") {
            const num = Number(raw);
            if (Number.isFinite(num)) content[field.key] = num;
          } else if (field.type === "boolean") {
            content[field.key] = raw === "true";
          } else {
            content[field.key] = raw;
          }
        }
      }
      await api.respondElicitation(threadId, elicitation.request_id, action, content);
      onResolved?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <div data-testid={`elicitation-card-${elicitation.request_id}`} className="cfx-glass rounded-xl border border-accent/45 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquarePlus className="h-3.5 w-3.5 shrink-0 text-accent" />
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="text-xs font-medium text-ink">MCP 服务器请求补充信息</span>
            <span className="inline-flex items-center gap-1 rounded bg-surface px-1.5 py-0.5 font-mono text-2xs text-ink-muted">
              {elicitation.server_name}
            </span>
          </div>
        </div>
      </div>

      {elicitation.message && (
        <p className="mt-2 text-xs leading-relaxed text-ink-muted">{elicitation.message}</p>
      )}

      {elicitation.mode === "url" && (
        <div className="mt-2.5 rounded-lg bg-info-soft/50 px-2.5 py-2 text-2xs text-ink-muted">
          {url ? (
            <a
              href={url}
              target="_blank"
              rel="noreferrer noopener"
              data-testid="elicitation-url-link"
              className="inline-flex items-center gap-1 break-all font-mono text-info underline decoration-info/40 hover:decoration-info"
            >
              {url}
              <ExternalLink className="h-3 w-3 shrink-0" />
            </a>
          ) : (
            <span className="break-all font-mono">{elicitation.url ?? ""}</span>
          )}
          <div className="mt-1">完成浏览器中的授权/填写后，回到这里确认。</div>
        </div>
      )}

      {fields.length > 0 && (
        <div className="mt-2.5 grid gap-2 sm:grid-cols-2" data-testid="elicitation-form">
          {fields.map((field) => (
            <label key={field.key} className="flex min-w-0 flex-col gap-1">
              <span className="flex items-center gap-1 text-2xs font-medium text-ink">
                <span className="truncate">{field.label}</span>
                {field.required && <span className="text-danger">*</span>}
              </span>
              {field.type === "enum" ? (
                <select
                  data-testid={`elicitation-field-${field.key}`}
                  value={values[field.key] ?? ""}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  className="h-7 rounded-md border border-line-strong bg-elev px-2 text-xs text-ink focus:border-ink focus:outline-none"
                >
                  <option value="">请选择…</option>
                  {field.enumValues.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : field.type === "boolean" ? (
                <select
                  data-testid={`elicitation-field-${field.key}`}
                  value={values[field.key] ?? ""}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  className="h-7 rounded-md border border-line-strong bg-elev px-2 text-xs text-ink focus:border-ink focus:outline-none"
                >
                  <option value="">请选择…</option>
                  <option value="true">是</option>
                  <option value="false">否</option>
                </select>
              ) : (
                <input
                  type={field.type === "number" ? "number" : "text"}
                  data-testid={`elicitation-field-${field.key}`}
                  value={values[field.key] ?? ""}
                  placeholder={field.placeholder}
                  maxLength={2000}
                  onChange={(e) => setValues((prev) => ({ ...prev, [field.key]: e.target.value }))}
                  className="h-7 rounded-md border border-line-strong bg-elev px-2 text-xs text-ink focus:border-ink focus:outline-none"
                />
              )}
            </label>
          ))}
        </div>
      )}

      {error && (
        <div role="alert" data-testid="elicitation-error" className="mt-2 rounded-md bg-danger-soft px-2.5 py-1.5 text-2xs text-danger">
          {error}
        </div>
      )}

      <div className="mt-2.5 flex items-center justify-end gap-1.5">
        <button
          type="button"
          data-testid="elicitation-cancel-btn"
          disabled={submitting !== null}
          onClick={() => void respond("cancel")}
          className="inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
        >
          {submitting === "cancel" ? <Loader2 className="h-3 w-3 animate-spin" /> : <X className="h-3 w-3" />}
          取消
        </button>
        <button
          type="button"
          data-testid="elicitation-decline-btn"
          disabled={submitting !== null}
          onClick={() => void respond("decline")}
          className="inline-flex h-7 items-center gap-1 rounded-md px-2.5 text-xs text-ink-muted transition-colors hover:bg-tile-hover hover:text-ink disabled:opacity-45"
        >
          {submitting === "decline" ? <Loader2 className="h-3 w-3 animate-spin" /> : <X className="h-3 w-3" />}
          拒绝
        </button>
        <button
          type="button"
          data-testid="elicitation-accept-btn"
          disabled={submitting !== null}
          onClick={() => void respond("accept")}
          className="inline-flex h-7 items-center gap-1 rounded-md bg-accent px-3 text-xs font-medium text-on-accent transition-colors hover:bg-accent-deep disabled:opacity-45"
        >
          {submitting === "accept" ? <Loader2 className="h-3 w-3 animate-spin" /> : <Check className="h-3 w-3" />}
          提供信息
        </button>
      </div>
    </div>
  );
}
