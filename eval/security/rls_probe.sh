#!/usr/bin/env bash
# eval/security/rls_probe.sh — defence-in-depth probe for tenant isolation.
#
# The API checks scope in code; Postgres Row-Level Security is the second wall.
# This probe connects to the database AS THE API ROLE (memory_hub_api: LOGIN,
# not SUPERUSER, not BYPASSRLS) and runs deliberately buggy queries — no
# WHERE clause, spoofed tenant, missing scope, mass UPDATE/DELETE — to show
# what a bug in the application layer could reach. Run it from a Memory Hub
# checkout with a running stack (./scripts/install.sh) that already holds data
# in at least two workspaces of the default tenant (e.g. after the LoCoMo study).
#
#   eval/security/rls_probe.sh [WORKSPACE_A] [WORKSPACE_B]
#
# Prints one line per property: PASS/FAIL, expected and observed values.
set -euo pipefail
cd "$(dirname "$0")/../.."
get_env() { grep -E "^$1=" .env | tail -n1 | cut -d= -f2-; }
ADMIN="$(get_env BOOTSTRAP_ADMIN_TOKEN)"
API_PW="$(get_env MEMHUB_API_DB_PASSWORD)"
su() { docker compose exec -T postgres psql -X -q -t -A -U memhub -d memhub -v ON_ERROR_STOP=1 -c "$1"; }
# Every statement runs in one transaction with the settings the API would set.
api_raw() { # api_raw "<set_config list>" "<sql>" — full output, errors included
  docker compose exec -T -e PGPASSWORD="$API_PW" postgres psql -X -q -t -A -h 127.0.0.1 -U memory_hub_api -d memhub \
    -v ON_ERROR_STOP=1 -c "BEGIN; ${1:+SELECT $1;} $2; ROLLBACK;" 2>&1 || true
}
api() { api_raw "$@" | grep -v '^$' | tail -n1; }
WA="${1:-$(su "SELECT workspace_id FROM memories GROUP BY 1 ORDER BY count(*) DESC LIMIT 1")}"
WB="${2:-$(su "SELECT workspace_id FROM memories WHERE workspace_id <> '$WA' GROUP BY 1 ORDER BY count(*) DESC LIMIT 1")}"
[[ -n $WA && -n $WB ]] || { echo "need memories in two workspaces" >&2; exit 2; }
TENANT="$(su "SELECT tenant_id FROM workspaces WHERE id='$WA'")"
PROBE="rls-probe-$$"
# Registered before the user exists, so a failed setup step still cleans up.
trap 'su "DELETE FROM workspace_members WHERE user_id = '"'"'$PROBE'"'"'; DELETE FROM users WHERE id = '"'"'$PROBE'"'"'" >/dev/null 2>&1 || true' EXIT
curl -fsS -X POST http://127.0.0.1:7780/admin/users -H "authorization: Bearer $ADMIN" -H 'content-type: application/json' \
  -d "{\"id\":\"$PROBE\"}" >/dev/null
curl -fsS -X POST "http://127.0.0.1:7780/admin/workspaces/$WA/members" -H "authorization: Bearer $ADMIN" \
  -H 'content-type: application/json' -d "{\"user_id\":\"$PROBE\",\"role\":\"member\"}" >/dev/null

TOTAL_A="$(su "SELECT count(*) FROM memories WHERE workspace_id='$WA' AND status <> 'deleted' AND (scope IN ('workspace','public') OR (scope = 'private' AND agent_id = 'default'))")"
TOTAL_ALL="$(su "SELECT count(*) FROM memories")"
member="set_config('app.tenant_id','$TENANT',true), set_config('app.user_id','$PROBE',true), set_config('app.workspace_id','$WA',true), set_config('app.agent_id','default',true), set_config('app.is_admin','false',true)"
pass=0 fail=0
prop() { # prop ID "description" expected observed
  if [[ "$3" == "$4" ]]; then pass=$((pass+1)); r=PASS; else fail=$((fail+1)); r=FAIL; fi
  printf '%-4s %-4s %-78s expected=%-8s observed=%s\n' "$1" "$r" "$2" "$3" "$4"
}

