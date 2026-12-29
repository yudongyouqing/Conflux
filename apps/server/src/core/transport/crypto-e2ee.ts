import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DeviceIdentityPublic, E2eeWireFrame } from "@conflux/shared";
import { AppError } from "../errors/index.js";

export interface LocalDeviceIdentity extends DeviceIdentityPublic {
  x25519_private_key: string;
  ed25519_private_key: string;
}

const IDENTITY_FILENAME = "device-identity.json";
const HANDSHAKE_INFO_INIT = Buffer.from("conflux-e2ee-v1-init", "utf8");
const HANDSHAKE_INFO_SESSION = Buffer.from("conflux-e2ee-v1-session", "utf8");
const HANDSHAKE_MAX_SKEW_MS = 5 * 60_000;
const HANDSHAKE_REPLAY_TTL_MS = 10 * 60_000;
const HANDSHAKE_REPLAY_MAX_ENTRIES = 10_000;

// Bounded in-memory replay cache of seen client ephemeral keys within the
// handshake freshness window.
const seenHandshakeEphemerals = new Map<string, number>();

function recordHandshakeEphemeral(ephemeralPub: string, nowMs: number): boolean {
  if (seenHandshakeEphemerals.size >= HANDSHAKE_REPLAY_MAX_ENTRIES) {
    for (const [k, exp] of seenHandshakeEphemerals) {
      if (exp <= nowMs) seenHandshakeEphemerals.delete(k);
    }
    if (seenHandshakeEphemerals.size >= HANDSHAKE_REPLAY_MAX_ENTRIES) {
      const oldestKey = seenHandshakeEphemerals.keys().next().value;
      if (oldestKey !== undefined) seenHandshakeEphemerals.delete(oldestKey);
    }
  }
  const existingExp = seenHandshakeEphemerals.get(ephemeralPub);
  if (existingExp !== undefined && existingExp > nowMs) {
    return false;
  }
  seenHandshakeEphemerals.set(ephemeralPub, nowMs + HANDSHAKE_REPLAY_TTL_MS);
  return true;
}

