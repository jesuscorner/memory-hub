#!/usr/bin/env bash
# smoke-test.sh — end-to-end checks against a running stack, including real
# tenant/workspace/agent isolation.
#
#   ./scripts/smoke-test.sh                       # full run (needs the worker + an embedding backend)
#   SMOKE_SKIP_EMBED=1 ./scripts/smoke-test.sh    # CI / minimal stack without embeddings
#   SMOKE_QUALITY=1 ./scripts/smoke-test.sh       # also run search-quality checks (seed the eval corpus first)
#
# The isolation section creates a second tenant and real workspaces, agents and
# tokens (unique per run), then asserts that nothing crosses the boundaries:
# memories, private agent memories, episodes, datasets, jobs and audit entries.
# It needs psql access to the compose `postgres` service only to create the
# second tenant (there is no API for tenants) and to plant an episode and a
# failed job; every isolation assertion goes through the HTTP API.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
# shellcheck disable=SC1091
source "$ROOT/.env"
H="${SMOKE_BASE:-http://127.0.0.1:7780}"
ADMIN="$BOOTSTRAP_ADMIN_TOKEN"
SKIP_EMBED="${SMOKE_SKIP_EMBED:-0}"
[[ "$SKIP_EMBED" == "true" ]] && SKIP_EMBED=1
RUN="$(date +%s)$RANDOM"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
FAIL=0
PASS=0

