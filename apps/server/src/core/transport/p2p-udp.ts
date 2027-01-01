import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import dgram, { type RemoteInfo, type Socket } from "node:dgram";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import type { P2pIceCandidate, P2pSignalMessage } from "@conflux/shared";
import { AppError } from "../errors/index.js";
import type { MultiplexedRpcRequest } from "./relay-client.js";

const STUN_MAGIC_COOKIE = 0x2112a442;
const STUN_BINDING_REQUEST = 0x0001;
const STUN_BINDING_RESPONSE = 0x0101;
const STUN_ATTR_XOR_MAPPED_ADDRESS = 0x0020;
const STUN_ATTR_MAPPED_ADDRESS = 0x0001;
const MAX_SAFE_UDP_PACKET_BYTES = 56_000;
const MAX_TOTAL_OFFERS = 256;
const MAX_OFFERS_PER_SESSION = 4;

type UdpDirection = "c2s" | "s2c";

type UdpWirePacket =
  | {
      kind: "punch" | "punch_ack";
      offer_id: string;
      nonce: string;
      mac: string;
      ts: number;
    }
  | {
      kind: "data";
      offer_id: string;
      seq: number;
      nonce: string;
      ciphertext: string;
      tag: string;
    };

type UdpInnerPayload =
  | {
      kind: "rpc_req";
      stream_id: string;
      method: string;
      path: string;
      body?: unknown;
      headers?: Record<string, string>;
    }
  | {
      kind: "rpc_res";
      stream_id: string;
      status: number;
      body: unknown;
    }
  | {
      kind: "ping";
      stream_id: string;
      ts: number;
    }
  | {
      kind: "pong";
      stream_id: string;
      ts: number;
    };

// 128-bit sliding anti-replay window (RFC 6479 style) so out-of-order UDP
// datagrams within 128 packets succeed without tearing down P2P while duplicates
// and stale packets are still strictly rejected.
export class SlidingReplayWindow {
  private maxSeq = 0;
  private bitmap = 0n;
  private readonly windowSize: number;

  constructor(windowSize = 128) {
    this.windowSize = Math.max(8, Math.min(256, windowSize));
  }

  canAccept(seq: number): boolean {
    if (!Number.isSafeInteger(seq) || seq <= 0) return false;
    if (seq > this.maxSeq) return true;
    const diff = this.maxSeq - seq;
    if (diff >= this.windowSize) return false;
    const bit = 1n << BigInt(diff);
    return (this.bitmap & bit) === 0n;
  }

  commit(seq: number): boolean {
    if (!this.canAccept(seq)) return false;
    if (seq > this.maxSeq) {
      const shift = seq - this.maxSeq;
      if (shift >= this.windowSize) {
        this.bitmap = 1n;
      } else {
        const mask = (1n << BigInt(this.windowSize)) - 1n;
        this.bitmap = ((this.bitmap << BigInt(shift)) | 1n) & mask;
      }
      this.maxSeq = seq;
      return true;
    }
    const diff = this.maxSeq - seq;
    this.bitmap |= 1n << BigInt(diff);
    return true;
  }
}

function deriveDirectionalUdpKeys(masterKey: Buffer, offerId: string): { c2sKey: Buffer; s2cKey: Buffer } {
  const salt = Buffer.from(offerId, "utf8");
  const c2sKey = Buffer.from(hkdfSync("sha256", masterKey, salt, Buffer.from("conflux-p2p-c2s", "utf8"), 32));
  const s2cKey = Buffer.from(hkdfSync("sha256", masterKey, salt, Buffer.from("conflux-p2p-s2c", "utf8"), 32));
  return { c2sKey, s2cKey };
}

function computePunchMac(punchToken: string, kind: "punch" | "punch_ack", offerId: string, nonce: string): string {
  return createHmac("sha256", punchToken).update(`${kind}:${offerId}:${nonce}`).digest("base64url");
}

