#!/usr/bin/env bash
# bootstrap-admin-token.sh — mint a long-lived admin token for tenant "default"
# so day-to-day administration does not need BOOTSTRAP_ADMIN_TOKEN itself.
set -euo pipefail
: "${BOOTSTRAP_ADMIN_TOKEN:?Export BOOTSTRAP_ADMIN_TOKEN first (read it from your .env)}"
HOST="${HOST:-http://127.0.0.1:7780}"
EXPIRES="$(date -u -d '+365 days' +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -v+365d +%Y-%m-%dT%H:%M:%SZ)"

curl -fsS -X POST "${HOST}/admin/tokens" \
  -H "authorization: Bearer ${BOOTSTRAP_ADMIN_TOKEN}" \
  -H "x-workspace-id: default-ws" \
  -H "content-type: application/json" \
  -d "{\"name\":\"admin\",\"is_admin\":true,\"expires_at\":\"${EXPIRES}\"}"
echo
echo "Save the 'token' field — it will not be shown again."
