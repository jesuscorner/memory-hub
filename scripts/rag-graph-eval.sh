#!/usr/bin/env bash
# rag-graph-eval.sh — run scripts/rag-graph-eval.ts inside the worker container.
#
#   ./scripts/rag-graph-eval.sh [ROOT] [extra args...]
#   GOLDEN_SET=path/to/set.json ./scripts/rag-graph-eval.sh
#
# ROOT and GOLDEN_SET may be relative to the caller's directory; both are
# resolved to absolute paths before the script changes to the repository root.
set -euo pipefail

abspath() { # absolute path of an existing file or directory
  if [[ -d "$1" ]]; then (cd "$1" && pwd); else echo "$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"; fi
}

ROOT="$(abspath "${1:-$(dirname "$0")/..}")"
shift || true
GOLDEN="$(abspath "${GOLDEN_SET:-$ROOT/eval/datasets/graph-golden-set.json}")"
cd "$(dirname "$0")/.."

docker compose cp "$ROOT/scripts/rag-graph-eval.ts" worker:/tmp/rag-graph-eval.ts
docker compose cp "$GOLDEN" worker:/tmp/graph-golden-set.json
docker compose exec -T worker bun run /tmp/rag-graph-eval.ts /tmp/graph-golden-set.json "$@"
