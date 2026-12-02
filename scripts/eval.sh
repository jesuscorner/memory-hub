#!/usr/bin/env bash
# scripts/eval.sh — run retrieval quality eval against running plugin-host
set -euo pipefail

cd "$(dirname "$0")/.."

if [[ -f .env ]]; then
  # shellcheck disable=SC2046
  export $(grep -E '^(BOOTSTRAP_ADMIN_TOKEN|HUB_URL|WS|K|RERANK|SEED|SEED_WAIT_MS)=' .env | xargs -d '\n' -I{} echo {})
fi

: "${BOOTSTRAP_ADMIN_TOKEN:?BOOTSTRAP_ADMIN_TOKEN not set in .env}"
export TOKEN="$BOOTSTRAP_ADMIN_TOKEN"

DATASET="${1:-eval/datasets/sample.jsonl}"

if command -v bun >/dev/null 2>&1; then
  bun run eval/run.ts "$DATASET"
else
  docker run --rm --network host \
    -e TOKEN="$TOKEN" \
    -e HUB_URL="${HUB_URL:-http://localhost:7780}" \
    -e WS="${WS:-default-ws}" \
    -e K="${K:-10}" \
    -e RERANK="${RERANK:-0}" \
    -e SEED="${SEED:-}" \
    -e SEED_WAIT_MS="${SEED_WAIT_MS:-5000}" \
    -v "$PWD:/work" -w /work \
    oven/bun:1.3-alpine bun run eval/run.ts "$DATASET"
fi
