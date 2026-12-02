#!/usr/bin/env bash
# onboard-workspace.sh — create a workspace in the admin token's tenant, with an
# owner user, its main agent and one worker agent, mint a token bound to the
# worker agent, and verify that the token works.
#
#   ADMIN_TOKEN=... ./scripts/onboard-workspace.sh <workspace-id> [agent-id] [owner-user-id]
#
# This does not create a tenant: tenants are created by the operator in SQL
# (there is no API for it, see README "Admin tokens"). ADMIN_TOKEN must be an
# unbound admin token of the tenant that will own the workspace.
# The minted token is printed once on stdout; store it in a secret manager.
set -euo pipefail

WORKSPACE="${1:-}"
AGENT="${2:-assistant}"
OWNER="${3:-${WORKSPACE}-owner}"
API="${API:-http://127.0.0.1:7780}"
: "${ADMIN_TOKEN:?Set ADMIN_TOKEN (an admin token of the target tenant) in the environment}"

if [[ -z "$WORKSPACE" ]]; then
  echo "usage: $0 <workspace-id> [agent-id] [owner-user-id]" >&2
  echo "example: $0 acme-support triage" >&2
  exit 1
fi

BODY="$(mktemp)"
trap 'rm -f "$BODY"' EXIT

# api TOKEN METHOD PATH [JSON] [WORKSPACE] — prints the body; fails on non-2xx.
# Tenant-level admin endpoints need no X-Workspace-Id; it is sent only when given.
api() {
  local args=(-sS -o "$BODY" -w '%{http_code}' -X "$2" "${API}$3" -H "authorization: Bearer $1")
  [[ -n "${4:-}" ]] && args+=(-H "content-type: application/json" -d "$4")
  [[ -n "${5:-}" ]] && args+=(-H "x-workspace-id: $5")
  local code; code="$(curl "${args[@]}")"
  if [[ "$code" != 2* ]]; then
    echo "ERROR: $2 $3 -> HTTP $code: $(cat "$BODY")" >&2
    exit 1
  fi
  cat "$BODY"
}
field() { python3 -c "import json,sys; print(json.load(sys.stdin).get('$1',''))"; }

echo "=== Onboarding workspace: $WORKSPACE ===" >&2
api "$ADMIN_TOKEN" POST /admin/users "{\"id\":\"${OWNER}\",\"display_name\":\"${OWNER}\"}" >/dev/null
api "$ADMIN_TOKEN" POST /admin/workspaces "{\"id\":\"${WORKSPACE}\",\"name\":\"${WORKSPACE}\",\"owner_id\":\"${OWNER}\"}" >/dev/null
api "$ADMIN_TOKEN" POST /admin/agents "{\"id\":\"${AGENT}\",\"workspace_id\":\"${WORKSPACE}\",\"name\":\"${AGENT}\"}" "$WORKSPACE" >/dev/null
TOKEN="$(api "$ADMIN_TOKEN" POST /admin/tokens \
  "{\"name\":\"${WORKSPACE}-${AGENT}\",\"user_id\":\"${OWNER}\",\"workspace_id\":\"${WORKSPACE}\",\"agent_id\":\"${AGENT}\"}" "$WORKSPACE" | field token)"
[[ -n "$TOKEN" ]] || { echo "ERROR: could not mint the token" >&2; exit 1; }

echo "Verifying the token..." >&2
MID="$(api "$TOKEN" POST /memories "{\"content\":\"Onboarding check for ${WORKSPACE}\",\"scope\":\"private\"}" "$WORKSPACE" | field id)"
[[ -n "$MID" ]] || { echo "ERROR: the new token could not write a memory" >&2; exit 1; }
api "$TOKEN" DELETE "/memories/${MID}?hard=true" "" "$WORKSPACE" >/dev/null

echo "Workspace ${WORKSPACE} ready: owner=${OWNER}, agent=${AGENT} (token bound to it)." >&2
echo "Token (shown once):" >&2
echo "$TOKEN"