function verifyPunchMac(
  punchToken: string,
  kind: "punch" | "punch_ack",
  offerId: string,
  nonce: unknown,
  mac: unknown,
): boolean {
  if (typeof nonce !== "string" || typeof mac !== "string" || !nonce || !mac) return false;
  try {
    const expected = createHmac("sha256", punchToken).update(`${kind}:${offerId}:${nonce}`).digest();
    const actual = Buffer.from(mac, "base64url");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

function encryptUdpPayload(
  key: Buffer,
  dir: UdpDirection,
  offerId: string,
  seq: number,
  payload: UdpInnerPayload,
): UdpWirePacket {
  const nonce = randomBytes(12);
  const aad = Buffer.from(`p2p:${dir}:${offerId}:${seq}`, "utf8");
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  cipher.setAAD(aad, { plaintextLength: plaintext.length });
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    kind: "data",
    offer_id: offerId,
    seq,
    nonce: nonce.toString("base64url"),
    ciphertext: ciphertext.toString("base64url"),
    tag: cipher.getAuthTag().toString("base64url"),
  };
}

function decryptUdpPayload(
  key: Buffer,
  dir: UdpDirection,
  packet: Extract<UdpWirePacket, { kind: "data" }>,
): UdpInnerPayload {
  if (
    typeof packet.nonce !== "string" ||
    typeof packet.ciphertext !== "string" ||
    typeof packet.tag !== "string"
  ) {
    throw new Error("invalid udp data frame fields");
  }
  const nonce = Buffer.from(packet.nonce, "base64url");
  const ciphertext = Buffer.from(packet.ciphertext, "base64url");
  const tag = Buffer.from(packet.tag, "base64url");
  const aad = Buffer.from(`p2p:${dir}:${packet.offer_id}:${packet.seq}`, "utf8");
  const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
  decipher.setAuthTag(tag);
  decipher.setAAD(aad, { plaintextLength: ciphertext.length });
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as UdpInnerPayload;
}

function isPrivateOrLanIpv4(ip: string): boolean {
  return (
    ip.startsWith("10.") ||
    ip.startsWith("192.168.") ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)
  );
}

export function isAllowedUdpCandidateTarget(
  ip: unknown,
  port: unknown,
  allowLoopback = false,
): ip is string {
  if (typeof ip !== "string" || !isIPv4(ip)) return false;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  const octets = ip.split(".").map(Number);
  if (octets.length !== 4 || octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return false;
  const [a, b, , d] = octets;
  // Reject 0.0.0.0/8, multicast (224.0.0.0/4), reserved/broadcast (240.0.0.0/4), link-local 169.254/16
  if (a === 0 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (d === 255 && a === 255) return false;
  // Reject loopback unless explicitly enabled (for local tests)
  if (a === 127 && !allowLoopback) return false;
  return true;
}

export function gatherLocalUdpCandidates(boundPort: number, includeLoopback = false): P2pIceCandidate[] {
  const candidates: P2pIceCandidate[] = [];
  const seen = new Set<string>();
  const ifaces = networkInterfaces();

  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family !== "IPv4") continue;
      if (info.internal && !includeLoopback) continue;
      if (seen.has(info.address)) continue;
      seen.add(info.address);
      const priority = info.internal ? 50 : isPrivateOrLanIpv4(info.address) ? 120 : 100;
      candidates.push({
        ip: info.address,
        port: boundPort,
        type: "host",
        priority,
      });
    }
  }

  if (includeLoopback && !seen.has("127.0.0.1")) {
    candidates.push({ ip: "127.0.0.1", port: boundPort, type: "host", priority: 50 });
  }

  return candidates.sort((a, b) => b.priority - a.priority);
}

