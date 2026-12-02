#!/bin/sh
# Runs once, when Postgres starts on an empty volume (docker-compose.yml): the data
# service's own login. It owns the database legalwork and may create the data
# service's roles, but it is no superuser, so a query that goes wrong reaches no
# further than this database.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres --set password="$DATA_SERVICE_DB_PASSWORD" <<'SQL'
CREATE ROLE legalwork LOGIN NOSUPERUSER NOCREATEDB CREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'password';
CREATE DATABASE legalwork OWNER legalwork;
SQL
