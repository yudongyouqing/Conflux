import type { SkillScope, SlashCommandItem, TurnSkillReference } from "@conflux/shared";

export interface CodexSkillOption {
  name: string;
  description: string;
  path: string;
  scope?: SkillScope | null;
}

const MAX_TURN_SKILLS = 16;

const DOLLAR_TRIGGER_RE = /(?:^|[\s([{"'（【「『，。！？、；：])\$([^\s$]*)$/;
const DOLLAR_REPLACE_RE = /(^|[\s([{"'（【「『，。！？、；：])\$([^\s$]*)$/;
const DOLLAR_TOKEN_RE =
  /(?:^|[\s([{"'（【「『，。！？、；：])\$([^\s$,!?;:()[\]{}"'，。！？、；：（）【】「」『』]+)/g;

/**
 * Extract Codex-invocable skills from the aggregated thread commands list.
 * Any entry carrying a resolved `skill_path` (from live Codex `skills/list` or
 * offline `.codex/skills` / `.agents/skills` discovery) can be invoked with `$name`.
 */
export function buildCodexSkillOptions(commands: SlashCommandItem[]): CodexSkillOption[] {
  const seen = new Set<string>();
  const out: CodexSkillOption[] = [];
  for (const cmd of commands) {
    const name = cmd.name?.trim();
    const path = cmd.skill_path?.trim();
    if (!name || !path) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      description: cmd.description || "本机已启用 Skill",
      path,
      scope: cmd.scope ?? null,
    });
  }
  return out;
}

/**
 * Detect an active trailing `$query` trigger in the composer input.
 * Returns the query text after `$`, or `null` when no `$` trigger is active.
 */
export function extractDollarSkillTrigger(prompt: string): string | null {
  const match = DOLLAR_TRIGGER_RE.exec(prompt);
  return match ? match[1] : null;
}

/** Replace the trailing `$query` trigger with `$<skillName> `. */
export function insertDollarSkillToken(prompt: string, skillName: string): string {
  return prompt.replace(DOLLAR_REPLACE_RE, (_full, prefix: string) => `${prefix}$${skillName} `);
}

/** Rank and filter Codex skill options for a `$query`. */
export function filterCodexSkillOptions(
  options: CodexSkillOption[],
  query: string,
): CodexSkillOption[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return options;
  const rank = (opt: CodexSkillOption) => {
    const name = opt.name.toLowerCase();
    if (name === needle) return 0;
    if (name.startsWith(needle)) return 1;
    if (name.includes(needle)) return 2;
    if (opt.description.toLowerCase().includes(needle)) return 3;
    return 99;
  };
  return options
    .map((opt) => ({ opt, score: rank(opt) }))
    .filter((entry) => entry.score < 99)
    .sort((a, b) => a.score - b.score)
    .map((entry) => entry.opt);
}

/**
 * Resolve every `$<skill-name>` token in a prompt against the thread's known
 * Codex skills so `POST /threads/:id/prompt` can pass native `{ name, path }`
 * `UserInput { type: "skill" }` blocks to Codex App-Server `turn/start`.
 */
export function collectCodexTurnSkills(
  prompt: string,
  options: CodexSkillOption[],
): TurnSkillReference[] {
  if (!prompt || options.length === 0) return [];
  const byName = new Map<string, CodexSkillOption>();
  for (const opt of options) {
    const key = opt.name.toLowerCase();
    if (!byName.has(key)) byName.set(key, opt);
  }
  const seenPaths = new Set<string>();
  const resolved: TurnSkillReference[] = [];
  DOLLAR_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DOLLAR_TOKEN_RE.exec(prompt)) !== null) {
    const token = match[1].replace(/\.+$/, "");
    if (!token) continue;
    const hit = byName.get(token.toLowerCase());
    if (!hit || seenPaths.has(hit.path)) continue;
    seenPaths.add(hit.path);
    resolved.push({ name: hit.name, path: hit.path });
    if (resolved.length >= MAX_TURN_SKILLS) break;
  }
  return resolved;
}
