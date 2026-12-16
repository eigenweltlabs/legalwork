#!/bin/sh
# Prints the data service's own keys as .env lines (docs/data-service.md).
# Run once: ./generate-keys.sh >> .env. They cannot be replaced later.
set -eu
command -v openssl >/dev/null || { echo "openssl is required" >&2; exit 1; }
echo "HUB_SECRET_ENC_KEY=$(openssl rand -base64 32)"
echo "BACK_OFFICE_AUDIT_PRIVATE_KEY=$(openssl genpkey -algorithm ed25519 -outform DER | openssl base64 -A)"
echo "BACK_OFFICE_AUDIT_ENCRYPTION_KEY=$(openssl rand -hex 32)"
echo "DATA_SERVICE_UPDATER_TOKEN=$(openssl rand -hex 32)"
