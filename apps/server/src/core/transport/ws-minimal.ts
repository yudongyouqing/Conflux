import { createHash } from "node:crypto";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_CONTROL_PAYLOAD_BYTES = 125;
const MAX_WRITE_BUFFER_BYTES = 8 * 1024 * 1024;

export interface MinimalWsConnection {
  send(text: string): void;
  ping(payload?: Buffer): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (text: string) => void): void;
  onPong(handler: () => void): void;
  onClose(handler: () => void): void;
  readonly closed: boolean;
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function truncateUtf8(text: string, maxBytes: number): Buffer {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return buf;
  return buf.subarray(0, maxBytes);
}

// Chunk queue avoids O(N^2) Buffer.concat copying on trickled TCP segments and
// releases old backing buffers instead of pinning them via long-lived subarrays.
class ChunkBuffer {
  private chunks: Buffer[] = [];
  private offset = 0;
  private total = 0;

  get length(): number {
    return this.total;
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.total += chunk.length;
  }

  peekByte(index: number): number {
    let rem = index + this.offset;
    for (const c of this.chunks) {
      if (rem < c.length) return c[rem];
      rem -= c.length;
    }
    return 0;
  }

  peekSlice(start: number, len: number): Buffer {
    const out = Buffer.allocUnsafe(len);
    let copied = 0;
    let skip = start + this.offset;
    for (const c of this.chunks) {
      if (skip >= c.length) {
        skip -= c.length;
        continue;
      }
      const take = Math.min(len - copied, c.length - skip);
      c.copy(out, copied, skip, skip + take);
      copied += take;
      skip = 0;
      if (copied >= len) break;
    }
    return out;
  }

  consume(bytes: number): void {
    let rem = bytes;
    this.total = Math.max(0, this.total - bytes);
    while (rem > 0 && this.chunks.length > 0) {
      const head = this.chunks[0];
      const avail = head.length - this.offset;
      if (rem >= avail) {
        rem -= avail;
        this.chunks.shift();
        this.offset = 0;
      } else {
        this.offset += rem;
        rem = 0;
      }
    }
  }
}

