import type {
  Options as ClaudeSdkOptions,
  SpareProcess,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };import type { RuntimePrewarmResponse } from "@conflux/shared";
import { logger } from "../../log.js";

/**
 * Claude idle-process prewarm (`@anthropic-ai/claude-agent-sdk` `prewarm()`).
 *
 * Parks a spare CLI process with its MCP handshakes already done so the first
 * message of the next session skips process spawn and tool discovery. One
 * spare is kept per server process; a later prewarm replaces the earlier one.
 *
 * Strictly disabled under tests: a spare process would outlive the test run,
 * hold the CLI's port-free spawn machinery, and slow suites down.
 */

/** The parked spare, if one is currently held. */
let spare: SpareProcess | null = null;
let prewarming: Promise<RuntimePrewarmResponse> | null = null;

/** Loads the SDK's `prewarm` on first use; overridable seam for tests. */
export type PrewarmFn = (params?: {
  options?: ClaudeSdkOptions;
  initializeTimeoutMs?: number;
}) => Promise<SpareProcess>;

export const defaultPrewarmLoader = async (): Promise<PrewarmFn> => {
  const mod = (await import("@anthropic-ai/claude-agent-sdk")) as unknown as {
    prewarm: PrewarmFn;
  };
  return mod.prewarm;
};

/** True when this process is a test run (node --test, *.test.* files, CI env opt-out). */
export function isTestRun(): boolean {
  if (process.env.CONFLUX_SKIP_PREWARM === "1") return true;
  if (process.env.NODE_ENV === "test") return true;
  if (process.execArgv.includes("--test")) return true;
  return process.argv.some(
    (a) => a === "--test" || (a.includes(".test.") && !a.endsWith("--test")),
  );
}

/** Test seam: override the guard and the loader together. */
export interface PrewarmDeps {
  loadPrewarm?: () => Promise<PrewarmFn>;
  /** Defaults to `isTestRun()`; tests pass `false` to exercise the enabled path. */
  disabled?: boolean;
}

/**
 * Park (or confirm) a spare Claude CLI process. Never throws: a prewarm the
 * SDK refuses or a CLI too old to know `--await-claim` answers `prewarmed:
 * false` with the reason instead of failing the caller.
 */
export async function prewarmClaudeIdleProcess(
  opts: { cwd?: string | null; model?: string | null } = {},
  deps: PrewarmDeps = {},
): Promise<RuntimePrewarmResponse> {
  const disabled = deps.disabled ?? isTestRun();
  const loadPrewarm = deps.loadPrewarm ?? defaultPrewarmLoader;
  if (disabled) {
    return { ok: true, prewarmed: false, reason: "prewarm disabled under tests" };
  }
  if (spare) {
    return { ok: true, prewarmed: true, reason: "already prewarmed" };
  }
  if (!prewarming) {
    prewarming = (async () => {
      const options: ClaudeSdkOptions = {
        settingSources: ["user", "project", "local"],
        ...(opts.cwd?.trim() ? { cwd: opts.cwd.trim() } : {}),
        ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
      };
      const prewarmFn = await loadPrewarm();
      const next = await prewarmFn({ options });
      spare = next;
      return { ok: true, prewarmed: true as const };
    })().catch((err: unknown) => {
      logger.debug({ err: err instanceof Error ? err.message : String(err) }, "claude prewarm skipped");
      return {
        ok: true,
        prewarmed: false as const,
        reason: err instanceof Error ? err.message.slice(0, 300) : String(err).slice(0, 300),
      };
    });
    // A failure must not pin a rejected promise forever.
    void prewarming.then(() => {
      prewarming = null;
    });
  }
  return prewarming;
}

/** Release the parked spare (if any); safe to call repeatedly and on shutdown. */
export async function disposePrewarmedClaude(): Promise<void> {
  const held = spare;
  spare = null;
  if (!held) return;
  try {
    await held.close?.();
  } catch (err) {
    logger.debug({ err: err instanceof Error ? err.message : String(err) }, "claude prewarm dispose failed");
  }
}

/** Whether a spare is currently parked (exposed for route responses and tests). */
export function isClaudePrewarmed(): boolean {
  return spare !== null;
}
