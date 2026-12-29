FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/plugin-sdk/package.json packages/plugin-sdk/
COPY apps/server/package.json apps/server/
RUN npm ci --workspace=@conflux/shared --workspace=@conflux/plugin-sdk --workspace=conflux
COPY packages/shared packages/shared
COPY packages/plugin-sdk packages/plugin-sdk
COPY apps/server apps/server
RUN npm run build -w packages/shared && npm run build -w packages/plugin-sdk && npm run build -w apps/server && npm prune --omit=dev

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV CONFLUX_RELAY_HOST=0.0.0.0
ENV CONFLUX_RELAY_PORT=8787
COPY --from=builder --chown=node:node /app/package.json /app/package-lock.json ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=builder --chown=node:node /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=node:node /app/packages/plugin-sdk/package.json ./packages/plugin-sdk/package.json
COPY --from=builder --chown=node:node /app/packages/plugin-sdk/dist ./packages/plugin-sdk/dist
COPY --from=builder --chown=node:node /app/apps/server/package.json ./apps/server/package.json
COPY --from=builder --chown=node:node /app/apps/server/dist ./apps/server/dist
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=3s CMD wget -qO- http://127.0.0.1:${CONFLUX_RELAY_PORT}/healthz || exit 1
CMD ["node", "apps/server/dist/index.js", "relay", "serve"]
