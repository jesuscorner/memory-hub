#!/usr/bin/env bash
# eval/locomo/study.sh — reproducible LoCoMo study (see README.md in this folder).
#
#   ./study.sh setup               # pinned harness, Python env, dataset (checksum)
#   ./study.sh proxy | proxy-down  # metering proxy container on the "locomo" network
#   ./study.sh mh-up | mh-down     # throwaway Memory Hub stack wired to the proxy
#   ./study.sh mem0-up | mem0-down # mem0 OSS server + Qdrant wired to the proxy
#   ./study.sh predict SYSTEM      # ingest + search (no answers); SYSTEM: mem0|memoryhub|memoryhub-tx|rag|full
#   ./study.sh judge SYSTEM N      # answer + judge pass N over the saved retrieval (repeatable)
#   ./study.sh research SYSTEM     # search again over the ingested data -> questions-rerun/ (latency)
#   ./study.sh report              # tables, confidence intervals, costs -> results/
#   ./study.sh export DIR          # compact, publishable copy of the run (no retrieved texts)
#
# The OpenAI key is read only by the proxy, from $KEY_FILE. Every client gets a
# random proxy token instead, so no real key reaches containers, logs or results.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
WORK="$HERE/.work"
RESULTS="${RESULTS:-$HERE/results}"
KEY_FILE="${KEY_FILE:-$HOME/.config/memory-hub-estudio/openai-key}"
HARNESS_REPO="https://github.com/mem0ai/memory-benchmarks.git"
HARNESS_SHA="4b61c5d31b9c668a12b4f5e78064248a02c82d2b"   # 2026-05-13
MEM0_VERSION="2.2.1"                                      # latest mem0ai on PyPI (2026-09-25)
LOCOMO_SHA256="79fa87e90f04081343b8c8debecb80a9a6842b76a7aa537dc9fdf651ea698ff4"
PROXY_PORT=11500
CHAT_MODEL="${CHAT_MODEL:-gpt-4o-mini}"
CUTOFFS="${CUTOFFS:-20,100}"
mkdir -p "$WORK" "$RESULTS"
VENV="$WORK/venv"; PY="$VENV/bin/python"
token() { cat "$WORK/proxy-token"; }

case "${1:-}" in
setup)
  if [[ ! -d "$WORK/memory-benchmarks/.git" ]]; then
    git clone -q "$HARNESS_REPO" "$WORK/memory-benchmarks"
  fi
  git -C "$WORK/memory-benchmarks" checkout -q "$HARNESS_SHA"
  # The harness pins mem0 to a branch that no longer exists; use the release.
  sed -i "s|^mem0ai @ .*|mem0ai==$MEM0_VERSION|" "$WORK/memory-benchmarks/docker/mem0/requirements.txt"
  sed -i 's|^RUN sed -i .*aws_bedrock.*|RUN true|; s|^    /usr/local/lib/python3.12/site-packages/mem0/embeddings/configs.py$||' \
    "$WORK/memory-benchmarks/docker/mem0/Dockerfile"
  python3 -I "$HERE/tools/patch_mem0_server.py" "$WORK/memory-benchmarks/docker/mem0/main.py"
  command -v uv >/dev/null || { echo "missing: uv" >&2; exit 1; }
  [[ -x "$PY" ]] || uv venv -q -p 3.12 "$VENV"
  uv pip install -q -p "$PY" -r "$WORK/memory-benchmarks/requirements.txt"
  mkdir -p "$WORK/data"
  if [[ ! -f "$WORK/data/locomo10.json" ]]; then
    curl -fsSL https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json -o "$WORK/data/locomo10.json"
  fi
  echo "$LOCOMO_SHA256  $WORK/data/locomo10.json" | sha256sum -c -
  ;;
proxy)
  # Runs in a container on the "locomo" network: the systems under test reach it
  # as http://locomo-proxy:11500 (no host firewall change); the harness on the
  # host reaches it on 127.0.0.1:11500. The key file is mounted read-only.
  docker network inspect locomo >/dev/null 2>&1 || docker network create locomo >/dev/null
  docker rm -f locomo-proxy >/dev/null 2>&1 || true
  docker run -d --name locomo-proxy --network locomo --user "$(id -u):$(id -g)" -p "127.0.0.1:$PROXY_PORT:$PROXY_PORT" \
    ${UPSTREAM_HOST_ALIAS:+--add-host "$UPSTREAM_HOST_ALIAS"} \
    -v "$KEY_FILE":/run/key:ro -v "$HERE/proxy.py":/app/proxy.py:ro -v "$WORK":/work -v "$RESULTS":/results \
    python:3.12-slim python -I /app/proxy.py --key-file /run/key --token-file /work/proxy-token \
    --meter /results/usage.json --bind 0.0.0.0 --port "$PROXY_PORT" \
    --upstream "${UPSTREAM:-https://api.openai.com/v1}" --budget-usd "${BUDGET_USD:-50}" >/dev/null
  for _ in $(seq 1 30); do curl -fsS "http://127.0.0.1:$PROXY_PORT/healthz" >/dev/null 2>&1 && { echo "proxy up"; exit 0; }; sleep 1; done
  docker logs locomo-proxy >&2; exit 1
  ;;
proxy-down)
  docker rm -f locomo-proxy >/dev/null 2>&1 || true
  ;;
