#!/usr/bin/env bash
# Compare pgvector vs Qdrant retrieval using the eval harness.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

DATASET="${1:-eval/datasets/sample.jsonl}"
RUNS="${RUNS:-3}"
TOKEN="$(grep '^BOOTSTRAP_ADMIN_TOKEN=' .env | head -1 | cut -d= -f2- | tr -d '\r\n')"
export TOKEN
export WS="${WS:-default-ws}"
export HUB_URL="${HUB_URL:-http://localhost:7780}"
export K="${K:-10}"
export RERANK="${RERANK:-0}"

echo "dataset=$DATASET runs=$RUNS K=$K RERANK=$RERANK WS=$WS"

declare -a BACKENDS=(postgres qdrant)
for backend in "${BACKENDS[@]}"; do
  echo ""
  echo "=== backend=$backend ==="
  # Recreate plugin with selected backend; worker can keep syncing in the background.
  VECTOR_BACKEND="$backend" VECTOR_FALLBACK=postgres docker compose up -d --build plugin-host >/tmp/memhub-bench-up.log 2>&1
  for i in $(seq 1 60); do
    curl -fsS "$HUB_URL/readyz" >/dev/null 2>&1 && break
    sleep 1
  done
  for r in $(seq 1 "$RUNS"); do
    echo "--- run $r/$RUNS ($backend) ---"
    VECTOR_BACKEND="$backend" bash scripts/eval.sh "$DATASET" | tee "eval/results/bench-${backend}-${r}.txt"
  done
done

echo ""
echo "Benchmark text outputs: eval/results/bench-{postgres,qdrant}-*.txt"
echo "Eval JSON outputs: eval/results/*.json"
