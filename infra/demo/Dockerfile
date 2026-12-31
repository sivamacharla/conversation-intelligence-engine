# syntax=docker/dockerfile:1.7
# The public demo: PostgreSQL, Redis, the API, one worker and the web app in ONE container.
# This is not the production setup (docker-compose.prod.yml is). It exists so that a small free host
# can run the whole system. The database is filled and analysed while the image is built, so every
# start begins with the same synthetic data and nothing a visitor does survives a restart.
#   docker build -f infra/demo/Dockerfile -t cie-demo .
#   docker run --rm -p 8080:8080 --memory 512m cie-demo
FROM node:24-bookworm-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1 PRISMA_HIDE_UPDATE_MESSAGE=1
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm config set store-dir /pnpm/store && pnpm fetch --frozen-lockfile
COPY . .
RUN pnpm install --frozen-lockfile --offline
RUN pnpm --filter @cie/api --filter @cie/worker --filter @cie/web build && find apps/web/dist -name '*.map' -delete
# The same production-only installs as infra/docker/Dockerfile.
RUN set -eu; for app in api worker; do \
      mkdir -p /out/$app; \
      cp --parents package.json pnpm-lock.yaml pnpm-workspace.yaml apps/*/package.json packages/*/package.json /out/$app; \
      (cd /out/$app && pnpm install --prod --frozen-lockfile --offline --ignore-scripts --filter "@cie/$app..."); \
      cp -r apps/$app/dist /out/$app/apps/$app/dist; \
      node infra/docker/prune.mjs /out/$app $app; \
    done

FROM postgres:17-bookworm AS base
RUN apt-get update && apt-get install -y --no-install-recommends nginx-light redis-server openssl ca-certificates tini && rm -rf /var/lib/apt/lists/* /etc/nginx/sites-enabled/*
COPY --from=build /usr/local/bin/node /usr/local/bin/node
# The base image declares its data folder a volume, whose contents a build would throw away.
ENV PGDATA=/demo/pgdata TZ=UTC
RUN mkdir -p /demo/run && chown -R postgres:postgres /demo
COPY --chown=postgres:postgres infra/demo/postgresql.conf infra/demo/settings.env /demo/

FROM base AS data
COPY --from=build --chown=postgres:postgres /repo /repo
USER postgres
RUN bash /repo/infra/demo/fill-database.sh

FROM base
COPY --from=build /out/api /app/api
COPY --from=build /out/worker /app/worker
COPY --from=build /repo/apps/web/dist /app/web
# PostgreSQL insists on owning its folder and on nobody else reading it.
COPY --from=data --chown=postgres:postgres --chmod=0700 /demo/pgdata /demo/pgdata
COPY infra/demo/nginx.conf.template infra/demo/start.sh /demo/
USER postgres
ENV PORT=8080
EXPOSE 8080
HEALTHCHECK --interval=60s --timeout=5s --start-period=180s --retries=4 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["tini", "-g", "--", "bash", "/demo/start.sh"]
