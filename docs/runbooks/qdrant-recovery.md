# Runbook: Qdrant Vector Recovery

**Purpose:** Recover Qdrant vector collections when they drift out of sync with the canonical Postgres pgvector data, or when Qdrant storage is corrupted/empty after container restart.

**When to use:**
- `memhub_vector_fallback_total{from="qdrant",reason="empty"}` counter is increasing significantly
- Memory search returns no results while Postgres has memories
- Qdrant container was restarted and data volume was lost or corrupted
- `/healthz` shows `qdrant:false`
- Manual check shows collections are empty or point counts differ from Postgres

---

## Prerequisites

- Shell access to the Docker host running the stack
- MemoryHub stack running (`docker compose ps` shows all containers healthy)
- MemoryHub admin token

---

## Step 1: Assess Sync Drift

### Check Qdrant Collection Counts

```bash
# List collections
curl -s http://127.0.0.1:6333/collections | python3 -m json.tool

# Point count in memories collection
curl -s http://127.0.0.1:6333/collections/memhub_memories | python3 -m json.tool | grep -E 'vectors_count|points_count'

# Point count in chunks collection
curl -s http://127.0.0.1:6333/collections/memhub_chunks | python3 -m json.tool | grep -E 'vectors_count|points_count'
```

### Check Postgres Memory Counts

```bash
docker compose exec -T postgres psql -U memhub -d memhub -c "
SELECT
  (SELECT COUNT(*) FROM memories WHERE embedding IS NOT NULL) AS pg_memories_with_embedding,
  (SELECT COUNT(*) FROM memories) AS pg_memories_total,
  (SELECT COUNT(*) FROM chunks WHERE embedding IS NOT NULL) AS pg_chunks_with_embedding;
"
```

**If Qdrant counts are much lower than Postgres counts, proceed with re-sync.**

### Check Fallback Metrics

```bash
# How often is Qdrant returning empty and falling back to Postgres?
curl -s 'http://127.0.0.1:9092/api/v1/query' \
  --data-urlencode 'query=memhub_vector_fallback_total' \
  | python3 -m json.tool
```

---

## Step 2: Verify QDRANT_SYNC_ENABLED

```bash
grep 'QDRANT_SYNC_ENABLED\|VECTOR_BACKEND\|VECTOR_FALLBACK' .env
# Expected:
# VECTOR_BACKEND=postgres   (primary search uses pgvector — Qdrant is secondary)
# VECTOR_FALLBACK=postgres  (fallback if Qdrant empty)
# QDRANT_SYNC_ENABLED=true  (worker syncs embeddings to Qdrant after writing to Postgres)
```

> **Architecture note:** In this deployment, `VECTOR_BACKEND=postgres` means search uses pgvector first. Qdrant is a secondary sync target for ANN performance. Memory search degrades gracefully without Qdrant, so partial sync loss is not critical but should be resolved.

---

## Step 3: Restart Qdrant (for container-level issues)

If Qdrant is unhealthy or crashed:

```bash
cd /path/to/memory-hub

# Restart Qdrant only
docker compose restart qdrant
sleep 10

# Verify it's healthy
curl -s http://127.0.0.1:6333/readyz
# Expected: {"result":"ok","status":"ok","time":...}

# Full stack healthz
curl -s http://127.0.0.1:7780/healthz | python3 -m json.tool
# Expected: {"status":"ok","db":true,"embed":true,"qdrant":true}
```

If `qdrant:false` persists, check logs:

```bash
docker compose logs qdrant 2>&1 | tail -50
```

---

## Step 4: Re-create Qdrant Collections (if empty after data loss)

If collections are missing or have 0 points after a storage reset:

```bash
MH_TOKEN="${MEMORY_HUB_TOKEN:?export an admin token first}"

# Trigger collection bootstrap via MemoryHub admin API
curl -s -X POST http://127.0.0.1:7780/api/admin/qdrant/bootstrap \
  -H "Authorization: Bearer ${MH_TOKEN}" \
  | python3 -m json.tool
```

If the bootstrap endpoint doesn't exist, create collections manually using Qdrant's REST API:

```bash
# Get embed dimension from .env
EMBED_DIM=$(grep EMBED_DIM .env | cut -d= -f2)
echo "Embed dim: ${EMBED_DIM}"

# Re-create memories collection
curl -s -X PUT http://127.0.0.1:6333/collections/memhub_memories \
  -H "Content-Type: application/json" \
  -d "{
    \"vectors\": {
      \"size\": ${EMBED_DIM},
      \"distance\": \"Cosine\"
    }
  }" | python3 -m json.tool

# Re-create chunks collection
curl -s -X PUT http://127.0.0.1:6333/collections/memhub_chunks \
  -H "Content-Type: application/json" \
  -d "{
    \"vectors\": {
      \"size\": ${EMBED_DIM},
      \"distance\": \"Cosine\"
    }
  }" | python3 -m json.tool
```

