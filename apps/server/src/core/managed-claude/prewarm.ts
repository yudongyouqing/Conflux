import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
  Options as ClaudeSdkOptions,
  Query as ClaudeSdkQuery,
  SDKUserMessage,
  SpareProcess,
} from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import type { RuntimePrewarmResponse } from "@conflux/shared";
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
let spareCwd: string | null = null;
let prewarming: Promise<RuntimePrewarmResponse> | null = null;
/** Monotonic generation incremented on dispose so late-resolving prewarms self-close. */
let disposeGen = 0;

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
  opts: { cwd?: string | null; model?: string | null; executable?: string | null } = {},
  deps: PrewarmDeps = {},
): Promise<RuntimePrewarmResponse> {
  const disabled = deps.disabled ?? isTestRun();
  const loadPrewarm = deps.loadPrewarm ?? defaultPrewarmLoader;
  if (disabled) {
    return { ok: true, prewarmed: false, reason: "prewarm disabled under tests" };
  }
  let validatedCwd: string | undefined;
  if (typeof opts.cwd === "string" && opts.cwd.trim()) {
    const rawCwd = opts.cwd.trim();
    if (rawCwd.includes("\0") || !isAbsolute(rawCwd) || /^[a-zA-Z]:(?![\\/])/.test(rawCwd)) {
      return { ok: true, prewarmed: false, reason: "invalid prewarm cwd" };
    }
    if (!existsSync(rawCwd)) {
      return { ok: true, prewarmed: false, reason: "prewarm cwd does not exist" };
    }
    try {
      const real = realpathSync(rawCwd);
      if (!statSync(real).isDirectory()) {
        return { ok: true, prewarmed: false, reason: "prewarm cwd is not a directory" };
      }
      validatedCwd = real;
    } catch {
      return { ok: true, prewarmed: false, reason: "invalid prewarm cwd" };
    }
  }
  if (spare) {
    return { ok: true, prewarmed: true, reason: "already prewarmed" };
  }
  if (!prewarming) {
    const gen = disposeGen;
    prewarming = (async () => {
      const options: ClaudeSdkOptions = {
        settingSources: ["user", "project", "local"],
        // Spawn-time CLI flags cannot be toggled retroactively via `claim()`;
        // enable partial streaming & observability upfront so claimed spares
        // stream token-by-token identically to cold-started Claude sessions.
        includePartialMessages: true,
        enableFileCheckpointing: true,
        agentProgressSummaries: true,
        forwardSubagentText: true,
        perTaskStopAffordance: true,
        promptSuggestions: true,
        includeHookEvents: true,
        ...(validatedCwd ? { cwd: validatedCwd } : {}),
        ...(opts.model?.trim() ? { model: opts.model.trim() } : {}),
        ...(opts.executable?.trim() ? { pathToClaudeCodeExecutable: opts.executable.trim() } : {}),
      };
      const prewarmFn = await loadPrewarm();
      const next = await prewarmFn({ options });
      // If disposePrewarmedClaude() ran while prewarmFn() was in flight, close immediately.
      if (gen !== disposeGen) {
        try {
          await next.close?.();
        } catch {
          // ignore close errors on shutdown
        }
        return { ok: true, prewarmed: false as const, reason: "disposed during prewarm" };
      }
      spare = next;
      spareCwd = validatedCwd ?? null;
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

/**
 * Claim the parked spare process for an incoming `ClaudeSdkConnection` query if
 * available and compatible with `options.cwd`. Returns null when no spare is
 * held or the SDK rejects claiming (caller falls back to regular `query()`).
 */
export function claimPrewarmedClaude(params: {
  prompt: string | AsyncIterable<SDKUserMessage>;
  options: ClaudeSdkOptions;
}): ClaudeSdkQuery | null {
  const held = spare;
  if (!held || typeof held.claim !== "function") return null;
  const cwd = params.options.cwd;
  if (!cwd) return null;
  if (spareCwd && spareCwd !== cwd) {
    return null;
  }
  if (typeof params.options.settings === "string") {
    return null;
  }
  spare = null;
  spareCwd = null;
  try {
    const cleanEnv = params.options.env
      ? Object.fromEntries(
          Object.entries(params.options.env).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
        )
      : undefined;
    const { settings, ...rest } = params.options;
    return held.claim({
      prompt: params.prompt,
      options: {
        ...rest,
        cwd,
        ...(settings ? { settings } : {}),
        ...(cleanEnv ? { env: cleanEnv } : { env: undefined }),
      },
    });
  } catch (err) {
    logger.debug({ err: err instanceof Error ? err.message : String(err) }, "claude spare claim failed");
    void Promise.resolve(held.close?.()).catch(() => {});
    return null;
  }
}

/** Release the parked spare (if any); safe to call repeatedly and on shutdown. */
export async function disposePrewarmedClaude(): Promise<void> {
  disposeGen += 1;
  const held = spare;
  spare = null;
  spareCwd = null;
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
