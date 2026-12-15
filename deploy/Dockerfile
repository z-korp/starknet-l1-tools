# The five application images of the public devnet, built from the repository root:
#   docker build -f deploy/Dockerfile --target <gateway|indexer|watchtower|explorer|wallet> .
# Base images are pinned by digest. Runtime images run as a non-root user and hold no build tools.

FROM node:24.22.2-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9 AS node

FROM node AS src
WORKDIR /app
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/client/package.json packages/client/
COPY packages/wallet-core/package.json packages/wallet-core/
COPY apps/gateway/package.json apps/gateway/
COPY apps/indexer/package.json apps/indexer/
COPY apps/explorer/package.json apps/explorer/
COPY apps/wallet/package.json apps/wallet/
COPY apps/watchtower/package.json apps/watchtower/

# Everything, for the two Next.js builds.
FROM src AS build
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY packages packages
COPY apps apps
COPY deploy/wallet deploy/wallet

# Production dependencies of the three plain Node services only (no Next.js).
FROM src AS services
RUN npm ci --ignore-scripts --omit=dev --no-audit --no-fund -w apps/gateway -w apps/indexer -w apps/watchtower
COPY packages packages
COPY apps/gateway apps/gateway
COPY apps/indexer apps/indexer
COPY apps/watchtower apps/watchtower

FROM node AS gateway
WORKDIR /app
COPY --from=services /app /app
USER node
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["node", "apps/gateway/src/main.ts"]

FROM node AS indexer
WORKDIR /app
COPY --from=services /app /app
# A named volume mounted here takes this directory's owner: the database stays writable as non-root.
RUN mkdir /data && chown node:node /data
USER node
ENV NODE_ENV=production INDEXER_HOST=0.0.0.0 INDEXER_PORT=8787 INDEXER_DB=/data/indexer.db
EXPOSE 8787
CMD ["node", "apps/indexer/src/main.ts"]

FROM node AS watchtower
WORKDIR /app
COPY --from=services /app /app
USER node
ENV NODE_ENV=production HEALTH_FILE=/tmp/healthy
CMD ["node", "apps/watchtower/src/main.ts", "--dry-run"]

FROM build AS explorer-build
RUN npm run build -w apps/explorer

FROM node AS explorer
WORKDIR /app
COPY --from=explorer-build /app/apps/explorer/.next/standalone ./
COPY --from=explorer-build /app/apps/explorer/.next/static ./apps/explorer/.next/static
USER node
ENV NODE_ENV=production HOSTNAME=0.0.0.0 PORT=3000 NEXT_TELEMETRY_DISABLED=1
EXPOSE 3000
CMD ["node", "apps/explorer/server.js"]

# The wallet is a static site: its public URLs are baked in at build time.
FROM build AS wallet-build
ARG RPC_URL
ARG EXPLORER_URL
ENV NEXT_PUBLIC_SPQ_RPC_URL=${RPC_URL}/v0 NEXT_PUBLIC_INDEXER_URL=${RPC_URL} NEXT_PUBLIC_EXPLORER_URL=${EXPLORER_URL} NEXT_TELEMETRY_DISABLED=1
RUN test -n "$RPC_URL" && test -n "$EXPLORER_URL" \
 && npm run build -w apps/wallet \
 && node deploy/wallet/caddyfile.mjs apps/wallet/out "$RPC_URL" > /Caddyfile

FROM caddy:2.11.8-alpine@sha256:f6228111e5fafa1a5238258d0858e103f10599b8d1659a146e7726681a002bb9 AS wallet
ARG RPC_URL
ARG EXPLORER_URL
# What the static site was built for: deploy/preflight.sh compares it with the deployment's hostnames.
LABEL org.zkorp.spq.rpc-url=${RPC_URL} org.zkorp.spq.explorer-url=${EXPLORER_URL}
COPY --from=wallet-build /app/apps/wallet/out /srv
COPY --from=wallet-build /Caddyfile /etc/caddy/Caddyfile
USER 65534:65534
EXPOSE 8080
