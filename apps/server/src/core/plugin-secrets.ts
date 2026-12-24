import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import type {
  PluginScope,
  PluginSettingDefinition,
  PluginSettingsResponse,
  PluginSettingView,
} from "@conflux/shared";
import type { DB } from "./db.js";
import { nowIso } from "./db.js";
import { logger } from "../log.js";

/**
 * Encrypted plugin secret & settings store.
 *
 * - Backed by the `plugin_settings` SQLite table (`value_json` column).
 * - `is_secret = 1` rows hold AES-256-GCM ciphertext envelopes; the key lives
 *   in a 0600-permission key file inside the Conflux dataDir.
 * - Plaintext secrets never appear in logs, HTTP responses, or non-secret
 *   read paths — masked views only report `configured` + `source`.
 */

const KEY_FILE_NAME = "plugin-secrets.key";
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const ENVELOPE_V1 = "v1";
const ENVELOPE_V2 = "v2";
const MAX_SECRET_BYTES = 16 * 1024;

function isLoopbackOrLinkLocalHost(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0.0.0.0" || h === "::") {
    return true;
  }
  if (/^127\./.test(h) || /^169\.254\./.test(h) || /^fe80:/i.test(h)) {
    return true;
  }
  return false;
}

/**
 * Manifest `default` values on `extendsNetworkPermission` settings may only
 * auto-grant safe public `https:` origins (never `http:`, loopback, or cloud
 * metadata IPs) so an untrusted manifest cannot silently grant itself localhost.
 */
export function isSafeManifestDefaultNetworkUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "https:") return false;
    if (isLoopbackOrLinkLocalHost(parsed.hostname)) return false;
    return true;
  } catch {
    return false;
  }
}

export interface ResolvedSecret {
  value: string | null;
  source: "stored" | "env" | "none" | "blocked";
  /** Present when `source === "blocked"`: why the envFallback was refused. */
  blockedReason?: string;
}

/**
 * Env var prefixes/suffixes that may NEVER be reached through a manifest
 * `envFallback` — host AI provider, cloud/system control-plane, and Conflux
 * internal secrets. These would bypass the scrubbed plugin-worker env, which
 * is the only sanctioned channel besides the encrypted store, so the gate
 * applies to builtin plugins too.
 */
const ENV_FALLBACK_ALWAYS_BLOCKED_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_",
  "OPENAI_",
  "GEMINI_",
  "GOOGLE_",
  "CODEX_",
  "CONFLUX_",
  "AWS_",
  "AZURE_",
  "GCP_",
  "GCLOUD_",
  "FIREBASE_",
  "CLOUDFLARE_",
  "VERCEL_",
  "NETLIFY_",
  "HEROKU_",
  "DATADOG_",
  "SENTRY_",
  "SSH_",
  "GIT_SSH",
] as const;

const ENV_FALLBACK_ALWAYS_BLOCKED_NAMES = new Set([
  "NPM_TOKEN",
  "NODE_AUTH_TOKEN",
  // Connection strings routinely embed passwords and service-account JSON is
  // a full credential blob — neither may flow into any plugin.
  "DATABASE_URL",
  "REDIS_URL",
  "MONGODB_URI",
  "MONGODB_URL",
  "MYSQL_URL",
  "POSTGRES_URL",
  "AMQP_URL",
  "RABBITMQ_URL",
  "ELASTICSEARCH_URL",
  "OPENSEARCH_URL",
  "MEMCACHED_URL",
  "KAFKA_URL",
  "NATS_URL",
  "SERVICE_ACCOUNT_JSON",
]);

const ENV_FALLBACK_ALWAYS_BLOCKED_SUFFIXES = [
  "_API_KEY",
  "_SECRET_KEY",
  "_PRIVATE_KEY",
  "_ACCESS_KEY",
  "_SECRET",
  "_PASSWORD",
  "_PASSPHRASE",
  "_CREDENTIALS",
  "_DATABASE_URL",
  "_DB_URL",
  "_CONNECTION_STRING",
  "_DSN",
  // Underscore-free credential tails (PGPASSWORD, MY_APIKEY, …).
  "APIKEY",
  "PASSWORD",
  "_PASS",
] as const;

