# A firm's own data service (docs/data-service.md). Build from data-service/:
#   docker build -f self-hosted/Dockerfile --build-arg VERSION=<version> -t <registry>/legalwork-data:<version> .
# Runs as a non-root user; migrations apply on start, after a backup (DATA_SERVICE_MIGRATE_ON_START=0 to run them separately with `migrate`).

FROM node:24.22.1-alpine AS builder
RUN corepack enable pnpm
WORKDIR /workspace
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY core/package.json ./core/package.json
COPY self-hosted/package.json ./self-hosted/package.json
RUN pnpm install --frozen-lockfile --filter @legalwork/data-service...
COPY core ./core
COPY self-hosted ./self-hosted
RUN pnpm --filter @legalwork/data-service build

FROM node:24.22.1-alpine AS runner
# pg_dump for the backup before migrating, pg_restore for going back (docs/data-service.md); its major version is the server's.
RUN apk add --no-cache postgresql16-client
ARG VERSION=development
ENV NODE_ENV=production DATA_SERVICE_VERSION=$VERSION PORT=8080 PATH=/usr/libexec/postgresql16:$PATH
WORKDIR /app
COPY --from=builder /workspace/self-hosted/dist/main.js /workspace/self-hosted/dist/main.js.map ./dist/
COPY --from=builder /workspace/core/migrations ./migrations
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:8080/health >/dev/null || exit 1
# `docker run <image> backup` or `migrate` runs that instead of serving.
ENTRYPOINT ["node", "--enable-source-maps", "dist/main.js"]
CMD ["serve"]
