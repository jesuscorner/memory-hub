#!/usr/bin/env bash
# benchmark-smoke.sh — runs benchmark baselines and enforces operational thresholds.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
DATASET="${BENCHMARK_DATASET:-memhub_local_v1}"
SPLIT="${BENCHMARK_SPLIT:-test}"
MODEL="${BENCHMARK_MODEL:-}"
MAX_TOKENS="${BENCHMARK_MAX_TOKENS:-512}"
MIN_ACCURACY="${BENCHMARK_MIN_ACCURACY:-90}"
MAX_P95_MS="${BENCHMARK_MAX_P95_MS:-15000}"
BASELINES="${BENCHMARK_BASELINES:-proactive_v1 hybrid_search}"
PASS=0
FAIL=0

pass() { echo "  [PASS] $1"; PASS=$((PASS + 1)); }
fail() { echo "  [FAIL] $1"; FAIL=$((FAIL + 1)); }

if [[ -z "$MODEL" ]]; then
  MODEL=$(ROOT="$ROOT" python3 - <<'PY'
import os
from pathlib import Path
for line in Path(os.environ['ROOT'], '.env').read_text().splitlines():
    if line.startswith('OPENAI_CHAT_MODEL='):
        print(line.split('=', 1)[1].strip())
        break
PY
  )
fi

echo "=== Benchmark Smoke ==="
echo "  dataset=$DATASET split=$SPLIT model=$MODEL max_tokens=$MAX_TOKENS"
echo "  min_accuracy=${MIN_ACCURACY}% max_p95_ms=$MAX_P95_MS baselines=$BASELINES"

echo ""
echo "=== 1) preflight ==="
FAILED_JOBS=$(docker compose exec -T postgres psql -U memhub -d memhub -tAc "SELECT count(*) FROM ingestion_jobs WHERE status='failed'" | tr -d ' ')
[[ "$FAILED_JOBS" == "0" ]] && pass "no failed jobs" || fail "failed jobs=$FAILED_JOBS"

DIM=$(docker compose exec -T postgres psql -U memhub -d memhub -tAc "SELECT vector_dims(embedding) FROM memory_embeddings LIMIT 1" | tr -d ' ')
EXPECTED_DIM="${EMBED_DIM:-$(grep -E '^EMBED_DIM=' "$ROOT/.env" 2>/dev/null | cut -d= -f2)}"
[[ "$DIM" == "$EXPECTED_DIM" ]] && pass "embedding dim=$DIM" || fail "embedding dim=$DIM (expected $EXPECTED_DIM)"

echo ""
echo "=== 2) run baselines ==="
for baseline in $BASELINES; do
  echo "--- $baseline ---"
  if docker compose exec -T worker timeout 2400 bun run src/benchmark/runner.ts \
    --dataset="$DATASET" --baseline="$baseline" --split="$SPLIT" --model="$MODEL" --max-tokens="$MAX_TOKENS"; then
    pass "$baseline completed"
  else
    fail "$baseline failed to complete"
  fi
done

echo ""
echo "=== 3) enforce thresholds ==="
for baseline in $BASELINES; do
  ROW=$(docker compose exec -T postgres psql -U memhub -d memhub -tAc "
    WITH latest AS (
      SELECT r.id, r.accuracy, r.hallucinated
      FROM benchmark_runs r
      JOIN benchmark_datasets d ON d.id = r.dataset_id
      WHERE d.name = '$DATASET'
        AND r.baseline = '$baseline'
        AND r.total > 0
      ORDER BY r.started_at DESC
      LIMIT 1
    )
    SELECT round((l.accuracy * 100)::numeric, 1)::text || '|' || l.hallucinated::text || '|' || round(percentile_cont(0.95) within group (order by br.latency_ms))::text
    FROM latest l
    JOIN benchmark_results br ON br.run_id = l.id
    GROUP BY l.id, l.accuracy, l.hallucinated;
  ")
  IFS='|' read -r ACC HALL P95 <<<"$ROW"
  python3 - <<PY
acc=float("${ACC:-0}")
hall=int("${HALL:-999}")
p95=float("${P95:-999999}")
min_acc=float("$MIN_ACCURACY")
max_p95=float("$MAX_P95_MS")
ok=acc >= min_acc and hall == 0 and p95 <= max_p95
print(f"  {('$baseline')}: accuracy={acc}% hallucinated={hall} p95_ms={p95:.0f}")
raise SystemExit(0 if ok else 1)
PY
  if [[ $? -eq 0 ]]; then
    pass "$baseline thresholds"
  else
    fail "$baseline thresholds"
  fi
done

echo ""
echo "=========================================="
echo "  PASS: $PASS   FAIL: $FAIL"
echo "=========================================="
exit "$FAIL"
