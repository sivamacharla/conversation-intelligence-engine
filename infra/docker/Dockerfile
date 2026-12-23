# syntax=docker/dockerfile:1.7
# One build, four images: api, worker, migrate, web.
#   docker build -f infra/docker/Dockerfile --target api -t cie-api .
ARG NODE_IMAGE=node:24-bookworm-slim
# Node, its libraries and nothing else: no shell, package manager or system tools to attack or to patch.
ARG RUNTIME_IMAGE=gcr.io/distroless/nodejs24-debian13:nonroot
ARG NGINX_IMAGE=nginxinc/nginx-unprivileged:1.31-alpine

FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1 PRISMA_HIDE_UPDATE_MESSAGE=1
# Prisma's engine links against OpenSSL.
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /repo

FROM base AS build
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm config set store-dir /pnpm/store && pnpm fetch --frozen-lockfile
COPY . .
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile --offline
RUN pnpm --filter @cie/api --filter @cie/worker --filter @cie/web build
# Only production dependencies of each app, exactly as locked (`pnpm deploy` would resolve them anew).
RUN --mount=type=cache,id=pnpm,target=/pnpm/store set -eu; for app in api worker; do \
      mkdir -p /out/$app; \
      cp --parents package.json pnpm-lock.yaml pnpm-workspace.yaml apps/*/package.json packages/*/package.json /out/$app; \
      (cd /out/$app && pnpm config set store-dir /pnpm/store && pnpm install --prod --frozen-lockfile --offline --ignore-scripts --filter "@cie/$app..."); \
      cp -r apps/$app/dist /out/$app/apps/$app/dist; \
      node infra/docker/prune.mjs /out/$app $app; \
    done; mkdir -p /out/uploads /out/migrate; node infra/docker/migrate.mjs /out/migrate

FROM ${RUNTIME_IMAGE} AS runtime
# Prisma finds its engine by asking a shell about the system; there is none, so the path is given.
ENV NODE_ENV=production NODE_OPTIONS=--enable-source-maps PRISMA_QUERY_ENGINE_LIBRARY=/app/prisma-engine.so.node
COPY --from=build --chown=65532:65532 --chmod=0700 /out/uploads /data/uploads
# Amazon's certificate authority for RDS, which no system trusts by itself (infra/aws/certs/README.md).
COPY --chown=root:root infra/aws/certs /app/certs
WORKDIR /app

# The only image with the Prisma CLI. It holds the database owner's password, runs once and exits.
FROM ${RUNTIME_IMAGE} AS migrate
ENV NODE_ENV=production PRISMA_HIDE_UPDATE_MESSAGE=1 CHECKPOINT_DISABLE=1 PRISMA_SCHEMA_ENGINE_BINARY=/app/schema-engine
WORKDIR /app
COPY --from=build --chown=root:root /out/migrate ./
# On a managed database, run setup-database.mjs instead: it creates the services' role first.
COPY --chown=root:root infra/docker/setup-database.mjs ./
COPY --chown=root:root infra/aws/certs /app/certs
CMD ["node_modules/prisma/build/index.js", "migrate", "deploy"]

FROM runtime AS api
COPY --from=build --chown=root:root /out/api ./
WORKDIR /app/apps/api
EXPOSE 4010
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:4010/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["dist/server.js"]

FROM runtime AS worker
COPY --from=build --chown=root:root /out/worker ./
WORKDIR /app/apps/worker
ENV WORKER_HEALTH_PORT=4011
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=3 CMD ["/nodejs/bin/node", "-e", "fetch('http://127.0.0.1:4011/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["dist/main.js"]

FROM ${NGINX_IMAGE} AS web
USER root
# Security fixes published since the base image was built; curl is not used.
RUN apk upgrade --no-cache && (apk del --no-cache curl || true)
USER 101
COPY infra/nginx/default.conf.template /etc/nginx/templates/default.conf.template
COPY infra/nginx/security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build /repo/apps/web/dist /usr/share/nginx/html
ENV API_UPSTREAM=api:4010 NGINX_ENVSUBST_FILTER=^API_
EXPOSE 8443
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 CMD ["wget", "-q", "--no-check-certificate", "-O", "/dev/null", "https://127.0.0.1:8443/"]