pass() { echo "  [PASS] $1"; PASS=$((PASS+1)); }
fail() { echo "  [FAIL] $1"; FAIL=$((FAIL+1)); }
check() { if [[ "$2" == "$3" ]]; then pass "$1"; else fail "$1 (expected $3, got $2)"; fi; }
psql_su() { docker compose exec -T postgres psql -X -q -t -A -U memhub -d memhub -v ON_ERROR_STOP=1 "$@"; }
jget() { python3 -c "import sys,json
try: d=json.load(sys.stdin)
except Exception: d={}
v=d
for k in sys.argv[1].split('.'):
    v=v.get(k) if isinstance(v,dict) else None
print('' if v is None else v)" "$1"; }

# call TOKEN WORKSPACE AGENT METHOD PATH [JSON] -> prints "<status> <body>"
call() {
  local tok="$1" ws="$2" agent="$3" method="$4" path="$5" data="${6:-}"
  local args=(-sS -o "$TMP" -w '%{http_code}' -X "$method" "$H$path" -H "authorization: Bearer $tok")
  [[ -n "$ws" ]] && args+=(-H "x-workspace-id: $ws")
  [[ -n "$agent" ]] && args+=(-H "x-agent-id: $agent")
  [[ -n "$data" ]] && args+=(-H "content-type: application/json" -d "$data")
  local code; code="$(curl "${args[@]}")"
  echo "$code $(cat "$TMP")"
}
status() { cut -d' ' -f1 <<<"$1"; }
body() { cut -d' ' -f2- <<<"$1"; }

echo "=== 1) health ==="
HZ=$(curl -sS "$H/healthz")
echo "  $HZ"
grep -q '"db":true' <<<"$HZ" && pass "db up" || fail "db down"
if [[ "$SKIP_EMBED" == "1" ]]; then pass "embed api check skipped"; else
  grep -q '"embed_api":true' <<<"$HZ" && pass "embed api up" || fail "embed api down"; fi

echo ""
echo "=== 2) API database role ==="
ROLE=$(psql_su -c "SELECT rolsuper::text || rolbypassrls::text || rolcanlogin::text FROM pg_roles WHERE rolname='memory_hub_api'")
check "memory_hub_api is LOGIN, not SUPERUSER, not BYPASSRLS" "$ROLE" "falsefalsetrue"
API_USERS=$(psql_su -c "SELECT COALESCE(string_agg(DISTINCT usename, ','), '') FROM pg_stat_activity WHERE datname='memhub' AND usename <> 'memhub' AND backend_type='client backend'")
check "plugin-host connects as memory_hub_api" "$API_USERS" "memory_hub_api"
OWNS=$(psql_su -c "SELECT count(*) FROM pg_tables WHERE schemaname='public' AND tableowner='memory_hub_api'")
check "memory_hub_api owns no table" "$OWNS" "0"
# Every API-granted table must have RLS, except the documented identity/service
# tables (sql/029 header).
NO_RLS=$(psql_su -c "
  SELECT COALESCE(string_agg(c.relname, ',' ORDER BY c.relname), '')
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity
    AND has_table_privilege('memory_hub_api', c.oid, 'SELECT')
    AND c.relname NOT IN ('tenants','users','workspaces','workspace_members','agents','agent_grants','api_tokens')")
check "every API-reachable data table has RLS" "$NO_RLS" ""

echo ""
echo "=== 3) memories (default workspace) ==="
TAG="smoke-$RUN"
R=$(call "$ADMIN" default-ws "" POST /memories "{\"content\":\"Smoke test $RUN: qwen3 vector via plugin-host\",\"tags\":[\"$TAG\"]}")
MID1=$(body "$R" | jget id)
[[ -n "$MID1" ]] && pass "memory created" || fail "memory create failed: $R"
if [[ "$SKIP_EMBED" == "1" ]]; then pass "embedding wait skipped"; else
  DIM=""
  for _ in $(seq 1 30); do
    DIM=$(psql_su -c "SELECT vector_dims(embedding) FROM memory_embeddings WHERE memory_id='$MID1'")
    [[ "$DIM" =~ ^[0-9]+$ ]] && break; sleep 1
  done
  check "embedding stored with EMBED_DIM" "$DIM" "$EMBED_DIM"
  R=$(call "$ADMIN" default-ws "" POST /memories/search '{"query":"qwen3 plugin-host vector","limit":5}')
  grep -q "$MID1" <<<"$R" && pass "search recovers the memory" || fail "search miss: $R"
fi
R=$(call "$ADMIN" default-ws "" GET "/memories?limit=5&status=active")
[[ "$(body "$R" | jget total)" =~ ^[0-9]+$ ]] && pass "GET /memories lists" || fail "GET /memories: $R"
R=$(call "$ADMIN" default-ws "" GET "/memories/not-a-uuid")
check "malformed id -> 400 without internals" "$R" '400 {"error":"invalid input"}'

echo ""
echo "=== 4) metrics ==="
check "/metrics without METRICS_TOKEN -> 401" "$(curl -s -o /dev/null -w '%{http_code}' "$H/metrics")" "401"
check "/metrics with a wrong token -> 401" "$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer $ADMIN" "$H/metrics")" "401"
M=$(curl -sS -H "authorization: Bearer ${METRICS_TOKEN:-}" "$H/metrics")
N=$(grep '^memhub_memories ' <<<"$M" | awk '{print $2}')
REAL=$(psql_su -c "SELECT count(*) FROM memories WHERE status='active'")
check "memhub_memories reports the real count (not 0 under RLS)" "$N" "$REAL"
grep -q '^memhub_memories_by_workspace{workspace="default-ws"}' <<<"$M" && pass "per-workspace labels" || fail "per-workspace labels missing"

echo ""
echo "=== 5) datasets + SQL injection regression ==="
R=$(call "$ADMIN" default-ws "" POST /datasets '{"name":"smoke_ds"}')
DSID=$(body "$R" | jget id)
call "$ADMIN" default-ws "" POST "/datasets/$DSID/rows" '{"rows":[{"amount":10,"label":"a"},{"amount":20,"label":"b"}]}' >/dev/null
R=$(call "$ADMIN" default-ws "" POST "/datasets/$DSID/query" '{"filters":[{"field":"label","op":"eq","value":"a"}]}')
check "filter eq returns 1 row" "$(body "$R" | jget total)" "1"
R=$(call "$ADMIN" default-ws "" POST "/datasets/$DSID/query" '{"agg":{"op":"sum","field":"amount"}}')
grep -q '"value":30' <<<"$R" && pass "agg sum = 30" || fail "agg sum: $R"
R=$(call "$ADMIN" default-ws "" POST "/datasets/$DSID/query" '{"agg":{"op":"sum","field":"amount","group_by":["label"]}}')
grep -q '"label":"b"' <<<"$R" && pass "agg group_by works" || fail "agg group_by: $R"
R=$(call "$ADMIN" default-ws "" POST "/datasets/$DSID/query" '{"agg":{"op":"length((select string_agg(id, chr(44)) from tenants))::numeric + sum","field":"amount"}}')
check "injected agg.op rejected" "$(status "$R")" "400"
R=$(call "$ADMIN" default-ws "" POST "/datasets/$DSID/query" "{\"agg\":{\"op\":\"length(current_user || set_config('app.is_admin','true',true))::numeric + sum\",\"field\":\"amount\"}}")
check "set_config injection rejected" "$(status "$R")" "400"
R=$(call "$ADMIN" default-ws "" POST "/datasets/$DSID/query" '{"filters":[{"field":"amount}'"'"' OR 1=1 --","op":"eq","value":1}]}')
check "injected filter field rejected" "$(status "$R")" "400"

echo ""
echo "=== 6) isolation: setup (tenant A = default, tenant B created now) ==="
TB="smoke-tb-$RUN"; TB_ADMIN="mhsmoke_$(openssl rand -hex 24)"
psql_su >/dev/null <<SQL
INSERT INTO tenants (id, name) VALUES ('$TB', 'Smoke tenant B');
INSERT INTO users (id, tenant_id, display_name) VALUES ('$TB-admin', '$TB', 'B admin');
INSERT INTO api_tokens (tenant_id, user_id, name, token_hash, is_admin)
VALUES ('$TB', '$TB-admin', 'smoke-b-admin', encode(digest('$TB_ADMIN', 'sha256'), 'hex'), true);
SQL
WA="smoke-wa-$RUN"; WB="smoke-wb-$RUN"; UA="smoke-ua-$RUN"; UB="smoke-ub-$RUN"
mk() { local r; r=$(call "$1" "" "" POST "$2" "$3"); [[ "$(status "$r")" =~ ^20 ]] || fail "setup $2: $r"; }
mk "$ADMIN" /admin/users "{\"id\":\"$UA\"}"
mk "$ADMIN" /admin/workspaces "{\"id\":\"$WA\",\"name\":\"A\",\"owner_id\":\"$UA\"}"
mk "$ADMIN" /admin/agents "{\"id\":\"alice\",\"workspace_id\":\"$WA\",\"name\":\"Alice\"}"
mk "$ADMIN" /admin/agents "{\"id\":\"bob\",\"workspace_id\":\"$WA\",\"name\":\"Bob\"}"
mk "$TB_ADMIN" /admin/users "{\"id\":\"$UB\"}"
mk "$TB_ADMIN" /admin/workspaces "{\"id\":\"$WB\",\"name\":\"B\",\"owner_id\":\"$UB\"}"
tok() { call "$1" "" "" POST /admin/tokens "$2" | cut -d' ' -f2- | jget token; }
T_ALICE=$(tok "$ADMIN" "{\"name\":\"alice\",\"user_id\":\"$UA\",\"workspace_id\":\"$WA\",\"agent_id\":\"alice\"}")
T_MAIN=$(tok "$ADMIN" "{\"name\":\"main\",\"user_id\":\"$UA\",\"workspace_id\":\"$WA\",\"agent_id\":\"main\"}")
T_BOB=$(tok "$ADMIN" "{\"name\":\"bob\",\"user_id\":\"$UA\",\"workspace_id\":\"$WA\",\"agent_id\":\"bob\"}")
T_UNBOUND=$(tok "$ADMIN" "{\"name\":\"unbound\",\"user_id\":\"$UA\"}")
T_B=$(tok "$TB_ADMIN" "{\"name\":\"b\",\"user_id\":\"$UB\",\"workspace_id\":\"$WB\"}")
for t in T_ALICE T_MAIN T_BOB T_UNBOUND T_B; do [[ -n "${!t}" ]] && pass "minted $t" || fail "mint $t"; done
R=$(call "$ADMIN" "" "" POST /admin/tokens "{\"name\":\"x\",\"workspace_id\":\"$WB\"}")
check "tenant A admin cannot mint a token for tenant B's workspace" "$(status "$R")" "404"
R=$(call "$TB_ADMIN" "" "" POST /admin/tokens "{\"name\":\"x\",\"user_id\":\"$UA\"}")
check "tenant B admin cannot mint a token for a tenant A user" "$(status "$R")" "404"

echo ""
echo "=== 7) isolation: workspaces and tenants ==="
R=$(call "$T_ALICE" "$WA" "" POST /memories "{\"content\":\"workspace-a shared fact $RUN\",\"scope\":\"workspace\"}")
MA=$(body "$R" | jget id); [[ -n "$MA" ]] && pass "alice wrote a workspace memory" || fail "alice write: $R"
check "tenant B token cannot select tenant A workspace" "$(status "$(call "$T_B" "$WA" "" GET /memories)")" "403"
check "tenant B admin cannot select tenant A workspace" "$(status "$(call "$TB_ADMIN" "$WA" "" GET /memories)")" "403"
check "alice's workspace-bound token cannot select another workspace" "$(status "$(call "$T_ALICE" default-ws "" GET /memories)")" "403"
check "tenant B cannot read A's memory by id" "$(status "$(call "$T_B" "$WB" "" GET "/memories/$MA")")" "404"
R=$(call "$T_B" "$WB" "" GET "/memories?limit=200")
grep -q "$MA" <<<"$R" && fail "tenant B lists A's memory" || pass "tenant B list excludes A"
R=$(call "$T_B" "$WB" "" POST /memories/search "{\"query\":\"workspace-a shared fact $RUN\"}")
grep -q "$MA" <<<"$R" && fail "tenant B search finds A's memory" || pass "tenant B search excludes A"
check "unbound member token can read the workspace memory" "$(status "$(call "$T_UNBOUND" "$WA" "" GET "/memories/$MA")")" "200"

echo ""
echo "=== 8) isolation: agent identity ==="
R=$(call "$T_ALICE" "$WA" "" POST /memories "{\"content\":\"alice private note $RUN\",\"scope\":\"private\"}")
MP=$(body "$R" | jget id); [[ -n "$MP" ]] && pass "alice wrote a private memory" || fail "alice private write: $R"
check "alice reads her private memory" "$(status "$(call "$T_ALICE" "$WA" "" GET "/memories/$MP")")" "200"
check "alice's bound token cannot claim X-Agent-Id: bob" "$(status "$(call "$T_ALICE" "$WA" bob GET "/memories/$MP")")" "403"
check "unbound token without X-Agent-Id does not read alice's private memory" "$(status "$(call "$T_UNBOUND" "$WA" "" GET "/memories/$MP")")" "404"
check "unbound token cannot act as main" "$(status "$(call "$T_UNBOUND" "$WA" main GET "/memories/$MP")")" "403"
check "unbound token as bob does not read alice's private memory" "$(status "$(call "$T_UNBOUND" "$WA" bob GET "/memories/$MP")")" "404"
check "unbound token cannot list what alice can see" "$(status "$(call "$T_UNBOUND" "$WA" bob GET "/agents/alice/memories")")" "403"
check "main-bound token reads alice's private memory (by design)" "$(status "$(call "$T_MAIN" "$WA" "" GET "/memories/$MP")")" "200"

echo ""
echo "=== 9) isolation: episodes ==="
EA=$(psql_su -c "INSERT INTO episodes (tenant_id, workspace_id, agent_id, summary) VALUES ('default', '$WA', 'alice', 'confidential episode $RUN') RETURNING id" | head -n1)
R=$(call "$T_ALICE" "$WA" "" GET /episodes)
grep -q "$EA" <<<"$R" && pass "workspace A lists its episode" || fail "workspace A episode list: $R"
R=$(call "$T_B" "$WB" "" GET /episodes)
grep -q "$EA" <<<"$R" && fail "tenant B lists A's episode" || pass "tenant B episode list excludes A"
R=$(call "$T_B" "$WB" "" POST /episodes/search "{\"query\":\"confidential $RUN\"}")
grep -q "$EA" <<<"$R" && fail "tenant B episode search finds A" || pass "tenant B episode search excludes A"
check "tenant B cannot get A's episode by id" "$(status "$(call "$T_B" "$WB" "" GET "/episodes/$EA")")" "404"
R=$(call "$ADMIN" default-ws "" GET /episodes)
grep -q "$EA" <<<"$R" && fail "default workspace lists WA's episode" || pass "same-tenant other workspace excludes it too"

echo ""
echo "=== 10) isolation: datasets ==="
R=$(call "$T_ALICE" "$WA" "" POST /datasets '{"name":"isolated"}')
DA=$(body "$R" | jget id)
call "$T_ALICE" "$WA" "" POST "/datasets/$DA/rows" '{"rows":[{"amount":5}]}' >/dev/null
check "workspace A queries its dataset" "$(status "$(call "$T_ALICE" "$WA" "" POST "/datasets/$DA/query" '{}')")" "200"
check "tenant B cannot get A's dataset" "$(status "$(call "$T_B" "$WB" "" GET "/datasets/$DA")")" "404"
check "tenant B cannot query A's dataset" "$(status "$(call "$T_B" "$WB" "" POST "/datasets/$DA/query" '{"agg":{"op":"sum","field":"amount"}}')")" "404"
check "tenant B cannot append to A's dataset" "$(status "$(call "$T_B" "$WB" "" POST "/datasets/$DA/rows" '{"rows":[{"x":1}]}')")" "404"
check "tenant B cannot delete A's dataset" "$(status "$(call "$T_B" "$WB" "" DELETE "/datasets/$DA")")" "404"
R=$(call "$T_B" "$WB" "" GET /datasets)
grep -q "$DA" <<<"$R" && fail "tenant B lists A's dataset" || pass "tenant B dataset list excludes A"

echo ""
echo "=== 11) isolation: admin jobs and audit ==="
JA=$(psql_su -c "INSERT INTO ingestion_jobs (kind, payload, status) VALUES ('classify', '{\"workspace_id\":\"$WA\",\"secret\":\"tenant-a-payload-$RUN\"}', 'failed') RETURNING id" | head -n1)
check "job tenant derived from payload" "$(psql_su -c "SELECT tenant_id || '/' || workspace_id FROM ingestion_jobs WHERE id=$JA")" "default/$WA"
R=$(call "$TB_ADMIN" "" "" GET /admin/jobs/failed)
grep -q "tenant-a-payload-$RUN" <<<"$R" && fail "tenant B admin sees A's job payload" || pass "tenant B failed jobs exclude A"
R=$(call "$TB_ADMIN" "" "" GET "/admin/jobs?limit=1000")
grep -q "\"id\":\"$JA\"" <<<"$R" && fail "tenant B admin lists A's job" || pass "tenant B job list excludes A"
call "$TB_ADMIN" "" "" POST /admin/jobs/requeue '{}' >/dev/null
check "tenant B requeue-all leaves A's job alone" "$(psql_su -c "SELECT status FROM ingestion_jobs WHERE id=$JA")" "failed"
R=$(call "$ADMIN" "" "" GET /admin/jobs/failed)
grep -q "tenant-a-payload-$RUN" <<<"$R" && pass "tenant A admin sees its own failed job" || fail "tenant A failed jobs: $R"
check "non-admin token cannot list jobs" "$(status "$(call "$T_ALICE" "$WA" "" GET /admin/jobs)")" "403"
R=$(call "$ADMIN" "" "" GET "/audit?limit=1000")
check "audit endpoint works" "$(status "$R")" "200"
R=$(call "$TB_ADMIN" "" "" GET "/audit?limit=1000")
grep -q '"tenant_id":"default"' <<<"$R" && fail "tenant B sees tenant A audit entries" || pass "tenant B audit excludes A"

echo ""
echo "=== 12) round-2 regressions: review, delete, override, upsert, blobs, roles, bound admin, SQL ==="
# Review is admin-only (the governance route used to shadow it and accept any member).
check "member cannot review with verdict" "$(status "$(call "$T_UNBOUND" "$WA" "" POST "/memories/$MA/review" '{"verdict":"verified"}')")" "403"
check "member cannot review with truth_status" "$(status "$(call "$T_UNBOUND" "$WA" "" POST "/memories/$MA/review" '{"truth_status":"verified"}')")" "403"
check "member cannot set truth_status through PATCH" "$(status "$(call "$T_UNBOUND" "$WA" "" PATCH "/memories/$MA" '{"truth_status":"verified"}')")" "403"
check "member cannot override" "$(status "$(call "$T_UNBOUND" "$WA" "" POST "/memories/$MA/override" '{"content":"x","reason":"y"}')")" "403"
check "admin reviews with truth_status (no 500)" "$(status "$(call "$ADMIN" "$WA" "" POST "/memories/$MA/review" '{"truth_status":"verified","review_note":"smoke"}')")" "200"
check "review stored" "$(psql_su -c "SELECT truth_status FROM memories WHERE id='$MA'")" "verified"
# DELETE ?hard=true removes the row and answers 204 (it used to soft-delete and answer 200).
R=$(call "$T_ALICE" "$WA" "" POST /memories "{\"content\":\"hard delete probe $RUN\",\"scope\":\"workspace\"}"); MH=$(body "$R" | jget id)
check "hard delete -> 204" "$(status "$(call "$T_ALICE" "$WA" "" DELETE "/memories/$MH?hard=true")")" "204"
check "hard delete removed the row" "$(psql_su -c "SELECT count(*) FROM memories WHERE id='$MH'")" "0"
R=$(call "$T_ALICE" "$WA" "" POST /memories "{\"content\":\"soft delete probe $RUN\",\"scope\":\"workspace\"}"); MS=$(body "$R" | jget id)
check "soft delete -> 204" "$(status "$(call "$T_ALICE" "$WA" "" DELETE "/memories/$MS")")" "204"
check "soft delete keeps the row as deleted" "$(psql_su -c "SELECT status FROM memories WHERE id='$MS'")" "deleted"
# Writing content equal to another agent's private memory must not reveal it (no 409 oracle).
R=$(call "$T_BOB" "$WA" "" POST /memories "{\"content\":\"alice private note $RUN\",\"scope\":\"private\"}")
check "bob writes the same text as alice's private memory -> 201" "$(status "$R")" "201"
[[ "$(body "$R" | jget id)" != "$MP" ]] && pass "bob got his own row" || fail "bob's write merged into alice's private memory"
check "workspace write of the same text -> 201" "$(status "$(call "$T_UNBOUND" "$WA" "" POST /memories "{\"content\":\"alice private note $RUN\",\"scope\":\"workspace\"}")")" "201"
# Document blobs are stored per tenant/workspace; a hard delete in B keeps A's file.
B64=$(printf 'blob isolation %s' "$RUN" | base64 | tr -d '\n')
DOC_A=$(call "$T_ALICE" "$WA" "" POST /documents "{\"filename\":\"a.txt\",\"mime_type\":\"text/plain\",\"content_b64\":\"$B64\"}" | cut -d' ' -f2- | jget id)
DOC_B=$(call "$T_B" "$WB" "" POST /documents "{\"filename\":\"b.txt\",\"mime_type\":\"text/plain\",\"content_b64\":\"$B64\"}" | cut -d' ' -f2- | jget id)
[[ -n "$DOC_A" && -n "$DOC_B" ]] && pass "same bytes uploaded in two tenants" || fail "document uploads: A=$DOC_A B=$DOC_B"
check "tenant A blob path is under default/$WA" "$(psql_su -c "SELECT blob_path LIKE '/data/blobs/default/$WA/%' FROM documents WHERE id='$DOC_A'")" "t"
check "tenant B blob path is under $TB/$WB" "$(psql_su -c "SELECT blob_path LIKE '/data/blobs/$TB/$WB/%' FROM documents WHERE id='$DOC_B'")" "t"
check "tenant B hard-deletes its document" "$(status "$(call "$T_B" "$WB" "" DELETE "/documents/$DOC_B?hard=true")")" "204"
R=$(call "$T_ALICE" "$WA" "" GET "/documents/$DOC_A/blob")
check "tenant A's blob is still served" "$R" "200 blob isolation $RUN"
check "tenant B cannot read A's document" "$(status "$(call "$T_B" "$WB" "" GET "/documents/$DOC_A")")" "404"
# Role "reader" is read-only.
UR="smoke-ur-$RUN"
mk "$ADMIN" /admin/users "{\"id\":\"$UR\"}"
mk "$ADMIN" "/admin/workspaces/$WA/members" "{\"user_id\":\"$UR\",\"role\":\"reader\"}"
T_READER=$(tok "$ADMIN" "{\"name\":\"reader\",\"user_id\":\"$UR\",\"workspace_id\":\"$WA\"}")
check "reader can list" "$(status "$(call "$T_READER" "$WA" "" GET "/memories?limit=1")")" "200"
check "reader can search" "$(status "$(call "$T_READER" "$WA" "" POST /memories/search '{"query":"workspace-a"}')")" "200"
check "reader cannot write" "$(status "$(call "$T_READER" "$WA" "" POST /memories '{"content":"reader write attempt"}')")" "403"
# A workspace-bound admin token is confined to its workspace and cannot mint broader tokens.
T_WADMIN=$(tok "$ADMIN" "{\"name\":\"wa-admin\",\"user_id\":\"$UA\",\"workspace_id\":\"$WA\",\"is_admin\":true}")
check "bound admin cannot mint an unbound admin" "$(status "$(call "$T_WADMIN" "" "" POST /admin/tokens "{\"name\":\"x\",\"user_id\":\"$UA\",\"is_admin\":true}")")" "403"
check "bound admin can mint a token bound to its workspace" "$(status "$(call "$T_WADMIN" "" "" POST /admin/tokens "{\"name\":\"x\",\"user_id\":\"$UA\",\"workspace_id\":\"$WA\"}")")" "201"
check "bound admin cannot create users" "$(status "$(call "$T_WADMIN" "" "" POST /admin/users "{\"id\":\"x-$RUN\"}")")" "403"
check "bound admin cannot act on another workspace" "$(status "$(call "$T_WADMIN" default-ws "" GET /admin/jobs)")" "403"
# SQL hardening (operator checks through psql).
check "API role cannot call the cross-tenant job scope lookup" "$(psql_su -c "SELECT has_function_privilege('memory_hub_api', 'ingestion_job_scope(jsonb)', 'EXECUTE')")" "f"
if psql_su -c "SELECT count(*) FROM retention_purge('$WA', -1)" >/dev/null 2>&1; then fail "retention_purge accepted a negative retention"; else pass "retention_purge rejects a negative retention"; fi
psql_su >/dev/null <<SQL
INSERT INTO audit_log (ts, tenant_id, workspace_id, action, target_type, target_id) VALUES
  (now() - interval '400 days', 'default', '$WA', 'smoke.old', 'smoke', 'a'),
  (now() - interval '400 days', '$TB', '$WB', 'smoke.old', 'smoke', 'b');
SELECT count(*) FROM retention_purge('$WA', 30);
SQL
check "workspace retention purges its own old audit rows" "$(psql_su -c "SELECT count(*) FROM audit_log WHERE action='smoke.old' AND workspace_id='$WA'")" "0"
check "workspace retention leaves other workspaces' audit rows" "$(psql_su -c "SELECT count(*) FROM audit_log WHERE action='smoke.old' AND workspace_id='$WB'")" "1"
# Minted tokens never outlive an expiring caller; expires_at must be in the future.
IN_1H=$(python3 -c 'import datetime as d; print((d.datetime.now(d.timezone.utc)+d.timedelta(hours=1)).isoformat())')
IN_30M=$(python3 -c 'import datetime as d; print((d.datetime.now(d.timezone.utc)+d.timedelta(minutes=30)).isoformat())')
T_EXP=$(tok "$ADMIN" "{\"name\":\"expiring-admin\",\"user_id\":\"$UA\",\"is_admin\":true,\"expires_at\":\"$IN_1H\"}")
check "expiring admin cannot mint a non-expiring token" "$(status "$(call "$T_EXP" "" "" POST /admin/tokens "{\"name\":\"x\",\"user_id\":\"$UA\"}")")" "403"
check "expiring admin can mint a token that expires sooner" "$(status "$(call "$T_EXP" "" "" POST /admin/tokens "{\"name\":\"x\",\"user_id\":\"$UA\",\"expires_at\":\"$IN_30M\"}")")" "201"
check "expires_at in the past is rejected" "$(status "$(call "$ADMIN" "" "" POST /admin/tokens "{\"name\":\"x\",\"user_id\":\"$UA\",\"expires_at\":\"2000-01-01T00:00:00Z\"}")")" "400"
# Derived data built from private memories (or outliving the scope rule) is reconciled away (sql/034).
R=$(call "$T_ALICE" "$WA" "" POST /memories "{\"content\":\"reconcile probe b $RUN\",\"scope\":\"workspace\"}"); MB=$(body "$R" | jget id)
psql_su >/dev/null <<SQL
INSERT INTO topic_clusters (tenant_id, workspace_id, label) VALUES ('default', '$WA', 'smoke-priv-$RUN'), ('default', '$WA', 'smoke-ok-$RUN');
INSERT INTO topic_cluster_members (cluster_id, memory_id) SELECT id, '$MP' FROM topic_clusters WHERE label = 'smoke-priv-$RUN';
INSERT INTO topic_cluster_members (cluster_id, memory_id) SELECT id, '$MA' FROM topic_clusters WHERE label = 'smoke-ok-$RUN';
INSERT INTO memory_summaries (tenant_id, workspace_id, summary_level, topic, period_start, period_end, summary_text, source_memory_ids) VALUES
  ('default', '$WA', 'topic', 'smoke-priv-$RUN', now(), now(), 'built from a private memory', ARRAY['$MP']::uuid[]),
  ('default', '$WA', 'topic', 'smoke-ok-$RUN', now(), now(), 'built from a workspace memory', ARRAY['$MA']::uuid[]);
INSERT INTO entities (tenant_id, workspace_id, entity_type, canonical_name, normalized_name, mention_count) VALUES
  ('default', '$WA', 'concept', 'smoke-e-priv-$RUN', 'smoke-e-priv-$RUN', 5),
  ('default', '$WA', 'concept', 'smoke-e-a-$RUN', 'smoke-e-a-$RUN', 5),
  ('default', '$WA', 'concept', 'smoke-e-b-$RUN', 'smoke-e-b-$RUN', 5);
INSERT INTO entity_mentions (entity_id, source_type, source_id)
  SELECT e.id, 'memory', m.id::uuid FROM entities e, (VALUES ('smoke-e-priv-$RUN', '$MP'), ('smoke-e-a-$RUN', '$MA'), ('smoke-e-a-$RUN', '$MP'), ('smoke-e-b-$RUN', '$MB'), ('smoke-e-b-$RUN', '$MP')) AS m(name, id)
  WHERE e.canonical_name = m.name;
INSERT INTO entity_relations (src_entity, dst_entity, relation_type, detected_by)
  SELECT a.id, b.id, 'related_to', 'smoke' FROM entities a, entities b
  WHERE a.canonical_name = 'smoke-e-a-$RUN' AND b.canonical_name = 'smoke-e-b-$RUN';
UPDATE memories SET status = 'conflict_pending', conflict_with = '$MP' WHERE id = '$MB';
SELECT * FROM derived_data_reconcile('$WA');
SQL
check "cluster with a private member removed" "$(psql_su -c "SELECT count(*) FROM topic_clusters WHERE label = 'smoke-priv-$RUN'")" "0"
check "cluster of workspace memories kept" "$(psql_su -c "SELECT count(*) FROM topic_clusters WHERE label = 'smoke-ok-$RUN'")" "1"
check "topic summary built from a private memory removed" "$(psql_su -c "SELECT count(*) FROM memory_summaries WHERE topic = 'smoke-priv-$RUN'")" "0"
check "topic summary of workspace memories kept" "$(psql_su -c "SELECT count(*) FROM memory_summaries WHERE topic = 'smoke-ok-$RUN'")" "1"
check "entity seen only in a private memory removed" "$(psql_su -c "SELECT count(*) FROM entities WHERE canonical_name = 'smoke-e-priv-$RUN'")" "0"
check "entities with workspace mentions kept, counts recomputed" "$(psql_su -c "SELECT string_agg(mention_count::text, ',' ORDER BY canonical_name) FROM entities WHERE canonical_name IN ('smoke-e-a-$RUN', 'smoke-e-b-$RUN')")" "1,1"
check "relation only supported by a private memory removed" "$(psql_su -c "SELECT count(*) FROM entity_relations r JOIN entities a ON a.id = r.src_entity WHERE a.canonical_name = 'smoke-e-a-$RUN'")" "0"
check "cross-visibility conflict mark cleared" "$(psql_su -c "SELECT status || '/' || COALESCE(conflict_with::text, 'none') FROM memories WHERE id = '$MB'")" "active/none"
check "topic_clusters has workspace and tenant foreign keys (sql/035)" "$(psql_su -c "SELECT count(*) FROM pg_constraint WHERE conname IN ('topic_clusters_workspace_fk', 'topic_clusters_tenant_fk')")" "2"

echo ""
echo "=== 13) auth hardening ==="
for _ in $(seq 1 35); do curl -s -o /dev/null -H "authorization: Bearer random-$RANDOM$RANDOM" -H "x-workspace-id: default-ws" "$H/memories"; done
check "random bearer tokens are throttled per client" "$(curl -s -o /dev/null -w '%{http_code}' -H "authorization: Bearer random-final" -H "x-workspace-id: default-ws" "$H/memories")" "429"
check "a valid token from the same client is not locked out" "$(status "$(call "$ADMIN" default-ws "" GET "/memories?limit=1")")" "200"
check "rate limiting keeps no table" "$(psql_su -c "SELECT to_regclass('public.rate_limits') IS NULL")" "t"

echo ""
echo "=== 14) reaper sanity ==="
STUCK=$(psql_su -c "SELECT count(*) FROM ingestion_jobs WHERE status='running' AND COALESCE(heartbeat_at, started_at) < now() - interval '30 minutes'")
check "no stale running jobs" "$STUCK" "0"

echo ""
echo "=== 15) search quality (opt-in) ==="
if [[ "$SKIP_EMBED" == "1" || "${SMOKE_QUALITY:-0}" != "1" ]]; then
  pass "search quality skipped (set SMOKE_QUALITY=1 after seeding the eval corpus)"
else
  QUALITY=$(ADMIN="$ADMIN" SMOKE_WS="${SMOKE_WS:-default-ws}" SMOKE_BASE="$H" python3 - <<'PY'
import json, os, urllib.request
base, token, ws = os.environ["SMOKE_BASE"], os.environ["ADMIN"], os.environ["SMOKE_WS"]
checks = [
    ("What is the user's preferred coding language?", ["typescript"]),
    ("Which vector index is used for fast recall?", ["qdrant"]),
]
failed = []
for query, expected in checks:
    req = urllib.request.Request(f"{base}/search", method="POST",
        data=json.dumps({"query": query, "k": 5, "include_documents": False}).encode(),
        headers={"authorization": f"Bearer {token}", "x-workspace-id": ws, "content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=90) as res:
        data = json.loads(res.read().decode() or "{}")
    text = "\n".join(i.get("content", "") for i in data.get("memories", []) + data.get("chunks", [])).lower()
    if not all(t in text for t in expected):
        failed.append(query)
print(json.dumps({"ok": not failed, "failed": failed}))
PY
  )
  [[ "$QUALITY" == *'"ok": true'* ]] && pass "search quality checks pass" || fail "search quality: $QUALITY"
fi

echo ""
echo "=== 16) cleanup ==="
call "$ADMIN" default-ws "" DELETE "/memories/$MID1?hard=true" >/dev/null
call "$ADMIN" default-ws "" DELETE "/datasets/$DSID" >/dev/null
[[ -n "${DOC_A:-}" ]] && call "$T_ALICE" "$WA" "" DELETE "/documents/$DOC_A?hard=true" >/dev/null
CLEANUP_ERR="$(psql_su 2>&1 >/dev/null <<SQL
DELETE FROM ingestion_jobs WHERE id = ${JA:-0} OR workspace_id IN ('$WA', '$WB');
DELETE FROM audit_log WHERE workspace_id IN ('$WA', '$WB');
DELETE FROM api_tokens WHERE tenant_id = '$TB' OR user_id IN ('$UA', '${UR:-}');
DELETE FROM workspaces WHERE id IN ('$WA', '$WB');
DELETE FROM users WHERE id IN ('$UA', '$UB', '${UR:-}', '$TB-admin');
DELETE FROM tenants WHERE id = '$TB';
SQL
)"; CLEANUP_RC=$?
LEFT=$(psql_su -c "SELECT (SELECT count(*) FROM tenants WHERE id = '$TB') + (SELECT count(*) FROM workspaces WHERE id IN ('$WA', '$WB')) + (SELECT count(*) FROM api_tokens WHERE tenant_id = '$TB' OR user_id = '$UA') + (SELECT count(*) FROM topic_clusters WHERE workspace_id IN ('$WA', '$WB')) + (SELECT count(*) FROM entities WHERE workspace_id IN ('$WA', '$WB'))")
if [[ "$CLEANUP_RC" -eq 0 && "$LEFT" == "0" ]]; then
  pass "test tenant, workspaces and tokens removed"
else
  fail "cleanup incomplete (psql rc=$CLEANUP_RC, leftovers=$LEFT; tenant $TB, workspaces $WA $WB): $CLEANUP_ERR"
fi

echo ""
echo "=========================================="
echo "  PASS: $PASS   FAIL: $FAIL"
echo "=========================================="
exit $FAIL
