import { execFile } from "node:child_process";
import type {
  ThreadAccountResponse,
  ThreadAccountSummary,
  ThreadRateLimitInfo,
} from "@conflux/shared";
import { isTestRun } from "../managed-claude/prewarm.js";

const AGY_USAGE_TIMEOUT_MS = 5_000;
const AGY_USAGE_CACHE_TTL_MS = 30_000;
const AGY_USAGE_MAX_BUFFER = 256 * 1024;

export interface AgyUsageRunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export interface AgyUsageRunner {
  exec(
    executable: string,
    args: string[],
    opts?: { timeoutMs?: number },
  ): Promise<AgyUsageRunResult | null>;
}

export function createDefaultAgyUsageRunner(): AgyUsageRunner {
  return {
    exec(executable, args, opts) {
      return new Promise((resolve) => {
        execFile(
          executable,
          args,
          {
            timeout: opts?.timeoutMs ?? AGY_USAGE_TIMEOUT_MS,
            windowsHide: true,
            shell: false,
            encoding: "utf8",
            maxBuffer: AGY_USAGE_MAX_BUFFER,
          },
          (err, stdout, stderr) => {
            if (!err) {
              resolve({ stdout: stdout ?? "", stderr: stderr ?? "", code: 0 });
              return;
            }
            const killed = (err as { killed?: boolean }).killed === true;
            const spawnLevel = typeof (err as NodeJS.ErrnoException).code === "string";
            if (killed || spawnLevel) {
              resolve(null);
              return;
            }
            const code = (err as { code?: unknown }).code;
            resolve({
              stdout: stdout ?? "",
              stderr: stderr ?? "",
              code: typeof code === "number" ? code : null,
            });
          },
        );
      });
    },
  };
}

// Executable used when the caller cannot resolve one from runtime settings.
export function defaultAgyExecutable(): string {
  return process.env.ANTIGRAVITY_PATH?.trim() || "agy";
}

export interface AgyCliUsage {
  account: ThreadAccountSummary | null;
  rate_limits: ThreadRateLimitInfo[];
  usage: Record<string, unknown> | null;
  credits: ThreadAccountResponse["credits"];
}

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function parseResetMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function slug(v: string): string {
  return v.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
}

// True when the payload explicitly reports no signed-in account.
function looksSignedOut(root: Rec): boolean {
  return (
    root.signed_in === false ||
    root.signedIn === false ||
    root.authenticated === false ||
    root.loggedIn === false ||
    root.logged_in === false
  );
}

// Map one quota window record onto a shared rate-limit row; null when empty.
function agyRateLimitRow(entry: Rec, index: number): ThreadRateLimitInfo | null {
  const usedPercent = num(entry.used_percent ?? entry.usedPercent ?? entry.utilization);
  const resetsAt = parseResetMs(entry.resets_at ?? entry.resetsAt ?? entry.reset_at ?? entry.resetAt);
  if (usedPercent === undefined && resetsAt === null) return null;
  const windowMins =
    num(entry.window_minutes ?? entry.windowDurationMins ?? entry.window_duration_minutes) ?? null;
  const utilization =
    usedPercent !== undefined ? Math.max(0, Math.min(100, Math.round(usedPercent * 10) / 10)) : null;
  const name = str(entry.name ?? entry.id ?? entry.label ?? entry.limit_name ?? entry.limitName);
  let rateLimitType: string;
  if (name) {
    rateLimitType = slug(name) || `agy_window_${index}`;
  } else if (windowMins !== null && windowMins >= 240 && windowMins <= 360) {
    rateLimitType = "five_hour";
  } else if (windowMins !== null && windowMins >= 9000 && windowMins <= 11000) {
    rateLimitType = "seven_day";
  } else {
    rateLimitType = `agy_window_${index}`;
  }
  return {
    status:
      utilization !== null && utilization >= 100
        ? "rejected"
        : utilization !== null && utilization >= 80
          ? "allowed_warning"
          : "allowed",
    rate_limit_type: rateLimitType,
    utilization,
    resets_at: resetsAt,
    ...(windowMins !== null ? { window_duration_mins: windowMins } : {}),
    ...(name ? { label: name } : {}),
  };
}