/**
 * Extra credential shapes denied to non-builtin plugins: a third-party
 * manifest must not read host integration tokens either (GITHUB_TOKEN,
 * GH_TOKEN, SLACK_TOKEN, …) — those could be exfiltrated through the
 * plugin's own declared network origin. Only Conflux-shipped builtin
 * plugins (e.g. the GitHub reference plugin's GITHUB_TOKEN fallback) keep
 * that right.
 */
const ENV_FALLBACK_THIRD_PARTY_BLOCKED_SUFFIXES = ["_TOKEN", "_KEY", "_CREDENTIAL"] as const;

/** Token names that dodge the credential-shape suffixes but are host secrets all the same. */
const ENV_FALLBACK_THIRD_PARTY_BLOCKED_NAMES = new Set(["GITHUB_PAT", "GH_PAT"]);

/** Warn once per (plugin, env var) so polling plugins cannot spam the log. */
const envFallbackWarned = new Set<string>();

/** Human-readable block reason for a manifest `envFallback` name, or null when allowed. */
export function envFallbackBlockedReason(envName: string, scope?: PluginScope): string | null {
  const name = envName.trim().toUpperCase();
  const compact = name.replace(/_/g, "");
  if (ENV_FALLBACK_ALWAYS_BLOCKED_NAMES.has(name)) {
    return `envFallback 指向宿主包管理/连接串凭据（${envName}），已被拒绝`;
  }
  if (ENV_FALLBACK_ALWAYS_BLOCKED_PREFIXES.some((p) => name.startsWith(p))) {
    return `envFallback 指向宿主 AI 提供方/云/Conflux 控制面变量（${envName}），已被拒绝`;
  }
  if (ENV_FALLBACK_ALWAYS_BLOCKED_SUFFIXES.some((s) => name.endsWith(s))) {
    return `envFallback 指向宿主敏感凭据（${envName}），已被拒绝`;
  }
  // Underscore-free credential spellings (ANTHROPICKEY, CLIENTSECRET,
  // PGPASSWORD) are blocked for EVERY scope — the always tier has no
  // builtin carve-out for credential tails.
  if (["APIKEY", "PASSWORD", "PASSPHRASE", "SECRET", "KEY", "PASS"].some((tail) => compact.endsWith(tail))) {
    return `envFallback 指向宿主敏感凭据（${envName}），已被拒绝`;
  }
  if (scope !== "builtin") {
    // Token-shaped names are reserved for builtin plugins; also catch
    // underscore-free spellings (GITHUBTOKEN, MYTOKEN, GITLABPAT).
    if (
      ENV_FALLBACK_THIRD_PARTY_BLOCKED_NAMES.has(name) ||
      ENV_FALLBACK_THIRD_PARTY_BLOCKED_SUFFIXES.some((s) => name.endsWith(s)) ||
      ["TOKEN", "KEY", "CREDENTIAL", "PAT", "SECRET"].some((tail) => compact.endsWith(tail))
    ) {
      return `非内置插件不能用 envFallback 读取宿主令牌（${envName}）`;
    }
  }
  return null;
}

