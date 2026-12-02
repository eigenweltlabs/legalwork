# The firm's updater for its data service (docs/data-service.md, Updates). Build from data-service/:
#   docker build -f updater/Dockerfile --build-arg VERSION=<version> -t <registry>/legalwork-data-updater:<version> .
# It runs only releases Eigenwelt's release key signed. With Docker it needs the Docker
# socket, which is root on that machine: run it nowhere else than next to the data service.

FROM node:22.23.4-alpine AS builder
RUN corepack enable pnpm
WORKDIR /workspace
COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY core/package.json ./core/package.json
COPY updater/package.json ./updater/package.json
RUN pnpm install --frozen-lockfile --filter @legalwork/data-service-updater...
COPY core ./core
COPY updater ./updater
RUN pnpm --filter @legalwork/data-service-updater build

FROM node:22.23.4-alpine AS runner
ARG VERSION=development
ENV NODE_ENV=production UPDATER_VERSION=$VERSION
WORKDIR /app
COPY --from=builder /workspace/updater/dist/main.js /workspace/updater/dist/main.js.map ./dist/
CMD ["node", "--enable-source-maps", "dist/main.js"]