// RFC 5389 STUN Binding Request to discover a server-reflexive (srflx) UDP endpoint.
export async function probeStunReflexiveAddress(
  socket: Socket,
  stunHost: string,
  stunPort = 3478,
  timeoutMs = 800,
): Promise<P2pIceCandidate | null> {
  const txId = randomBytes(12);
  const req = Buffer.alloc(20);
  req.writeUInt16BE(STUN_BINDING_REQUEST, 0);
  req.writeUInt16BE(0, 2);
  req.writeUInt32BE(STUN_MAGIC_COOKIE, 4);
  txId.copy(req, 8);

  return new Promise<P2pIceCandidate | null>((resolve) => {
    let settled = false;
    const done = (val: P2pIceCandidate | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("error", onError);
      resolve(val);
    };

    const onError = () => done(null);

    const onMessage = (msg: Buffer) => {
      if (msg.length < 20) return;
      const msgType = msg.readUInt16BE(0);
      const magic = msg.readUInt32BE(4);
      if (msgType !== STUN_BINDING_RESPONSE || magic !== STUN_MAGIC_COOKIE) return;
      if (!msg.subarray(8, 20).equals(txId)) return;

      let offset = 20;
      while (offset + 4 <= msg.length) {
        const attrType = msg.readUInt16BE(offset);
        const attrLen = msg.readUInt16BE(offset + 2);
        offset += 4;
        if (offset + attrLen > msg.length) break;
        if (
          (attrType === STUN_ATTR_XOR_MAPPED_ADDRESS || attrType === STUN_ATTR_MAPPED_ADDRESS) &&
          attrLen >= 8
        ) {
          const family = msg[offset + 1];
          if (family === 0x01) {
            const rawPort = msg.readUInt16BE(offset + 2);
            const port =
              attrType === STUN_ATTR_XOR_MAPPED_ADDRESS
                ? rawPort ^ (STUN_MAGIC_COOKIE >>> 16)
                : rawPort;
            const rawIp = msg.readUInt32BE(offset + 4);
            const ipNum =
              attrType === STUN_ATTR_XOR_MAPPED_ADDRESS ? (rawIp ^ STUN_MAGIC_COOKIE) >>> 0 : rawIp;
            const ip = [
              (ipNum >>> 24) & 0xff,
              (ipNum >>> 16) & 0xff,
              (ipNum >>> 8) & 0xff,
              ipNum & 0xff,
            ].join(".");
            done({ ip, port, type: "srflx", priority: 90 });
            return;
          }
        }
        offset += attrLen + ((4 - (attrLen % 4)) % 4);
      }
    };

    const timer = setTimeout(() => done(null), timeoutMs);
    timer.unref();
    socket.on("message", onMessage);
    socket.on("error", onError);
    socket.send(req, stunPort, stunHost, (err) => {
      if (err) done(null);
    });
  });
}

function isP2pOfferSignal(raw: Record<string, unknown>): raw is Extract<P2pSignalMessage, { action: "candidate_offer" }> {
  return (
    raw.action === "candidate_offer" &&
    typeof raw.offer_id === "string" &&
    raw.offer_id.length >= 4 &&
    raw.offer_id.length <= 128 &&
    typeof raw.punch_token === "string" &&
    raw.punch_token.length >= 8 &&
    typeof raw.p2p_key === "string" &&
    Array.isArray(raw.candidates)
  );
}

interface ResponderOfferSession {
  offerId: string;
  sessionId: string;
  punchToken: string;
  c2sKey: Buffer;
  s2cKey: Buffer;
  txSeq: number;
  rxWindow: SlidingReplayWindow;
  remoteEndpoint: { ip: string; port: number } | null;
  expiresAtMs: number;
}

export interface DaemonP2pResponderOptions {
  onRpcRequest: (req: MultiplexedRpcRequest) => Promise<{ status: number; body: unknown }>;
  bindHost?: string;
  includeLoopbackCandidates?: boolean;
  /** Optional override to simulate symmetric NAT / unreachable UDP in tests. */
  candidatesOverride?: P2pIceCandidate[];
  /** Optional flag to reject/drop incoming UDP punch packets (simulates strict firewall). */
  simulateFirewallDrop?: boolean;
}

export class DaemonP2pResponder {
  private socket: Socket | null = null;
  private bindPromise: Promise<Socket> | null = null;
  private boundPort = 0;
  private readonly offers = new Map<string, ResponderOfferSession>();
  private disposed = false;

  constructor(private readonly opts: DaemonP2pResponderOptions) {}

  get port(): number {
    return this.boundPort;
  }