export function attachMinimalWsServer(
  httpServer: HttpServer,
  onConnection: (conn: MinimalWsConnection, req: IncomingMessage) => void,
  opts: { maxMessageBytes?: number; maxWriteBufferBytes?: number } = {},
): () => void {
  const maxBytes = opts.maxMessageBytes ?? 4 * 1024 * 1024;
  const maxWriteBytes = opts.maxWriteBufferBytes ?? MAX_WRITE_BUFFER_BYTES;
  const openSockets = new Set<Duplex>();

  const handleUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const reqPath = (req.url ?? "/").split("?")[0];
    if (reqPath !== "/ws") {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key.trim()) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = createHash("sha1").update(key.trim() + WS_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "\r\n",
      ].join("\r\n"),
    );

    openSockets.add(socket);
    const queue = new ChunkBuffer();
    if (head.length > 0) queue.push(Buffer.from(head));
    let isClosed = false;
    let fragOpcode: number | null = null;
    let fragChunks: Buffer[] = [];
    let fragTotalBytes = 0;
    const messageHandlers = new Set<(text: string) => void>();
    const pongHandlers = new Set<() => void>();
    const closeHandlers = new Set<() => void>();

    const fireClose = () => {
      if (isClosed) return;
      isClosed = true;
      openSockets.delete(socket);
      for (const h of closeHandlers) {
        try {
          h();
        } catch { /* ignore */ }
      }
    };

    const writeFrame = (opcode: number, payload: Buffer): boolean => {
      if (isClosed) return false;
      if (socket.writableLength > maxWriteBytes) {
        conn.close(1008, "backpressure limit exceeded");
        return false;
      }
      try {
        socket.write(encodeWsFrame(opcode, payload));
        return true;
      } catch {
        fireClose();
        return false;
      }
    };

    const conn: MinimalWsConnection = {
      get closed() {
        return isClosed;
      },
      send(text: string) {
        writeFrame(0x1, Buffer.from(text, "utf8"));
      },
      ping(payload = Buffer.alloc(0)) {
        const clipped = payload.length > MAX_CONTROL_PAYLOAD_BYTES
          ? payload.subarray(0, MAX_CONTROL_PAYLOAD_BYTES)
          : payload;
        writeFrame(0x9, clipped);
      },
      close(code = 1000, reason = "") {
        if (isClosed) return;
        try {
          const reasonBuf = truncateUtf8(reason, MAX_CONTROL_PAYLOAD_BYTES - 2);
          const payload = Buffer.alloc(2 + reasonBuf.length);
          payload.writeUInt16BE(code, 0);
          reasonBuf.copy(payload, 2);
          socket.write(encodeWsFrame(0x8, payload));
        } catch { /* ignore */ }
        socket.end();
        fireClose();
      },
      onMessage(handler) {
        messageHandlers.add(handler);
      },
      onPong(handler) {
        pongHandlers.add(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
      },
    };

    const drainFrames = () => {
      while (!isClosed && queue.length >= 2) {
        const first = queue.peekByte(0);
        const second = queue.peekByte(1);
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let payloadLen = second & 0x7f;
        let headerLen = 2;

        // RFC 6455 §5.1: client-to-server frames MUST be masked.
        if (!masked) {
          conn.close(1002, "unmasked client frame");
          return;
        }

        if (payloadLen === 126) {
          if (queue.length < 4) return;
          payloadLen = queue.peekSlice(2, 2).readUInt16BE(0);
          headerLen = 4;
        } else if (payloadLen === 127) {
          if (queue.length < 10) return;
          const bigLen = queue.peekSlice(2, 8).readBigUInt64BE(0);
          if (bigLen > BigInt(maxBytes)) {
            conn.close(1009, "message too large");
            return;
          }
          payloadLen = Number(bigLen);
          headerLen = 10;
        }

        const isControl = opcode >= 0x8;
        if (isControl && (!fin || payloadLen > MAX_CONTROL_PAYLOAD_BYTES)) {
          conn.close(1002, "invalid control frame");
          return;
        }
        if (payloadLen > maxBytes) {
          conn.close(1009, "message too large");
          return;
        }

        const frameBytes = headerLen + 4 + payloadLen;
        if (queue.length < frameBytes) return;

        const mask = queue.peekSlice(headerLen, 4);
        const payload = queue.peekSlice(headerLen + 4, payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] ^= mask[i & 3];
        }
        queue.consume(frameBytes);

        if (opcode === 0x8) {
          conn.close(1000);
          return;
        }
        if (opcode === 0x9) {
          writeFrame(0xa, payload);
          continue;
        }
        if (opcode === 0xa) {
          for (const h of pongHandlers) {
            try {
              h();
            } catch { /* ignore */ }
          }
          continue;
        }

        if (opcode === 0x0) {
          if (fragOpcode === null) {
            conn.close(1002, "unexpected continuation frame");
            return;
          }
          fragTotalBytes += payload.length;
          if (fragTotalBytes > maxBytes) {
            conn.close(1009, "message too large");
            return;
          }
          fragChunks.push(payload);
        } else {
          if (fragOpcode !== null) {
            conn.close(1002, "interleaved data frame");
            return;
          }
          fragOpcode = opcode;
          fragChunks = [payload];
          fragTotalBytes = payload.length;
        }

        if (fin && fragOpcode === 0x1) {
          const text = Buffer.concat(fragChunks).toString("utf8");
          fragOpcode = null;
          fragChunks = [];
          fragTotalBytes = 0;
          for (const h of messageHandlers) {
            try {
              h(text);
            } catch { /* ignore */ }
          }
        } else if (fin) {
          fragOpcode = null;
          fragChunks = [];
          fragTotalBytes = 0;
        }
      }
    };

    socket.on("data", (chunk: Buffer) => {
      if (isClosed) return;
      queue.push(chunk);
      drainFrames();
    });
    socket.on("end", fireClose);
    socket.on("close", fireClose);
    socket.on("error", fireClose);

    onConnection(conn, req);
    if (queue.length > 0) drainFrames();
  };

  httpServer.on("upgrade", handleUpgrade);
  return () => {
    httpServer.off("upgrade", handleUpgrade);
    for (const sock of openSockets) {
      try {
        sock.destroy();
      } catch { /* ignore */ }
    }
    openSockets.clear();
  };
}
