#!/usr/bin/env bash
# scripts/install.sh — one-shot bootstrap for a fresh Memory Hub install.
#
# Idempotent. Safe to re-run.
#
#   ./scripts/install.sh                 # full install
#   ./scripts/install.sh --no-pull       # skip image pulls (offline)
#   ./scripts/install.sh --fake-embed    # dev only: deterministic fake embeddings, no model needed
#   ./scripts/install.sh --observability # also start Prometheus + Grafana
#   ./scripts/install.sh --qdrant        # also start Qdrant (set VECTOR_BACKEND=qdrant in .env)
#   ./scripts/install.sh --no-mcp        # do not mint the MCP token / start the MCP server
#
# Steps: generate .env secrets -> start Postgres -> scripts/migrate.sh (waits on
# TCP, applies sql/ once) -> start the API and worker -> mint a token for the
# MCP server bound to agent "mcp" -> start the MCP server.
#
# Requirements: docker (with compose plugin), bash 3.2+, openssl, curl, python3.
# Works on Linux and macOS (no GNU-only tools).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PULL=true OBS=false QDRANT=false FAKE=false MCP=true
for arg in "$@"; do
  case "$arg" in
    --no-pull) PULL=false ;;
    --observability) OBS=true ;;
    --qdrant) QDRANT=true ;;
    --fake-embed) FAKE=true ;;
    --no-mcp) MCP=false ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

need() { command -v "$1" >/dev/null 2>&1 || { echo "missing: $1" >&2; exit 1; }; }
need docker; need openssl; need curl; need python3
docker compose version >/dev/null 2>&1 || { echo "missing: docker compose plugin" >&2; exit 1; }

set_env() { # set_env KEY VALUE — replace or append in .env (portable: no sed -i)
  local key="$1" val="$2" tmp
  if grep -qE "^${key}=" .env; then
    tmp="$(mktemp)"
    K="$key" V="$val" awk 'index($0, ENVIRON["K"] "=") == 1 { print ENVIRON["K"] "=" ENVIRON["V"]; next } { print }' .env > "$tmp"
    cat "$tmp" > .env   # keeps the file's mode (600)
    rm -f "$tmp"
  else
    printf '%s=%s\n' "$key" "$val" >> .env
  fi
}
get_env() { grep -E "^$1=" .env | tail -n1 | cut -d= -f2- || true; }

# ----- .env bootstrap -------------------------------------------------------
NEW_ENV=false
if [[ ! -f .env ]]; then
  echo "[install] generating .env with random secrets"
  cp .env.example .env
  chmod 600 .env
  NEW_ENV=true
fi
# Secrets that are re-applied on every start (API role password by migrate.sh,
# tokens read by the services) are generated whenever they are missing or
# still a change-me placeholder. Existing values are never rotated.
for key in MEMHUB_API_DB_PASSWORD BOOTSTRAP_ADMIN_TOKEN MCP_HTTP_TOKEN METRICS_TOKEN; do
  cur="$(get_env "$key")"
  if [[ -z "$cur" || "$cur" == change-me* ]]; then
    set_env "$key" "$(openssl rand -hex 32)"
    $NEW_ENV || echo "[install] generated $key in the existing .env"
  fi
done
# Passwords baked into a data directory on first start (Postgres owner role,
# Grafana admin) are only generated when that directory does not exist yet;
# rotating them in .env alone would lock the services out of existing data.
for pair in POSTGRES_PASSWORD:data/postgres GRAFANA_ADMIN_PASSWORD:data/grafana; do
  key="${pair%%:*}" dir="${pair#*:}"
  cur="$(get_env "$key")"
  if [[ -z "$cur" || "$cur" == change-me* ]]; then
    if [[ -e "$dir" ]]; then
      echo "[install] WARN: $key in .env is empty or a placeholder but $dir already exists; not changing it." >&2
      echo "[install]       Rotate it in the service and in .env together." >&2
    else
      set_env "$key" "$(openssl rand -hex 32)"
      $NEW_ENV || echo "[install] generated $key in the existing .env"
    fi
  fi