  private async ensureBound(): Promise<Socket> {
    if (this.socket && this.boundPort > 0) return this.socket;
    if (this.bindPromise) return this.bindPromise;

    this.bindPromise = (async () => {
      const sock = dgram.createSocket("udp4");
      sock.on("message", (msg, rinfo) => {
        void this.handlePacket(msg, rinfo).catch(() => { /* never crash daemon */ });
      });
      sock.on("error", () => { /* keep daemon resilient */ });

      await new Promise<void>((resolveBind, rejectBind) => {
        sock.once("error", rejectBind);
        sock.bind(0, this.opts.bindHost ?? "0.0.0.0", () => {
          sock.off("error", rejectBind);
          resolveBind();
        });
      });
      if (this.disposed) {
        try {
          sock.close();
        } catch { /* ignore */ }
        throw new Error("p2p responder disposed");
      }
      sock.unref();
      this.socket = sock;
      this.boundPort = sock.address().port;
      return sock;
    })().finally(() => {
      this.bindPromise = null;
    });

    return this.bindPromise;
  }

  async handleSignal(
    sessionId: string,
    rawSignal: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    if (this.disposed || !isP2pOfferSignal(rawSignal)) return null;

    const masterKey = Buffer.from(rawSignal.p2p_key, "base64url");
    if (masterKey.length !== 32) {
      return {
        action: "candidate_answer",
        offer_id: rawSignal.offer_id,
        accepted: false,
        candidates: [],
        reason: "invalid_p2p_key",
      } satisfies P2pSignalMessage;
    }

    const existingOffer = this.offers.get(rawSignal.offer_id);
    if (existingOffer && existingOffer.sessionId !== sessionId) {
      return {
        action: "candidate_answer",
        offer_id: rawSignal.offer_id,
        accepted: false,
        candidates: [],
        reason: "offer_id_conflict",
      } satisfies P2pSignalMessage;
    }

    const sock = await this.ensureBound();
    this.pruneExpiredOffers();
    this.enforceOfferLimits(sessionId);

    const { c2sKey, s2cKey } = deriveDirectionalUdpKeys(masterKey, rawSignal.offer_id);
    const session: ResponderOfferSession = {
      offerId: rawSignal.offer_id,
      sessionId,
      punchToken: rawSignal.punch_token,
      c2sKey,
      s2cKey,
      txSeq: 0,
      rxWindow: new SlidingReplayWindow(128),
      remoteEndpoint: null,
      expiresAtMs: Date.now() + 30 * 60_000,
    };
    this.offers.set(rawSignal.offer_id, session);

    // Send simultaneous outbound punch packets toward validated client candidates.
    if (!this.opts.simulateFirewallDrop) {
      const nonce = randomBytes(12).toString("base64url");
      const punch: UdpWirePacket = {
        kind: "punch",
        offer_id: rawSignal.offer_id,
        nonce,
        mac: computePunchMac(rawSignal.punch_token, "punch", rawSignal.offer_id, nonce),
        ts: Date.now(),
      };
      const raw = Buffer.from(JSON.stringify(punch), "utf8");
      const allowLoopback = this.opts.includeLoopbackCandidates ?? false;
      for (const cand of rawSignal.candidates.slice(0, 8)) {
        if (!cand || !isAllowedUdpCandidateTarget(cand.ip, cand.port, allowLoopback)) continue;
        try {
          sock.send(raw, cand.port, cand.ip, () => { /* best effort */ });
        } catch { /* ignore invalid candidate */ }
      }
    }

    const candidates =
      this.opts.candidatesOverride ??
      gatherLocalUdpCandidates(this.boundPort, this.opts.includeLoopbackCandidates ?? false);

    return {
      action: "candidate_answer",
      offer_id: rawSignal.offer_id,
      accepted: true,
      candidates,
      punch_token: rawSignal.punch_token,
    } satisfies P2pSignalMessage;
  }

  revokeSession(sessionId: string): number {
    let removed = 0;
    for (const [offerId, sess] of [...this.offers.entries()]) {
      if (sess.sessionId === sessionId) {
        this.offers.delete(offerId);
        removed += 1;
      }
    }
    return removed;
  }

  clearOffers(): void {
    this.offers.clear();
  }