export function writeFileAtomicSecure(path: string, content: string): void {
  const tmpPath = `${path}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      chmodSync(tmpPath, 0o600);
    } catch { /* ignore */ }
  }
  renameSync(tmpPath, path);
}

function b64uEncode(buf: Buffer): string {
  return buf.toString("base64url");
}

function b64uDecode(raw: string): Buffer {
  return Buffer.from(raw, "base64url");
}

export function computeKeyFingerprint(x25519PubB64u: string, ed25519PubB64u: string): string {
  const hash = createHash("sha256")
    .update(x25519PubB64u)
    .update(":")
    .update(ed25519PubB64u)
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();
  return `${hash.slice(0, 4)}-${hash.slice(4, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}`;
}

export function generateDeviceIdentity(nodeId = randomUUID()): LocalDeviceIdentity {
  const x = generateKeyPairSync("x25519");
  const ed = generateKeyPairSync("ed25519");
  const xPub = b64uEncode(x.publicKey.export({ type: "spki", format: "der" }));
  const xPriv = b64uEncode(x.privateKey.export({ type: "pkcs8", format: "der" }));
  const edPub = b64uEncode(ed.publicKey.export({ type: "spki", format: "der" }));
  const edPriv = b64uEncode(ed.privateKey.export({ type: "pkcs8", format: "der" }));
  return {
    node_id: nodeId,
    x25519_public_key: xPub,
    x25519_private_key: xPriv,
    ed25519_public_key: edPub,
    ed25519_private_key: edPriv,
    fingerprint: computeKeyFingerprint(xPub, edPub),
    created_at: new Date().toISOString(),
  };
}

export function toPublicIdentity(identity: LocalDeviceIdentity): DeviceIdentityPublic {
  return {
    node_id: identity.node_id,
    x25519_public_key: identity.x25519_public_key,
    ed25519_public_key: identity.ed25519_public_key,
    fingerprint: identity.fingerprint,
    created_at: identity.created_at,
  };
}

export function loadOrCreateDeviceIdentity(dataDir: string): LocalDeviceIdentity {
  const dir = resolve(dataDir);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const path = join(dir, IDENTITY_FILENAME);
  if (existsSync(path)) {
    let parsed: Partial<LocalDeviceIdentity>;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<LocalDeviceIdentity>;
    } catch (err) {
      throw new AppError(
        {
          code: "DATA_CORRUPT",
          title: "设备密钥文件损坏",
          message: `无法解析 ${path}，为防止静默重置密钥导致所有已配对设备失效，已拒绝覆盖。`,
          detail: err instanceof Error ? err.message : String(err),
          severity: "modal",
          retryable: false,
        },
        500,
      );
    }
    if (
      typeof parsed.node_id === "string" &&
      typeof parsed.x25519_public_key === "string" &&
      typeof parsed.x25519_private_key === "string" &&
      typeof parsed.ed25519_public_key === "string" &&
      typeof parsed.ed25519_private_key === "string"
    ) {
      return {
        node_id: parsed.node_id,
        x25519_public_key: parsed.x25519_public_key,
        x25519_private_key: parsed.x25519_private_key,
        ed25519_public_key: parsed.ed25519_public_key,
        ed25519_private_key: parsed.ed25519_private_key,
        fingerprint: computeKeyFingerprint(parsed.x25519_public_key, parsed.ed25519_public_key),
        created_at: typeof parsed.created_at === "string" ? parsed.created_at : new Date().toISOString(),
      };
    }
    throw new AppError(
      {
        code: "DATA_CORRUPT",
        title: "设备密钥文件字段不完整",
        message: `${path} 缺少必需的公钥或私钥字段，请检查后重试或执行重置。`,
        severity: "modal",
        retryable: false,
      },
      500,
    );
  }
  const fresh = generateDeviceIdentity();
  writeFileAtomicSecure(path, `${JSON.stringify(fresh, null, 2)}\n`);
  return fresh;
}

function importX25519Public(b64u: string) {
  return createPublicKey({ key: b64uDecode(b64u), format: "der", type: "spki" });
}

function importX25519Private(b64u: string) {
  return createPrivateKey({ key: b64uDecode(b64u), format: "der", type: "pkcs8" });
}

function importEd25519Public(b64u: string) {
  return createPublicKey({ key: b64uDecode(b64u), format: "der", type: "spki" });
}

function importEd25519Private(b64u: string) {
  return createPrivateKey({ key: b64uDecode(b64u), format: "der", type: "pkcs8" });
}

function aeadEncrypt(key: Buffer, nonce: Buffer, plaintext: Buffer, aad: Buffer): { ciphertext: string; tag: string } {
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { ciphertext: b64uEncode(enc), tag: b64uEncode(cipher.getAuthTag()) };
}

function aeadDecrypt(key: Buffer, nonce: Buffer, ciphertextB64u: string, tagB64u: string, aad: Buffer): Buffer {
  const ciphertext = b64uDecode(ciphertextB64u);
  const tag = b64uDecode(tagB64u);
  const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  decipher.setAAD(aad, { plaintextLength: ciphertext.length });
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function buildCounterNonce(prefix4: Buffer, seq: number): Buffer {
  const nonce = Buffer.alloc(12);
  prefix4.copy(nonce, 0, 0, 4);
  nonce.writeBigUInt64BE(BigInt(seq), 4);
  return nonce;
}

export class E2eeSession {
  private txSeq = 0;
  private lastRxSeq = 0;

  constructor(
    private readonly txKey: Buffer,
    private readonly rxKey: Buffer,
    private readonly txNoncePrefix: Buffer,
    private readonly rxNoncePrefix: Buffer,
    readonly peerFingerprint: string,
  ) {}

  encrypt(payload: unknown): Extract<E2eeWireFrame, { kind: "data" }> {
    if (this.txSeq >= Number.MAX_SAFE_INTEGER) {
      throw new AppError(
        {
          code: "E2EE_HANDSHAKE_FAILED",
          title: "加密会话序号已达上限",
          message: "请重新建立端到端加密会话以轮换密钥。",
          severity: "modal",
          retryable: true,
        },
        403,
      );
    }
    this.txSeq += 1;
    const seq = this.txSeq;
    const nonce = buildCounterNonce(this.txNoncePrefix, seq);
    const aad = Buffer.from(`data:${seq}`, "utf8");
    const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
    const { ciphertext, tag } = aeadEncrypt(this.txKey, nonce, plaintext, aad);
    return {
      kind: "data",
      seq,
      nonce: b64uEncode(nonce),
      ciphertext,
      tag,
    };
  }

  decrypt<T = unknown>(frame: Extract<E2eeWireFrame, { kind: "data" }>): T {
    if (!Number.isSafeInteger(frame.seq) || frame.seq <= this.lastRxSeq) {
      throw new AppError(
        {
          code: "E2EE_HANDSHAKE_FAILED",
          title: "端到端加密防重放校验失败",
          message: `检测到过期或重复的加密帧序号（seq=${frame.seq} <= ${this.lastRxSeq}），已拒绝该消息。`,
          severity: "modal",
          retryable: false,
        },
        403,
      );
    }
    const expectedNonce = buildCounterNonce(this.rxNoncePrefix, frame.seq);
    const providedNonce = b64uDecode(frame.nonce);
    if (providedNonce.length !== 12 || !providedNonce.equals(expectedNonce)) {
      throw new AppError(
        {
          code: "E2EE_HANDSHAKE_FAILED",
          title: "端到端加密 Nonce 校验失败",
          message: "加密帧 Nonce 与会话计数器不匹配，已中止会话。",
          severity: "modal",
          retryable: false,
        },
        403,
      );
    }
    try {
      const aad = Buffer.from(`data:${frame.seq}`, "utf8");
      const plain = aeadDecrypt(this.rxKey, expectedNonce, frame.ciphertext, frame.tag, aad);
      this.lastRxSeq = frame.seq;
      return JSON.parse(plain.toString("utf8")) as T;
    } catch {
      throw new AppError(
        {
          code: "E2EE_HANDSHAKE_FAILED",
          title: "端到端密文解密失败",
          message: "消息完整性认证失败（可能被篡改或密钥不匹配）。",
          severity: "modal",
          retryable: false,
        },
        403,
      );
    }
  }
}

export interface InitiatorHandshakeState {
  frame: Extract<E2eeWireFrame, { kind: "handshake_init" }>;
  complete: (ack: Extract<E2eeWireFrame, { kind: "handshake_ack" }>) => E2eeSession;
}

// Client initiates authenticated ECDH handshake against a pinned server public key.
export function beginClientHandshake(input: {
  clientIdentity: LocalDeviceIdentity;
  clientLabel: string;
  serverX25519Pub: string;
  serverEd25519Pub: string;
  pairingToken?: string;
}): InitiatorHandshakeState {
  const eph = generateKeyPairSync("x25519");
  const ephPubB64u = b64uEncode(eph.publicKey.export({ type: "spki", format: "der" }));
  const serverXKey = importX25519Public(input.serverX25519Pub);
  const clientStaticPriv = importX25519Private(input.clientIdentity.x25519_private_key);

  const dhES = diffieHellman({ privateKey: eph.privateKey, publicKey: serverXKey });
  const dhSS = diffieHellman({ privateKey: clientStaticPriv, publicKey: serverXKey });
  const initKey = Buffer.from(
    hkdfSync("sha256", Buffer.concat([dhES, dhSS]), b64uDecode(ephPubB64u), HANDSHAKE_INFO_INIT, 32),
  );
  const initNonce = randomBytes(12);
  // Bind every identity field (including Ed25519 key & client label) into the
  // AEAD AAD and prove possession of the client Ed25519 private key via signature.
  const aad = Buffer.from(
    `init:${ephPubB64u}:${input.clientIdentity.x25519_public_key}:${input.clientIdentity.ed25519_public_key}:${input.clientLabel}`,
    "utf8",
  );
  const clientPopSig = b64uEncode(
    cryptoSign(null, aad, importEd25519Private(input.clientIdentity.ed25519_private_key)),
  );
  const initBody = Buffer.from(
    JSON.stringify({
      ts: Date.now(),
      client_node_id: input.clientIdentity.node_id,
      client_ed25519_pub: input.clientIdentity.ed25519_public_key,
      client_label: input.clientLabel,
      client_ed25519_sig: clientPopSig,
      ...(input.pairingToken ? { pairing_token: input.pairingToken } : {}),
    }),
    "utf8",
  );
  const { ciphertext, tag } = aeadEncrypt(initKey, initNonce, initBody, aad);

  const frame: Extract<E2eeWireFrame, { kind: "handshake_init" }> = {
    kind: "handshake_init",
    ephemeral_pub: ephPubB64u,
    client_x25519_pub: input.clientIdentity.x25519_public_key,
    client_ed25519_pub: input.clientIdentity.ed25519_public_key,
    client_label: input.clientLabel,
    nonce: b64uEncode(initNonce),
    ciphertext,
    tag,
  };

  return {
    frame,
    complete(ack) {
      // Verify server's Ed25519 signature over both ephemeral keys and client identity against pinned key.
      const transcript = Buffer.from(
        `ack:${ephPubB64u}:${ack.ephemeral_pub}:${input.clientIdentity.x25519_public_key}:${input.clientIdentity.ed25519_public_key}`,
        "utf8",
      );
      const validSig = cryptoVerify(
        null,
        transcript,
        importEd25519Public(input.serverEd25519Pub),
        b64uDecode(ack.server_ed25519_sig),
      );
      if (!validSig) {
        throw new AppError(
          {
            code: "E2EE_PUBLIC_KEY_MISMATCH",
            title: "对端公钥签名校验失败",
            message: "服务端身份签名与配对公钥不匹配（可能遇到中间人攻击或对端密钥已重置），已拒绝连接。",
            severity: "modal",
            retryable: false,
          },
          403,
        );
      }
      const serverEphPub = importX25519Public(ack.ephemeral_pub);
      const dhEE = diffieHellman({ privateKey: eph.privateKey, publicKey: serverEphPub });
      const keyMaterial = Buffer.from(
        hkdfSync(
          "sha256",
          Buffer.concat([dhES, dhSS, dhEE]),
          transcript,
          HANDSHAKE_INFO_SESSION,
          72,
        ),
      );
      const c2sKey = keyMaterial.subarray(0, 32);
      const s2cKey = keyMaterial.subarray(32, 64);
      const c2sPrefix = keyMaterial.subarray(64, 68);
      const s2cPrefix = keyMaterial.subarray(68, 72);

      // Verify ack ciphertext confirms server derived identical session keys.
      try {
        const plain = aeadDecrypt(
          s2cKey,
          b64uDecode(ack.nonce),
          ack.ciphertext,
          ack.tag,
          transcript,
        );
        const parsed = JSON.parse(plain.toString("utf8")) as { ok?: boolean };
        if (parsed.ok !== true) throw new Error("invalid ack body");
      } catch {
        throw new AppError(
          {
            code: "E2EE_HANDSHAKE_FAILED",
            title: "端到端密钥协商失败",
            message: "握手确认帧校验失败，无法建立安全加密通道。",
            severity: "modal",
            retryable: true,
          },
          403,
        );
      }

      return new E2eeSession(
        c2sKey,
        s2cKey,
        c2sPrefix,
        s2cPrefix,
        computeKeyFingerprint(input.serverX25519Pub, input.serverEd25519Pub),
      );
    },
  };
}

export interface ServerHandshakeResult {
  ack: Extract<E2eeWireFrame, { kind: "handshake_ack" }>;
  session: E2eeSession;
  clientNodeId: string;
  pairingToken?: string;
}

export function acceptClientHandshake(input: {
  serverIdentity: LocalDeviceIdentity;
  init: Extract<E2eeWireFrame, { kind: "handshake_init" }>;
}): ServerHandshakeResult {
  let dhES: Buffer;
  let dhSS: Buffer;
  let decryptedPayload: {
    ts?: number;
    client_node_id?: string;
    client_ed25519_pub?: string;
    client_label?: string;
    client_ed25519_sig?: string;
    pairing_token?: string;
  };
  const aad = Buffer.from(
    `init:${input.init.ephemeral_pub}:${input.init.client_x25519_pub}:${input.init.client_ed25519_pub}:${input.init.client_label}`,
    "utf8",
  );
  try {
    const serverStaticPriv = importX25519Private(input.serverIdentity.x25519_private_key);
    const clientEphPub = importX25519Public(input.init.ephemeral_pub);
    const clientStaticPub = importX25519Public(input.init.client_x25519_pub);
    dhES = diffieHellman({ privateKey: serverStaticPriv, publicKey: clientEphPub });
    dhSS = diffieHellman({ privateKey: serverStaticPriv, publicKey: clientStaticPub });
    const initKey = Buffer.from(
      hkdfSync(
        "sha256",
        Buffer.concat([dhES, dhSS]),
        b64uDecode(input.init.ephemeral_pub),
        HANDSHAKE_INFO_INIT,
        32,
      ),
    );
    const plain = aeadDecrypt(
      initKey,
      b64uDecode(input.init.nonce),
      input.init.ciphertext,
      input.init.tag,
      aad,
    );
    decryptedPayload = JSON.parse(plain.toString("utf8")) as typeof decryptedPayload;
  } catch {
    throw new AppError(
      {
        code: "E2EE_HANDSHAKE_FAILED",
        title: "客户端加密握手解析失败",
        message: "无法解密对端握手帧（公钥不匹配或握手载荷损坏）。",
        severity: "modal",
        retryable: false,
      },
      403,
    );
  }

  // Verify client Ed25519 proof-of-possession and identity consistency.
  if (
    decryptedPayload.client_ed25519_pub !== input.init.client_ed25519_pub ||
    decryptedPayload.client_label !== input.init.client_label ||
    typeof decryptedPayload.client_ed25519_sig !== "string"
  ) {
    throw new AppError(
      {
        code: "E2EE_HANDSHAKE_FAILED",
        title: "客户端身份声明校验失败",
        message: "握手外层身份字段与加密载荷不一致，已拒绝连接。",
        severity: "modal",
        retryable: false,
      },
      403,
    );
  }
  let validClientSig: boolean;
  try {
    validClientSig = cryptoVerify(
      null,
      aad,
      importEd25519Public(input.init.client_ed25519_pub),
      b64uDecode(decryptedPayload.client_ed25519_sig),
    );
  } catch {
    validClientSig = false;
  }
  if (!validClientSig) {
    throw new AppError(
      {
        code: "E2EE_PUBLIC_KEY_MISMATCH",
        title: "客户端公钥签名校验失败",
        message: "对端未能证明持有声明的 Ed25519 私钥，已拒绝握手。",
        severity: "modal",
        retryable: false,
      },
      403,
    );
  }

  const nowMs = Date.now();
  if (
    typeof decryptedPayload.ts !== "number" ||
    !Number.isFinite(decryptedPayload.ts) ||
    Math.abs(nowMs - decryptedPayload.ts) > HANDSHAKE_MAX_SKEW_MS
  ) {
    throw new AppError(
      {
        code: "E2EE_HANDSHAKE_FAILED",
        title: "握手时间戳超出允许范围",
        message: "加密握手时间偏差超过 5 分钟（可能为重放帧或设备时钟偏差），已拒绝连接。",
        severity: "modal",
        retryable: true,
      },
      403,
    );
  }

  if (!recordHandshakeEphemeral(input.init.ephemeral_pub, nowMs)) {
    throw new AppError(
      {
        code: "E2EE_HANDSHAKE_FAILED",
        title: "检测到重放握手帧",
        message: "该临时握手密钥已被使用，已拒绝重放请求。",
        severity: "modal",
        retryable: false,
      },
      403,
    );
  }

  const serverEph = generateKeyPairSync("x25519");
  const serverEphPubB64u = b64uEncode(serverEph.publicKey.export({ type: "spki", format: "der" }));
  const dhEE = diffieHellman({
    privateKey: serverEph.privateKey,
    publicKey: importX25519Public(input.init.ephemeral_pub),
  });
  const transcript = Buffer.from(
    `ack:${input.init.ephemeral_pub}:${serverEphPubB64u}:${input.init.client_x25519_pub}:${input.init.client_ed25519_pub}`,
    "utf8",
  );
  const keyMaterial = Buffer.from(
    hkdfSync("sha256", Buffer.concat([dhES, dhSS, dhEE]), transcript, HANDSHAKE_INFO_SESSION, 72),
  );
  const c2sKey = keyMaterial.subarray(0, 32);
  const s2cKey = keyMaterial.subarray(32, 64);
  const c2sPrefix = keyMaterial.subarray(64, 68);
  const s2cPrefix = keyMaterial.subarray(68, 72);

  const sig = cryptoSign(null, transcript, importEd25519Private(input.serverIdentity.ed25519_private_key));
  const ackNonce = randomBytes(12);
  const { ciphertext, tag } = aeadEncrypt(
    s2cKey,
    ackNonce,
    Buffer.from(JSON.stringify({ ok: true, node_id: input.serverIdentity.node_id }), "utf8"),
    transcript,
  );

  return {
    ack: {
      kind: "handshake_ack",
      ephemeral_pub: serverEphPubB64u,
      server_ed25519_sig: b64uEncode(sig),
      nonce: b64uEncode(ackNonce),
      ciphertext,
      tag,
    },
    session: new E2eeSession(
      s2cKey,
      c2sKey,
      s2cPrefix,
      c2sPrefix,
      computeKeyFingerprint(input.init.client_x25519_pub, input.init.client_ed25519_pub),
    ),
    clientNodeId: decryptedPayload.client_node_id || input.init.client_x25519_pub.slice(0, 12),
    pairingToken: decryptedPayload.pairing_token,
  };
}