// Pure projection of one `agy usage --json` payload. Tolerant to field naming
export function parseAgyCliUsageJson(stdout: string): AgyCliUsage | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!isRec(parsed) || looksSignedOut(parsed)) return null;

  const accountRec = isRec(parsed.account) ? parsed.account : isRec(parsed.user) ? parsed.user : null;
  const email = str(parsed.email) ?? (accountRec ? str(accountRec.email ?? accountRec.emailAddress) : undefined);
  const plan =
    str(parsed.plan) ??
    str(parsed.tier) ??
    str(parsed.subscription) ??
    (accountRec ? str(accountRec.plan ?? accountRec.tier ?? accountRec.subscription) : undefined);
  const account: ThreadAccountSummary | null = email || plan ? { auth_mode: "agy", ...(email ? { email } : {}), ...(plan ? { plan } : {}) } : null;

  const rateLimits: ThreadRateLimitInfo[] = [];
  const limitsRaw =
    parsed.rate_limits ?? parsed.rateLimits ?? parsed.quota_limits ?? parsed.quotaLimits;
  const windows = Array.isArray(limitsRaw)
    ? limitsRaw
    : isRec(limitsRaw) && Array.isArray(limitsRaw.windows)
      ? limitsRaw.windows
      : isRec(parsed.quota) && Array.isArray(parsed.quota.windows)
        ? parsed.quota.windows
        : [];
  for (const entry of windows.slice(0, 16)) {
    if (!isRec(entry)) continue;
    const row = agyRateLimitRow(entry, rateLimits.length);
    if (row && !rateLimits.some((r) => r.rate_limit_type === row.rate_limit_type)) {
      rateLimits.push(row);
    }
  }

  let credits: AgyCliUsage["credits"] = null;
  const creditsRaw = isRec(parsed.credits) ? parsed.credits : null;
  if (creditsRaw) {
    const hasCredits = creditsRaw.has_credits === true || creditsRaw.hasCredits === true;
    const unlimited = creditsRaw.unlimited === true;
    const balance = str(creditsRaw.balance) ?? null;
    if (hasCredits || unlimited || balance !== null) {
      credits = { has_credits: hasCredits, unlimited, balance };
    }
  }

  if (!account && rateLimits.length === 0 && !credits) return null;

  return {
    account,
    rate_limits: rateLimits,
    usage: parsed,
    credits,
  };
}

interface AgyUsageCacheEntry {
  at: number;
  value: AgyCliUsage | null;
}

const cache = new Map<string, AgyUsageCacheEntry>();

let activeRunner: AgyUsageRunner | null = null;

// Test seam: swap the exec runner and drop the cached snapshot.
export function setAgyUsageRunnerForTest(runner: AgyUsageRunner | null): void {
  activeRunner = runner;
  cache.clear();
}

let defaultRunnerInstance: AgyUsageRunner | null = null;

// Read the Antigravity CLI usage snapshot. Never throws: a missing binary, a
export async function readAgyCliUsage(
  opts: { executable?: string; runner?: AgyUsageRunner; force?: boolean } = {},
): Promise<AgyCliUsage | null> {
  const executable = opts.executable?.trim() || defaultAgyExecutable();
  const runner = opts.runner ?? activeRunner ?? (isTestRun() ? null : (defaultRunnerInstance ??= createDefaultAgyUsageRunner()));
  if (!runner) return null;

  const useCache = !opts.runner && !activeRunner && !opts.force;
  const cached = useCache ? cache.get(executable) : undefined;
  if (cached && Date.now() - cached.at < AGY_USAGE_CACHE_TTL_MS) return cached.value;

  const run = await runner.exec(executable, ["usage", "--json"]);
  const value = run ? parseAgyCliUsageJson(run.stdout) : null;
  if (useCache) cache.set(executable, { at: Date.now(), value });
  return value;
}

const AGY_COMPACT_TIMEOUT_MS = 30_000;
const AGY_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

// Shrink one Antigravity conversation through `agy conversations compact
export async function compactAgyConversation(
  conversationId: string,
  opts: { executable?: string; runner?: AgyUsageRunner } = {},
): Promise<{ ok: boolean; message: string }> {
  const id = (conversationId ?? "").trim();
  if (!AGY_CONVERSATION_ID_RE.test(id)) {
    return { ok: false, message: "无效的 Antigravity 会话 ID，已拒绝压缩" };
  }
  const executable = opts.executable?.trim() || defaultAgyExecutable();
  const runner = opts.runner ?? (isTestRun() ? null : (defaultRunnerInstance ??= createDefaultAgyUsageRunner()));
  if (!runner) {
    return { ok: false, message: "当前环境不执行 Antigravity CLI，无法压缩会话" };
  }
  const run = await runner.exec(executable, ["conversations", "compact", "--yes", id], {
    timeoutMs: AGY_COMPACT_TIMEOUT_MS,
  });
  if (!run) {
    return { ok: false, message: "无法运行 Antigravity CLI（未安装、超时或不可执行）" };
  }
  if (run.code !== 0) {
    const detail =
      (run.stderr.trim() || run.stdout.trim()).split(/\r?\n/).filter(Boolean).at(-1) ?? "";
    return {
      ok: false,
      message: detail
        ? `Antigravity 会话压缩失败：${detail.slice(0, 200)}`
        : "Antigravity 会话压缩失败",
    };
  }
  return { ok: true, message: "已触发 Antigravity 原生上下文压缩 (conversations compact)" };
}