  private enforceOfferLimits(sessionId: string): void {
    const owned: string[] = [];
    for (const [offerId, sess] of this.offers) {
      if (sess.sessionId === sessionId) owned.push(offerId);
    }
    while (owned.length >= MAX_OFFERS_PER_SESSION) {
      const oldest = owned.shift();
      if (oldest) this.offers.delete(oldest);
    }
    while (this.offers.size >= MAX_TOTAL_OFFERS) {
      const oldestKey = this.offers.keys().next().value;
      if (oldestKey !== undefined) this.offers.delete(oldestKey);
      else break;
    }
  }

  private pruneExpiredOffers(): void {
    const now = Date.now();
    for (const [id, sess] of this.offers) {
      if (sess.expiresAtMs < now) this.offers.delete(id);
    }
  }

  private async handlePacket(raw: Buffer, rinfo: RemoteInfo): Promise<void> {
    if (this.disposed || this.opts.simulateFirewallDrop || !this.socket) return;
    let pkt: UdpWirePacket;
    try {
      pkt = JSON.parse(raw.toString("utf8")) as UdpWirePacket;
    } catch {
      return;
    }
    if (!pkt || typeof pkt !== "object" || typeof pkt.offer_id !== "string") return;
    const sess = this.offers.get(pkt.offer_id);
    if (!sess) return;

    if (pkt.kind === "punch") {
      if (!verifyPunchMac(sess.punchToken, "punch", pkt.offer_id, pkt.nonce, pkt.mac)) return;
      sess.remoteEndpoint = { ip: rinfo.address, port: rinfo.port };
      const ack: UdpWirePacket = {
        kind: "punch_ack",
        offer_id: pkt.offer_id,
        nonce: pkt.nonce,
        mac: computePunchMac(sess.punchToken, "punch_ack", pkt.offer_id, pkt.nonce),
        ts: Date.now(),
      };
      const sock = this.socket;
      if (sock && !this.disposed) {
        try {
          sock.send(Buffer.from(JSON.stringify(ack), "utf8"), rinfo.port, rinfo.address, () => {});
        } catch { /* ignore */ }
      }
      return;
    }

    if (pkt.kind === "data") {
      if (!sess.rxWindow.canAccept(pkt.seq)) return;
      let inner: UdpInnerPayload;
      try {
        inner = decryptUdpPayload(sess.c2sKey, "c2s", pkt);
      } catch {
        return;
      }
      // Only accept client-to-server payload kinds before advancing replay window.
      if (inner.kind !== "ping" && inner.kind !== "rpc_req") return;
      if (!sess.rxWindow.commit(pkt.seq)) return;
      sess.remoteEndpoint = { ip: rinfo.address, port: rinfo.port };

      if (inner.kind === "ping") {
        sess.txSeq += 1;
        const out = encryptUdpPayload(sess.s2cKey, "s2c", sess.offerId, sess.txSeq, {
          kind: "pong",
          stream_id: inner.stream_id,
          ts: inner.ts,
        });
        const sock = this.socket;
        if (sock && !this.disposed) {
          try {
            sock.send(Buffer.from(JSON.stringify(out), "utf8"), rinfo.port, rinfo.address, () => {});
          } catch { /* ignore */ }
        }
        return;
      }

      if (inner.kind === "rpc_req") {
        try {
          const res = await this.opts.onRpcRequest({
            stream_id: inner.stream_id,
            kind: "rpc_req",
            method: inner.method,
            path: inner.path,
            body: inner.body,
            headers: inner.headers,
          });
          // Re-verify offer was not revoked and socket is still alive after async RPC.
          const sock = this.socket;
          if (this.disposed || !sock || this.offers.get(pkt.offer_id) !== sess) return;
          sess.txSeq += 1;
          const out = encryptUdpPayload(sess.s2cKey, "s2c", sess.offerId, sess.txSeq, {
            kind: "rpc_res",
            stream_id: inner.stream_id,
            status: res.status,
            body: res.body,
          });
          const outBuf = Buffer.from(JSON.stringify(out), "utf8");
          if (outBuf.length > MAX_SAFE_UDP_PACKET_BYTES) {
            sess.txSeq += 1;
            const tooLarge = encryptUdpPayload(sess.s2cKey, "s2c", sess.offerId, sess.txSeq, {
              kind: "rpc_res",
              stream_id: inner.stream_id,
              status: 413,
              body: { code: "PAYLOAD_TOO_LARGE_UDP" },
            });
            sock.send(Buffer.from(JSON.stringify(tooLarge), "utf8"), rinfo.port, rinfo.address, () => {});
          } else {
            sock.send(outBuf, rinfo.port, rinfo.address, () => {});
          }
        } catch (err) {
          const sock = this.socket;
          if (this.disposed || !sock || this.offers.get(pkt.offer_id) !== sess) return;
          try {
            sess.txSeq += 1;
            const out = encryptUdpPayload(sess.s2cKey, "s2c", sess.offerId, sess.txSeq, {
              kind: "rpc_res",
              stream_id: inner.stream_id,
              status: 500,
              body: { code: "INTERNAL_ERROR", message: err instanceof Error ? err.message : String(err) },
            });
            sock.send(Buffer.from(JSON.stringify(out), "utf8"), rinfo.port, rinfo.address, () => {});
          } catch { /* ignore */ }
        }
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.offers.clear();
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      try {
        sock.close();
      } catch { /* ignore */ }
    }
    this.boundPort = 0;
  }
}

export interface P2pNegotiateOptions {
  sendSignal: (signal: Record<string, unknown>, timeoutMs?: number) => Promise<Record<string, unknown>>;
  punchTimeoutMs?: number;
  includeLoopbackCandidates?: boolean;
  localCandidatesOverride?: P2pIceCandidate[];
  stunServers?: Array<{ host: string; port: number }>;
}

export interface P2pNegotiateResult {
  connected: boolean;
  endpoint: string | null;
  rttMs: number | null;
  candidatesTried: number;
  reason: string;
}

export class P2pUdpChannel {
  private socket: Socket | null = null;
  private offerId = "";
  private punchToken = "";
  private c2sKey: Buffer | null = null;
  private s2cKey: Buffer | null = null;
  private remote: { ip: string; port: number } | null = null;
  private txSeq = 0;
  private rxWindow = new SlidingReplayWindow(128);
  private readonly pending = new Map<
    string,
    { resolve: (payload: UdpInnerPayload) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  get isOpen(): boolean {
    return this.socket !== null && this.remote !== null && this.c2sKey !== null && this.s2cKey !== null;
  }

  get endpoint(): string | null {
    return this.remote ? `udp://${this.remote.ip}:${this.remote.port}` : null;
  }

  async negotiateAndPunch(opts: P2pNegotiateOptions): Promise<P2pNegotiateResult> {
    this.close();
    const punchTimeoutMs = Math.max(150, opts.punchTimeoutMs ?? 1500);
    const allowLoopback = opts.includeLoopbackCandidates ?? false;

    const sock = dgram.createSocket("udp4");
    await new Promise<void>((resolveBind, rejectBind) => {
      sock.once("error", rejectBind);
      sock.bind(0, "0.0.0.0", () => {
        sock.off("error", rejectBind);
        resolveBind();
      });
    });
    // Prevent Windows ICMP Port Unreachable (ECONNRESET) from throwing uncaught errors.
    sock.on("error", () => { /* resilient udp socket */ });
    sock.unref();
    this.socket = sock;

    const localPort = sock.address().port;
    const localCandidates = opts.localCandidatesOverride
      ? [...opts.localCandidatesOverride]
      : gatherLocalUdpCandidates(localPort, allowLoopback);

    if (opts.stunServers?.length) {
      for (const stun of opts.stunServers.slice(0, 2)) {
        const srflx = await probeStunReflexiveAddress(sock, stun.host, stun.port, 400);
        if (srflx) localCandidates.push(srflx);
      }
    }

    const offerId = randomUUID();
    const punchToken = randomBytes(24).toString("base64url");
    const masterKey = randomBytes(32);
    const { c2sKey, s2cKey } = deriveDirectionalUdpKeys(masterKey, offerId);
    this.offerId = offerId;
    this.punchToken = punchToken;
    this.c2sKey = c2sKey;
    this.s2cKey = s2cKey;
    this.rxWindow = new SlidingReplayWindow(128);

    let answerRaw: Record<string, unknown>;
    try {
      answerRaw = await opts.sendSignal(
        {
          action: "candidate_offer",
          offer_id: offerId,
          candidates: localCandidates,
          punch_token: punchToken,
          p2p_key: masterKey.toString("base64url"),
        } satisfies P2pSignalMessage,
        Math.min(punchTimeoutMs + 1000, 4000),
      );
    } catch {
      this.close();
      return {
        connected: false,
        endpoint: null,
        rttMs: null,
        candidatesTried: 0,
        reason: "p2p_signaling_failed",
      };
    }

    if (answerRaw.action !== "candidate_answer" || answerRaw.accepted !== true) {
      this.close();
      return {
        connected: false,
        endpoint: null,
        rttMs: null,
        candidatesTried: 0,
        reason: typeof answerRaw.reason === "string" ? answerRaw.reason : "p2p_offer_rejected",
      };
    }

    const remoteCandidates = Array.isArray(answerRaw.candidates)
      ? (answerRaw.candidates as P2pIceCandidate[]).filter(
          (c) => c && isAllowedUdpCandidateTarget(c.ip, c.port, allowLoopback),
        )
      : [];
    if (remoteCandidates.length === 0) {
      this.close();
      return {
        connected: false,
        endpoint: null,
        rttMs: null,
        candidatesTried: 0,
        reason: "p2p_no_remote_candidates",
      };
    }

    const punchNonce = randomBytes(12).toString("base64url");
    const punchPkt: UdpWirePacket = {
      kind: "punch",
      offer_id: offerId,
      nonce: punchNonce,
      mac: computePunchMac(punchToken, "punch", offerId, punchNonce),
      ts: Date.now(),
    };
    const punchBuf = Buffer.from(JSON.stringify(punchPkt), "utf8");
    const punchSentAt = performance.now();

    const punched = await new Promise<{ ip: string; port: number; rttMs: number } | null>((resolvePunch) => {
      let settled = false;
      const done = (res: { ip: string; port: number; rttMs: number } | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearInterval(retry);
        sock.off("message", onPunchMsg);
        resolvePunch(res);
      };

      const onPunchMsg = (msg: Buffer, rinfo: RemoteInfo) => {
        try {
          const pkt = JSON.parse(msg.toString("utf8")) as UdpWirePacket;
          if (!pkt || typeof pkt !== "object" || pkt.offer_id !== offerId) return;
          if (pkt.kind === "punch_ack") {
            if (pkt.nonce !== punchNonce) return;
            if (!verifyPunchMac(punchToken, "punch_ack", offerId, pkt.nonce, pkt.mac)) return;
            done({
              ip: rinfo.address,
              port: rinfo.port,
              rttMs: Math.max(1, Math.round(performance.now() - punchSentAt)),
            });
          }
        } catch {
          /* ignore malformed packet */
        }
      };

      const blast = () => {
        for (const cand of remoteCandidates.slice(0, 8)) {
          try {
            sock.send(punchBuf, cand.port, cand.ip, () => { /* ignore send errors */ });
          } catch { /* ignore */ }
        }
      };

      sock.on("message", onPunchMsg);
      blast();
      const retry = setInterval(blast, Math.min(200, Math.max(50, Math.floor(punchTimeoutMs / 4))));
      retry.unref();
      const timeout = setTimeout(() => done(null), punchTimeoutMs);
      timeout.unref();
    });

    if (!punched) {
      this.close();
      return {
        connected: false,
        endpoint: null,
        rttMs: null,
        candidatesTried: remoteCandidates.length,
        reason: "p2p_punch_timeout",
      };
    }

    this.remote = { ip: punched.ip, port: punched.port };
    sock.on("message", (msg) => {
      try {
        this.handleDataMessage(msg);
      } catch { /* resilient */ }
    });

    return {
      connected: true,
      endpoint: this.endpoint,
      rttMs: punched.rttMs,
      candidatesTried: remoteCandidates.length,
      reason: "p2p_udp_punched",
    };
  }

  private handleDataMessage(raw: Buffer): void {
    if (!this.s2cKey) return;
    let pkt: UdpWirePacket;
    try {
      pkt = JSON.parse(raw.toString("utf8")) as UdpWirePacket;
    } catch {
      return;
    }
    if (!pkt || typeof pkt !== "object" || pkt.kind !== "data" || pkt.offer_id !== this.offerId) return;
    if (!this.rxWindow.canAccept(pkt.seq)) return;
    let inner: UdpInnerPayload;
    try {
      inner = decryptUdpPayload(this.s2cKey, "s2c", pkt);
    } catch {
      return;
    }
    // Only accept server-to-client payload kinds (blocks reflection attacks).
    if (inner.kind !== "rpc_res" && inner.kind !== "pong") return;
    if (!this.rxWindow.commit(pkt.seq)) return;
    const waiter = this.pending.get(inner.stream_id);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.pending.delete(inner.stream_id);
      waiter.resolve(inner);
    }
  }

