#!/usr/bin/env bash
# Build step: creates the database, loads the synthetic conversations and runs one full analysis on
# them with the normal migrations, ingestion path, API and worker code.
set -euo pipefail
set -a; . /demo/settings.env; set +a
export LOG_LEVEL=warn
cd /repo

initdb --username=cie --auth=trust --encoding=UTF8 --locale=C.UTF-8 >/dev/null
cp /demo/postgresql.conf "$PGDATA/postgresql.conf"
pg_ctl -w -l /demo/run/build.log start
createdb --host=127.0.0.1 --username=cie cie
(cd packages/db && node node_modules/prisma/build/index.js migrate deploy)
(cd packages/db && node --import tsx src/seed-cli.ts)
# The committed 100-row file is too small for a significant trend. This is the same generator with more
# rows; it plants a trend and some bad rows on purpose (fixtures/README.md).
node --import tsx scripts/generate-fixtures.ts --size 600 --seed 7 --name support-calls --out fixtures/generated

(cd apps/api && node dist/server.js) &
api=$!
node infra/demo/prepare.mjs
(cd apps/worker && node --import tsx src/drain-cli.ts)
node infra/demo/prepare.mjs --after-analysis
kill "$api"; wait "$api" || true

# Visitors sign in as an analyst, an approver or a viewer. The administrator and the second, empty
# organization stay in the data but are not offered.
psql --host=127.0.0.1 --username=cie --dbname=cie --set=ON_ERROR_STOP=1 --quiet <<'SQL'
UPDATE users SET is_demo = false WHERE email IN ('admin@harborview.example', 'analyst@cedarridge.example');
DELETE FROM sessions;
VACUUM ANALYZE;
SQL
pg_ctl -w -m fast stop