mh-up)
  D="$WORK/memoryhub"
  rm -rf "$D"; mkdir -p "$D"
  (cd "$ROOT" && git ls-files -co --exclude-standard -z | grep -zv '^eval/locomo/' | while IFS= read -r -d '' f; do [[ -e $f ]] && printf '%s\0' "$f"; done | xargs -0 cp --parents -t "$D")
  cp "$D/.env.example" "$D/.env"; chmod 600 "$D/.env"
  P="http://locomo-proxy:$PROXY_PORT/memoryhub/v1"
  { echo "COMPOSE_PROJECT_NAME=mhlocomo"
    echo "EMBED_OPENAI_BASE_URL=$P"; echo "EMBED_OPENAI_API_KEY=$(token)"
    echo "EMBED_MODEL=text-embedding-3-large"; echo "EMBED_DIM=4096"
    echo "OPENAI_BASE_URL=$P"; echo "OPENAI_API_KEY=$(token)"
    echo "OPENAI_CHAT_MODEL=$CHAT_MODEL"; echo "CLASSIFIER_MODEL=$CHAT_MODEL"; echo "EXTRACTOR_MODEL=$CHAT_MODEL"
    echo "WORKER_CONCURRENCY=${WORKER_CONCURRENCY:-4}"
  } >> "$D/.env"
  cat > "$D/docker-compose.override.yml" <<EOF
services:
  plugin-host: { networks: [default, locomo] }
  worker: { networks: [default, locomo] }
networks:
  locomo: { external: true }
EOF
  (cd "$D" && ./scripts/install.sh --no-mcp)
  ;;
mh-down)
  D="$WORK/memoryhub"
  [[ -d "$D" ]] && (cd "$D" && docker compose --profile '*' down -v) || true
  [[ -d "$D/data" ]] && docker run --rm -v "$D":/w postgres:16 rm -rf /w/data || true
  ;;
mem0-up)
  H="$WORK/memory-benchmarks"
  cat > "$H/mem0-config.yaml" <<EOF
version: "v1.1"
llm:
  provider: openai
  config:
    model: $CHAT_MODEL
    temperature: 0.1
    api_key: \${OPENAI_API_KEY}
    openai_base_url: http://locomo-proxy:$PROXY_PORT/mem0/v1
embedder:
  provider: openai
  config:
    model: text-embedding-3-large
    embedding_dims: 3072
    api_key: \${OPENAI_API_KEY}
    openai_base_url: http://locomo-proxy:$PROXY_PORT/mem0/v1
EOF
  cat > "$H/docker-compose.override.yml" <<EOF
services:
  mem0:
    volumes: ["./mem0-config.yaml:/app/config.yaml:ro"]
    environment: ["MEM0_TELEMETRY=False", "POSTHOG_DISABLED=1"]
    networks: [default, locomo]
  qdrant:
    image: qdrant/qdrant:v1.20.2
networks:
  locomo: { external: true }
EOF
  (cd "$H" && OPENAI_API_KEY="$(token)" docker compose -p mem0locomo up -d --build)
  for _ in $(seq 1 120); do curl -fsS http://127.0.0.1:8888/health >/dev/null 2>&1 && exit 0; sleep 2; done
  echo "mem0 did not become healthy" >&2; exit 1
  ;;
mem0-down)
  (cd "$WORK/memory-benchmarks" && docker compose -p mem0locomo down -v) || true
  ;;
predict|judge|research)
  SYS="${2:?system}"
  OUT="$RESULTS/$SYS/questions"
  if [[ $1 == research ]]; then
    # Search again over the data already ingested (the copied checkpoints skip ingestion).
    # The judged retrieval in questions/ stays untouched; report.py shows both latencies.
    rm -rf "$RESULTS/$SYS/questions-rerun"; cp -r "$OUT" "$RESULTS/$SYS/questions-rerun"
    OUT="$RESULTS/$SYS/questions-rerun"
  fi
  ARGS=(--project-name "locomo-$SYS" --output-dir "$OUT" --dataset-path "$WORK/data/locomo10.json"
        --answerer-model "$CHAT_MODEL" --judge-model "$CHAT_MODEL" --with-evidence
        --top-k 100 --top-k-cutoffs "$([[ $SYS == full ]] && echo 100000 || echo "$CUTOFFS")"
        --max-workers "${MAX_WORKERS:-10}" ${HARNESS_EXTRA:-})
  export OPENAI_API_KEY="$(token)" OPENAI_BASE_URL="http://127.0.0.1:$PROXY_PORT/judge-$SYS/v1"
  export PROXY_TOKEN="$(token)"
  if [[ $SYS == memoryhub* ]]; then
    export MH_ADMIN_TOKEN="$(grep '^BOOTSTRAP_ADMIN_TOKEN=' "$WORK/memoryhub/.env" | cut -d= -f2-)"
  fi
  if [[ $1 == predict || $1 == research ]]; then
    mkdir -p "$RESULTS/$SYS"
    LOG="$RESULTS/$SYS/predict$([[ $1 == research ]] && echo -rerun).log"
    "$PY" "$HERE/run_study.py" --system "$SYS" -- "${ARGS[@]}" --predict-only 2>&1 | tee "$LOG"
  else
    N="${3:?pass number}"
    "$PY" "$HERE/run_study.py" --system "$SYS" -- "${ARGS[@]}" --evaluate-only --rejudge 2>&1 | tee "$RESULTS/$SYS/judge-$N.log"
    mkdir -p "$RESULTS/$SYS/pass-$N"
    cp "$OUT/predicted_locomo-$SYS"/conv*_q*.json "$RESULTS/$SYS/pass-$N/"
  fi
  ;;
report)
  "$PY" "$HERE/report.py" --results "$RESULTS" --dataset "$WORK/data/locomo10.json"
  ;;
export)
  "$PY" "$HERE/tools/export_results.py" --results "$RESULTS" --out "${2:?output directory}"
  ;;
*) sed -n '2,15p' "$0"; exit 2 ;;
esac
