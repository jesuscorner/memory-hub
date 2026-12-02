#!/usr/bin/env bash
set -euo pipefail

ROOT="${1:-$(cd "$(dirname "$0")/.." && pwd)}"
TS="$(date +%Y%m%d-%H%M%S)-$$"
OUT="$ROOT/data/backups/rag-graph-report-$TS.md"

psql_memhub() {
  docker compose exec -T postgres psql -U memhub -d memhub "$@"
}

mkdir -p "$ROOT/data/backups"
chmod 700 "$ROOT/data/backups"

{
  printf '# RAG graph report - %s\n\n' "$TS"
  printf 'metric\tvalue\n'
  printf 'entities\t'; psql_memhub -Atc 'select count(*) from entities;'
  printf 'mentions\t'; psql_memhub -Atc 'select count(*) from entity_mentions;'
  printf 'relations\t'; psql_memhub -Atc 'select count(*) from entity_relations;'
  printf '\n## Entity types\n\n'
  printf 'entity_type\tcount\n'
  psql_memhub -Atc 'select entity_type, count(*) from entities group by entity_type order by count(*) desc, entity_type;'
  printf '\n## Top entities\n\n'
  printf 'canonical_name\tentity_type\tmention_count\n'
  psql_memhub -Atc "select canonical_name, entity_type, mention_count from entities order by mention_count desc, canonical_name limit 30;"
  printf '\n## Relation types\n\n'
  printf 'relation_type\tcount\n'
  psql_memhub -Atc 'select relation_type, count(*) from entity_relations group by relation_type order by count(*) desc, relation_type;'
} > "$OUT"

chmod 600 "$OUT"
printf '%s\n' "$OUT"
