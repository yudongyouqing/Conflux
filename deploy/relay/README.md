# Conflux Stateless E2EE Relay Self-Hosting Guide

Conflux Relay is a **stateless, zero-knowledge WebSocket relay** that routes end-to-end encrypted (`X25519` + `Ed25519` + `ChaCha20-Poly1305`) frames between a Conflux Daemon and paired remote clients.

- Zero database, zero disk persistence.
- Cannot decrypt prompts, diffs, terminal output, or pairing public keys (carried strictly in URL `#fragment`).
- Immediately signals offline status when a Daemon disconnects (no stale HTTP 502).

## Quick Start (Docker)

```bash
docker build -f deploy/relay/Dockerfile -t conflux-relay .
docker run -d --name conflux-relay \
  -p 8787:8787 \
  -e CONFLUX_RELAY_SECRET="replace-with-strong-shared-secret" \
  conflux-relay
```

Put TLS termination (reverse proxy with HTTPS/WSS) in front of port `8787`, then configure the relay URL in Conflux **设置 → 多机联邦 → 跨网 E2EE 中继与设备配对**.

## Quick Start (CLI)

```bash
conflux relay serve --host 0.0.0.0 --port 8787 --secret "replace-with-strong-shared-secret"
```

## Health Check

```bash
curl http://127.0.0.1:8787/healthz
# {"ok":true,"service":"conflux-relay","online_nodes":0,"active_sessions":0}
```