function makeHttpErr(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

function b64url(buf: Buffer): string {
  return buf.toString("base64url");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class PluginSecretsStore {
  private readonly dataDir: string;
  private key: Buffer | null = null;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  /** Drop the cached AES key so a fresh key file is created after a full data reset. */
  clearCachedKey(): void {
    this.key = null;
  }

  /** Load (or atomically create with 0600 permissions) the AES-256 key. */
  private loadKey(): Buffer {
    if (this.key) return this.key;
    const keyPath = join(this.dataDir, KEY_FILE_NAME);
    const readExisting = (): Buffer => {
      const raw = readFileSync(keyPath);
      if (raw.byteLength === KEY_BYTES) {
        this.key = raw;
        return raw;
      }
      throw new Error(`插件密钥文件长度非法（${raw.byteLength} 字节，期望 ${KEY_BYTES}），已拒绝解密`);
    };
    if (existsSync(keyPath)) return readExisting();

    mkdirSync(this.dataDir, { recursive: true });
    const fresh = randomBytes(KEY_BYTES);
    let fd: number | null = null;
    try {
      // Atomic exclusive create with 0600: eliminates both the world-readable
      // umask window and concurrent startup key-overwrite races.
      fd = openSync(
        keyPath,
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
        0o600,
      );
      let written = 0;
      while (written < fresh.byteLength) {
        written += writeSync(fd, fresh, written, fresh.byteLength - written);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST") {
        // Another Conflux process created the key first; adopt it instead of clobbering.
        return readExisting();
      }
      throw err;
    } finally {
      if (fd !== null) closeSync(fd);
    }
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      // Windows chmod is mostly a no-op; the dataDir confinement still applies.
    }
    this.key = fresh;
    logger.info({ keyPath }, "created plugin secrets encryption key");
    return fresh;
  }

  /**
   * AES-256-GCM encrypt:
   * - When `aad` (e.g. `pluginId:key`) is supplied -> `v2.<iv>.<tag>.<ct>` with GCM AAD binding.
   * - Otherwise -> `v1.<iv>.<tag>.<ct>`.
   */
  encrypt(plaintext: string, aad?: string): string {
    const key = this.loadKey();
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    if (aad !== undefined) {
      cipher.setAAD(Buffer.from(aad, "utf8"));
    }
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    if (tag.byteLength !== TAG_BYTES) throw new Error("AES-GCM auth tag 长度非法");
    const prefix = aad !== undefined ? ENVELOPE_V2 : ENVELOPE_V1;
    return [prefix, b64url(iv), b64url(tag), b64url(ct)].join(".");
  }

  /** Decrypt a `v2` (AAD-bound) or legacy `v1` envelope; returns null on tamper/corrupt payloads. */
  decrypt(envelope: string, aad?: string): string | null {
    const isV2 = envelope.startsWith(`${ENVELOPE_V2}.`);
    const isV1 = envelope.startsWith(`${ENVELOPE_V1}.`);
    if (!isV2 && !isV1) return null;
    if (isV2 && aad === undefined) return null;
    const parts = envelope.split(".");
    if (parts.length !== 4) return null;
    try {
      const key = this.loadKey();
      const iv = Buffer.from(parts[1], "base64url");
      const tag = Buffer.from(parts[2], "base64url");
      const ct = Buffer.from(parts[3], "base64url");
      if (iv.byteLength !== IV_BYTES || tag.byteLength !== TAG_BYTES) return null;
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      if (isV2 && aad !== undefined) {
        decipher.setAAD(Buffer.from(aad, "utf8"));
      }
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
    } catch {
      return null;
    }
  }

  // -- raw row access ---------------------------------------------------------

  private getRow(db: DB, pluginId: string, key: string): { value_json: string; is_secret: number } | undefined {
    return db
      .prepare(`SELECT value_json, is_secret FROM plugin_settings WHERE plugin_id = ? AND key = ?`)
      .get(pluginId, key) as { value_json: string; is_secret: number } | undefined;
  }

  private upsertRow(db: DB, pluginId: string, key: string, valueJson: string, isSecret: boolean): void {
    db.prepare(
      `INSERT INTO plugin_settings (plugin_id, key, value_json, is_secret, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(plugin_id, key) DO UPDATE SET
         value_json = excluded.value_json,
         is_secret = excluded.is_secret,
         updated_at = excluded.updated_at`,
    ).run(pluginId, key, valueJson, isSecret ? 1 : 0, nowIso());
  }

  /** Persist one setting; secrets are transparently encrypted with plugin/key AAD. */
  setSetting(db: DB, pluginId: string, key: string, value: unknown, isSecret: boolean): void {
    if (isSecret) {
      if (typeof value !== "string") throw makeHttpErr(400, `密钥设置 ${key} 的值必须是字符串`);
      if (Buffer.byteLength(value, "utf8") > MAX_SECRET_BYTES) {
        throw makeHttpErr(400, `密钥设置 ${key} 超过 16 KB 上限`);
      }
      this.upsertRow(db, pluginId, key, JSON.stringify(this.encrypt(value, `${pluginId}:${key}`)), true);
      return;
    }
    let json: string;
    try {
      json = JSON.stringify(value ?? null);
    } catch {
      throw makeHttpErr(400, `设置 ${key} 的值必须是可 JSON 序列化的数据`);
    }
    this.upsertRow(db, pluginId, key, json, false);
  }

  deleteSetting(db: DB, pluginId: string, key: string): void {
    db.prepare(`DELETE FROM plugin_settings WHERE plugin_id = ? AND key = ?`).run(pluginId, key);
  }

  deleteAllForPlugin(db: DB, pluginId: string): void {
    db.prepare(`DELETE FROM plugin_settings WHERE plugin_id = ?`).run(pluginId);
  }

  /** Plain (non-secret) setting value; secret rows are never decrypted here. */
  getSetting(db: DB, pluginId: string, key: string): { value: unknown; exists: boolean } {
    const row = this.getRow(db, pluginId, key);
    if (!row) return { value: undefined, exists: false };
    if (row.is_secret === 1) return { value: undefined, exists: true };
    try {
      return { value: JSON.parse(row.value_json), exists: true };
    } catch {
      return { value: undefined, exists: true };
    }
  }

  /** Decrypt a stored secret (plaintext leaves this method only toward plugin runtime). */
  getStoredSecret(db: DB, pluginId: string, key: string): string | null {
    const row = this.getRow(db, pluginId, key);
    if (!row || row.is_secret !== 1) return null;
    let envelope: unknown;
    try {
      envelope = JSON.parse(row.value_json);
    } catch {
      return null;
    }
    return typeof envelope === "string" ? this.decrypt(envelope, `${pluginId}:${key}`) : null;
  }

  /**
   * Resolve a secret per the Extension Host contract: encrypted store first,
   * then the manifest `envFallback` variable. `envFallback` is gated by
   * `envFallbackBlockedReason` (host provider/system secrets are never
   * reachable; host integration tokens only for builtin plugins) so a
   * third-party manifest cannot read the host process's secrets.
   */
  resolveSecret(
    db: DB,
    pluginId: string,
    def: PluginSettingDefinition | undefined,
    opts: { scope?: PluginScope } = {},
  ): ResolvedSecret {
    const stored = def ? this.getStoredSecret(db, pluginId, def.key) : null;
    if (stored !== null) return { value: stored, source: "stored" };
    const envName = def?.envFallback;
    if (envName) {
      const blockedReason = envFallbackBlockedReason(envName, opts.scope);
      if (blockedReason !== null) {
        const warnKey = `${pluginId}\u0000${envName}`;
        if (!envFallbackWarned.has(warnKey)) {
          envFallbackWarned.add(warnKey);
          logger.warn({ pluginId, envName, scope: opts.scope ?? null }, blockedReason);
        }
        return { value: null, source: "blocked", blockedReason };
      }
      if (typeof process.env[envName] === "string" && process.env[envName] !== "") {
        return { value: process.env[envName] as string, source: "env" };
      }
    }
    return { value: null, source: "none" };
  }

  // -- masked HTTP views --------------------------------------------------------

  private settingView(
    db: DB,
    pluginId: string,
    def: PluginSettingDefinition,
    scope?: PluginScope,
  ): PluginSettingView {
    const view: PluginSettingView = {
      key: def.key,
      label: def.label ?? def.key,
      type: def.type,
      description: def.description ?? null,
      required: def.required === true,
      env_fallback: def.envFallback ?? null,
      extends_network_permission: def.extendsNetworkPermission === true,
      ...(def.default !== undefined ? { default: def.default } : {}),
    };
    if (def.type === "secret") {
      const resolved = this.resolveSecret(db, pluginId, def, { scope });
      view.configured = resolved.value !== null;
      view.source = resolved.source;
      if (resolved.source === "blocked") {
        view.blocked_reason = resolved.blockedReason ?? null;
      }
      return view;
    }
    const { value, exists } = this.getSetting(db, pluginId, def.key);
    view.value = exists ? value : def.default;
    return view;
  }

  /** Masked settings view: secret values are never included. */
  listSettingsView(
    db: DB,
    pluginId: string,
    defs: PluginSettingDefinition[],
    scope?: PluginScope,
  ): PluginSettingsResponse {
    return {
      plugin_id: pluginId,
      settings: defs.map((def) => this.settingView(db, pluginId, def, scope)),
    };
  }

  /**
   * Validate + persist a settings patch. Unknown keys are rejected; secret
   * values are encrypted before storage; null/"" clears a key.
   */
  updateSettings(
    db: DB,
    pluginId: string,
    defs: PluginSettingDefinition[],
    values: Record<string, unknown>,
    scope?: PluginScope,
  ): PluginSettingsResponse {
    if (!isPlainObject(values)) throw makeHttpErr(400, "values 必须是 JSON 对象");
    const byKey = new Map(defs.map((def) => [def.key, def]));
    for (const [key, value] of Object.entries(values)) {
      const def = byKey.get(key);
      if (!def) throw makeHttpErr(400, `未声明的设置项：${key}`);
      const clearing = value === null || value === "";
      if (def.type === "secret") {
        if (clearing) {
          this.deleteSetting(db, pluginId, key);
          continue;
        }
        if (typeof value !== "string") throw makeHttpErr(400, `密钥设置 ${key} 的值必须是字符串`);
        this.setSetting(db, pluginId, key, value, true);
        continue;
      }
      if (clearing) {
        this.deleteSetting(db, pluginId, key);
        continue;
      }
      if (def.type === "string" && typeof value !== "string") {
        throw makeHttpErr(400, `设置 ${key} 必须是字符串`);
      }
      if (def.type === "number" && (typeof value !== "number" || !Number.isFinite(value))) {
        throw makeHttpErr(400, `设置 ${key} 必须是数字`);
      }
      if (def.type === "boolean" && typeof value !== "boolean") {
        throw makeHttpErr(400, `设置 ${key} 必须是布尔值`);
      }
      if (def.extendsNetworkPermission === true && def.type === "string") {
        const parsed = new URL(String(value));
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
          throw makeHttpErr(400, `设置 ${key} 必须是 http(s) URL`);
        }
      }
      this.setSetting(db, pluginId, key, value, false);
    }
    return this.listSettingsView(db, pluginId, defs, scope);
  }

  /**
   * Current network prefixes granted by `extendsNetworkPermission` settings
   * (unset keys fall back to their declared default).
   */
  networkGrantedSettingPrefixes(db: DB, pluginId: string, defs: PluginSettingDefinition[]): string[] {
    const out: string[] = [];
    for (const def of defs) {
      if (def.extendsNetworkPermission !== true || def.type !== "string") continue;
      const { value, exists } = this.getSetting(db, pluginId, def.key);
      if (exists) {
        if (typeof value === "string" && value.trim() !== "") out.push(value.trim());
      } else if (typeof def.default === "string" && isSafeManifestDefaultNetworkUrl(def.default)) {
        out.push(def.default.trim());
      }
    }
    return out;
  }
}
