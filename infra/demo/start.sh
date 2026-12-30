#!/usr/bin/env bash
# Starts everything the demo needs and stops the container as soon as one part ends, so that the host
# replaces it. Nothing is persisted.
set -euo pipefail
set -a; . /demo/settings.env; set +a
export WEB_ORIGINS="${RENDER_EXTERNAL_URL:-http://localhost:$PORT}" TRUST_PROXY=1

printf '{"name":"conversation-intelligence-engine","commit":"%s","startedAt":"%s","model":"mock (keyword rules)","data":"synthetic"}\n' \
  "${RENDER_GIT_COMMIT:-${COMMIT_SHA:-local}}" "$(date -u +%FT%TZ)" > /demo/run/version.json
sed "s/__PORT__/$PORT/" /demo/nginx.conf.template > /demo/run/nginx.conf

pg_ctl -w -t 120 -l /demo/run/postgres.log start || { cat /demo/run/postgres.log; exit 1; }
# Proposals expire three days after they are made. The ones in the image must still be open.
psql --host=127.0.0.1 --username=cie --dbname=cie --quiet --command="UPDATE action_proposals SET expires_at = now() + interval '30 days' WHERE status = 'pending_approval'"
redis-server --bind 127.0.0.1 --port 6379 --save '' --appendonly no --maxmemory 32mb --maxmemory-policy noeviction --dir /demo/run --loglevel warning &
(cd /app/api/apps/api && PRISMA_QUERY_ENGINE_LIBRARY=/app/api/prisma-engine.so.node exec node --max-old-space-size=96 dist/server.js) &
api=$!
(cd /app/worker/apps/worker && PRISMA_QUERY_ENGINE_LIBRARY=/app/worker/prisma-engine.so.node exec node --max-old-space-size=96 dist/main.js) &
# The port opens last, when the API can answer, so nobody sees a page that cannot load its data.
wait_for() { until (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; do kill -0 "$2" || exit 1; sleep 2; done; }
wait_for 4010 "$api"
nginx -c /demo/run/nginx.conf -g 'daemon off;' &
wait -n