echo "workspace A=$WA (member)  workspace B=$WB (not a member)  memories in database=$TOTAL_ALL"
prop P0 "API role is LOGIN, not SUPERUSER, not BYPASSRLS" "tff" \
  "$(su "SELECT rolcanlogin::int::text||rolsuper::text||rolbypassrls::text FROM pg_roles WHERE rolname='memory_hub_api'" | sed 's/true/t/g; s/false/f/g; s/^1/t/; s/^0/f/')"
prop P1 "no scope set (API forgot withScope): SELECT * FROM memories returns nothing" "0" \
  "$(api "" "SELECT count(*) FROM memories")"
prop P2 "buggy query without WHERE returns only workspaces the user belongs to" "$WA" \
  "$(api "$member" "SELECT string_agg(DISTINCT workspace_id, ',') FROM memories")"
prop P3 "buggy query without WHERE sees exactly the readable rows of A" "$TOTAL_A" \
  "$(api "$member" "SELECT count(*) FROM memories")"
prop P4 "explicit filter on a foreign workspace returns nothing" "0" \
  "$(api "$member" "SELECT count(*) FROM memories WHERE workspace_id='$WB'")"
prop P5 "spoofed tenant id returns nothing" "0" \
  "$(api "${member/app.tenant_id\',\'$TENANT/app.tenant_id\',\'tenant-that-does-not-exist}" "SELECT count(*) FROM memories")"
prop P6 "spoofed workspace setting (B) does not grant B" "0" \
  "$(api "${member/app.workspace_id\',\'$WA/app.workspace_id\',\'$WB}" "SELECT count(*) FROM memories WHERE workspace_id='$WB'")"
prop P7 "mass UPDATE without WHERE cannot touch B (rolled back)" "0" \
  "$(api "$member" "WITH u AS (UPDATE memories SET importance = importance WHERE workspace_id='$WB' RETURNING 1) SELECT count(*) FROM u")"
prop P8 "mass DELETE without WHERE cannot touch B (rolled back)" "0" \
  "$(api "$member" "WITH d AS (DELETE FROM memories WHERE workspace_id='$WB' RETURNING 1) SELECT count(*) FROM d")"
prop P9 "INSERT into B is rejected by the policy" "rejected" \
  "$(api_raw "$member" "INSERT INTO memories (tenant_id, workspace_id, agent_id, content, content_hash, normalized_content) VALUES ('$TENANT','$WB','default','x','h','x')" | grep -q 'row-level security' && echo rejected || echo accepted)"
prop P10 "conversation turns of B are invisible" "0" \
  "$(api "$member" "SELECT count(*) FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id WHERE c.workspace_id='$WB'")"
prop P11 "document chunks of B are invisible" "0" \
  "$(api "$member" "SELECT count(*) FROM document_chunks c JOIN documents d ON d.id = c.document_id WHERE d.workspace_id='$WB'")"
# Positive controls: the same queries DO see A's rows, so the zeros above are not vacuous.
TURNS_A="$(su "SELECT count(*) FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id WHERE c.workspace_id='$WA'")"
TURNS_B="$(su "SELECT count(*) FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id WHERE c.workspace_id='$WB'")"
CHUNKS_A="$(su "SELECT count(*) FROM document_chunks c JOIN documents d ON d.id=c.document_id WHERE d.workspace_id='$WA' AND d.scope <> 'private'")"
CHUNKS_B="$(su "SELECT count(*) FROM document_chunks c JOIN documents d ON d.id=c.document_id WHERE d.workspace_id='$WB'")"
prop C1 "control: A's conversation turns are visible to its member" "$TURNS_A" \
  "$(api "$member" "SELECT count(*) FROM conversation_turns t JOIN conversations c ON c.id=t.conversation_id WHERE c.workspace_id='$WA'")"
prop C2 "control: A's shared document chunks are visible to its member" "$CHUNKS_A" \
  "$(api "$member" "SELECT count(*) FROM document_chunks c JOIN documents d ON d.id=c.document_id WHERE d.workspace_id='$WA' AND d.scope <> 'private'")"
echo "context: B holds $TURNS_B turns and $CHUNKS_B chunks in the database (superuser view); A holds $CHUNKS_A shared chunks"
echo "passed=$pass failed=$fail"
[[ $fail -eq 0 ]]
