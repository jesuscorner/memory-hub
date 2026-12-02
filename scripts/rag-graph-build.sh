#!/usr/bin/env bash
set -euo pipefail

ROOT="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "$(dirname "$0")/.."
shift || true

docker compose cp "$ROOT/scripts/rag-graph-build.ts" worker:/tmp/rag-graph-build.ts
docker compose exec -T -e RAG_GRAPH_BUILD_APPLY="${RAG_GRAPH_BUILD_APPLY:-}" worker bun run /tmp/rag-graph-build.ts "$@"
