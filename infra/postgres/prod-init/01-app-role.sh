#!/bin/sh
# Runs once, when the volume is first initialised. The services connect as cie_app, which can read
# and write rows but cannot create, change or drop tables; only the migration job connects as cie.
set -eu
psql -v ON_ERROR_STOP=1 -v app_password="$APP_DB_PASSWORD" --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
CREATE ROLE cie_app LOGIN PASSWORD :'app_password' NOSUPERUSER NOCREATEDB NOCREATEROLE;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO cie_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cie IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO cie_app;
ALTER DEFAULT PRIVILEGES FOR ROLE cie IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO cie_app;
SQL