done
if $FAKE; then
  echo "[install] using the fake embedding server (dev only, lexical quality)"
  set_env EMBED_OPENAI_BASE_URL "http://fake-embed:11435/v1"
  set_env EMBED_OPENAI_API_KEY "fake"
  set_env EMBED_MODEL "fake-embed"
fi

PROFILES=()   # expanded as ${PROFILES[@]+"${PROFILES[@]}"}: an empty array is "unbound" under set -u in bash < 4.4
$OBS && PROFILES+=(--profile observability)
$QDRANT && PROFILES+=(--profile qdrant)
$FAKE && PROFILES+=(--profile fake-embed)

if $PULL; then
  echo "[install] pulling images"
  docker compose ${PROFILES[@]+"${PROFILES[@]}"} pull --ignore-buildable
fi
echo "[install] building local services"
docker compose ${PROFILES[@]+"${PROFILES[@]}"} build

# ----- database first, then migrations, then everything else ---------------
echo "[install] starting postgres"
docker compose up -d postgres
"$ROOT/scripts/migrate.sh"

echo "[install] starting services"
docker compose ${PROFILES[@]+"${PROFILES[@]}"} up -d

echo "[install] waiting for plugin-host"
ok=false
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1:7780/healthz >/dev/null 2>&1; then ok=true; break; fi
  sleep 1
done
$ok || { echo "[install] plugin-host did not become healthy; see: docker compose logs plugin-host" >&2; exit 1; }

ADMIN="$(get_env BOOTSTRAP_ADMIN_TOKEN)"
api() { curl -fsS -X "$1" "http://127.0.0.1:7780$2" -H "authorization: Bearer $ADMIN" \
  -H "x-workspace-id: default-ws" -H "content-type: application/json" ${3:+-d "$3"}; }

# ----- MCP token -------------------------------------------------------------
if $MCP; then
  if [[ -z "$(get_env MEMORY_HUB_MCP_TOKEN)" ]]; then
    echo "[install] minting a token for the MCP server (agent 'mcp' in default-ws)"
    api POST /admin/agents '{"id":"mcp","workspace_id":"default-ws","name":"MCP server"}' >/dev/null 2>&1 || true
    tok="$(api POST /admin/tokens '{"name":"mcp-server","workspace_id":"default-ws","agent_id":"mcp"}' \
      | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')"
    set_env MEMORY_HUB_MCP_TOKEN "$tok"
  fi
  docker compose ${PROFILES[@]+"${PROFILES[@]}"} --profile mcp up -d mcp-server
fi

cat <<EOF2

────────────────────────────────────────────────────────────────────────
 Memory Hub is up.

  API     : http://127.0.0.1:7780   (health: curl http://127.0.0.1:7780/healthz)
  MCP     : http://127.0.0.1:7782/mcp  (Authorization: Bearer \$MCP_HTTP_TOKEN)
  Secrets : .env (BOOTSTRAP_ADMIN_TOKEN, MCP_HTTP_TOKEN, ...)

  Next steps:
    1. Mint a token for an agent (bind it to the agent so the agent id is
       enforced; omit agent_id for an unbound, non-main token):
       curl -X POST http://127.0.0.1:7780/admin/agents \\
            -H "Authorization: Bearer \$BOOTSTRAP_ADMIN_TOKEN" -H 'X-Workspace-Id: default-ws' \\
            -H 'Content-Type: application/json' \\
            -d '{"id":"my-agent","workspace_id":"default-ws","name":"My agent"}'
       curl -X POST http://127.0.0.1:7780/admin/tokens \\
            -H "Authorization: Bearer \$BOOTSTRAP_ADMIN_TOKEN" -H 'X-Workspace-Id: default-ws' \\
            -H 'Content-Type: application/json' \\
            -d '{"name":"my-agent","workspace_id":"default-ws","agent_id":"my-agent"}'
    2. Run the smoke test: ./scripts/smoke-test.sh
    3. Read README.md (security model, configuration, MCP, SDK)
────────────────────────────────────────────────────────────────────────
EOF2