---

## Step 5: Enqueue Re-sync Jobs from Postgres

The worker performs Qdrant sync as part of the `sync_vector` job. Trigger a full re-sync:

```bash
MH_TOKEN="${MEMORY_HUB_TOKEN:?export an admin token first}"

# Request a vector re-sync sweep
curl -s -X POST http://127.0.0.1:7780/api/admin/qdrant/resync \
  -H "Authorization: Bearer ${MH_TOKEN}" \
  | python3 -m json.tool
```

If no resync admin endpoint exists, enqueue re-sync by inserting jobs directly:

```bash
docker compose exec -T postgres psql -U memhub -d memhub -c "
INSERT INTO jobs (id, job_type, status, payload, created_at, updated_at)
SELECT
  gen_random_uuid()::text,
  'sync_vector',
  'pending',
  json_build_object('memory_id', id)::jsonb,
  now(),
  now()
FROM memories
WHERE embedding IS NOT NULL
  AND id NOT IN (
    SELECT (payload->>'memory_id')
    FROM jobs
    WHERE job_type = 'sync_vector'
      AND status IN ('pending', 'running')
  )
ON CONFLICT DO NOTHING;
"
```

---

## Step 6: Monitor Re-sync Progress

```bash
# Watch job queue drain
watch -n 10 'docker compose exec -T postgres psql -U memhub -d memhub -c \
  "SELECT status, COUNT(*) FROM jobs WHERE job_type = '"'"'sync_vector'"'"' GROUP BY status;"'

# Watch Qdrant point count grow
watch -n 15 'curl -s http://127.0.0.1:6333/collections/memhub_memories | python3 -m json.tool | grep points_count'

# Worker processing rate (should show jobs completing in logs)
docker compose logs --tail=30 --follow worker
```

---

## Step 7: Verify Sync Completed

```bash
# Final comparison: Postgres vs Qdrant
docker compose exec -T postgres psql -U memhub -d memhub -c "
SELECT COUNT(*) AS pg_memories_with_embedding FROM memories WHERE embedding IS NOT NULL;
"

curl -s http://127.0.0.1:6333/collections/memhub_memories \
  | python3 -m json.tool | grep points_count

# Counts should be equal (or Qdrant may be slightly behind by a few inflight writes)

# Verify healthz shows qdrant:true
curl -s http://127.0.0.1:7780/healthz | python3 -m json.tool

# Verify fallback counter is no longer increasing
curl -s 'http://127.0.0.1:9092/api/v1/query' \
  --data-urlencode 'query=rate(memhub_vector_fallback_total[5m])' \
  | python3 -m json.tool
```

---

## Restore Qdrant from Backup (Nuclear Option)

If Qdrant data is permanently corrupted and re-sync is too slow (e.g., millions of vectors):

```bash
# Stop all MemoryHub services
cd /path/to/memory-hub && docker compose stop

# Identify the latest Qdrant snapshot from backup
ls -lt "${QDRANT_BACKUP_DEST:-./data/qdrant-snapshots}" | head -10

# Restore qdrant storage volume from backup
BACKUP_DATE="20260528"  # replace with actual date
rsync -av "${QDRANT_BACKUP_DEST}/${BACKUP_DATE}/" \
          ./data/qdrant/

# Restart all services
docker compose up -d

# Wait for health checks
sleep 15
curl -s http://127.0.0.1:7780/healthz | python3 -m json.tool
```

> **Note:** Restoring from backup may reintroduce drift for memories created after the backup timestamp. Follow with a re-sync sweep (Step 5) targeting records created since that timestamp.

---

## Escalation Indicators

Escalate if:
- Qdrant container cannot start after multiple restarts (possible storage filesystem corruption)
- `EMBED_DIM` in `.env` doesn't match the dimension in existing collections (requires collection drop + full rebuild)
- Re-sync jobs keep failing with the same error

For dimension mismatch (destructive — drops existing Qdrant data):

```bash
# Drop and recreate with correct dimension
curl -s -X DELETE http://127.0.0.1:6333/collections/memhub_memories
curl -s -X DELETE http://127.0.0.1:6333/collections/memhub_chunks
# Then follow Step 4 and Step 5 for full rebuild from Postgres
```