  async request<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    timeoutMs = 2500,
  ): Promise<{ status: number; body: T; rttMs: number }> {
    const started = performance.now();
    const res = await this.sendEncrypted(
      {
        kind: "rpc_req",
        stream_id: randomUUID(),
        method,
        path,
        ...(body !== undefined ? { body } : {}),
      },
      timeoutMs,
    );
    if (res.kind !== "rpc_res") {
      throw new Error(`unexpected p2p reply kind: ${res.kind}`);
    }
    return {
      status: res.status,
      body: res.body as T,
      rttMs: Math.max(1, Math.round(performance.now() - started)),
    };
  }

  async measureRtt(timeoutMs = 1500): Promise<number> {
    const started = performance.now();
    const res = await this.sendEncrypted(
      { kind: "ping", stream_id: randomUUID(), ts: Date.now() },
      timeoutMs,
    );
    if (res.kind !== "pong") throw new Error("unexpected ping reply");
    return Math.max(1, Math.round(performance.now() - started));
  }

  private sendEncrypted(payload: UdpInnerPayload, timeoutMs: number): Promise<UdpInnerPayload> {
    if (!this.socket || !this.remote || !this.c2sKey) {
      return Promise.reject(
        new AppError(
          {
            code: "PEER_OFFLINE",
            title: "P2P 通道未建立",
            message: "当前 P2P 直连通道未处于活跃状态。",
            severity: "inline",
            retryable: true,
          },
          503,
        ),
      );
    }
    this.txSeq += 1;
    const wire = encryptUdpPayload(this.c2sKey, "c2s", this.offerId, this.txSeq, payload);
    const buf = Buffer.from(JSON.stringify(wire), "utf8");
    if (buf.length > MAX_SAFE_UDP_PACKET_BYTES) {
      return Promise.reject(new Error("PAYLOAD_TOO_LARGE_UDP"));
    }
    const { ip, port } = this.remote;

    return new Promise<UdpInnerPayload>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(payload.stream_id);
        reject(
          new AppError(
            {
              code: "REQUEST_TIMEOUT",
              title: "P2P 通道请求超时",
              message: `P2P 通道未在 ${timeoutMs}ms 内响应。`,
              severity: "inline",
              retryable: true,
            },
            504,
          ),
        );
      }, timeoutMs);
      timer.unref();
      this.pending.set(payload.stream_id, { resolve, reject, timer });
      try {
        this.socket!.send(buf, port, ip, (err) => {
          if (err) {
            clearTimeout(timer);
            this.pending.delete(payload.stream_id);
            reject(err);
          }
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(payload.stream_id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("p2p channel closed"));
    }
    this.pending.clear();
    if (this.socket) {
      const sock = this.socket;
      this.socket = null;
      try {
        sock.close();
      } catch { /* ignore */ }
    }
    this.remote = null;
    this.c2sKey = null;
    this.s2cKey = null;
    this.txSeq = 0;
    this.rxWindow = new SlidingReplayWindow(128);
  }
}
