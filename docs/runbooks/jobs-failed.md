# Runbook: MemoryHub Failed Jobs

**Purpose:** Diagnose, requeue, and resolve failed background jobs in MemoryHub.

**When to use:**
- Prometheus alert fires on `memhub_jobs_failed_total` increasing
- Memory search returns stale/incomplete results
- Agent tool `memhub_remember` reports success but memories don't appear in search
- Manual check reveals jobs in `status='failed'`

---

## Prerequisites

- Shell access to the Docker host running the stack
- Access to the repository `.env` for database credentials

---

## Step 1: Assess the Situation

```bash
# Count failed jobs by type
docker compose exec -T postgres psql -U memhub -d memhub -c "
SELECT job_type, status, COUNT(*) as n,
       MIN(created_at) as oldest,
       MAX(updated_at) as latest
FROM jobs
WHERE status IN ('failed', 'running')
GROUP BY job_type, status
ORDER BY status, n DESC;
"

# View the most recent failures with error messages
docker compose exec -T postgres psql -U memhub -d memhub -c "
SELECT id, job_type, attempts, error, updated_at
FROM jobs
WHERE status = 'failed'
ORDER BY updated_at DESC
LIMIT 20;
"
```

---

## Step 2: Identify Root Cause by Job Type

### `extract_memories_from_turns`

This job embeds conversation turns and extracts memories using an LLM.

**Common failure: embedding backend unreachable**
```bash
docker compose logs worker 2>&1 | grep -i "embed\|openai\|ollama\|error\|fail" | tail -30

# Check EMBED_BACKEND and OPENAI_API_KEY are set
grep 'EMBED_BACKEND\|OPENAI_API_KEY\|OLLAMA_URL\|GENERATE_BACKEND' .env
```

**Common failure: generation backend unreachable (Ollama)**
```bash
# If GENERATE_BACKEND=ollama and Ollama is down, jobs will fail with ConnectionRefused
# Fix: switch to OpenAI fallback in .env
grep 'GENERATE_BACKEND\|OPENAI_CHAT_MODEL' .env
# Expected: GENERATE_BACKEND=openai, OPENAI_CHAT_MODEL=gpt-4o-mini
```

**Fix if GENERATE_BACKEND is wrong:**
```bash
nano .env
# Set: GENERATE_BACKEND=openai
#      OPENAI_CHAT_MODEL=gpt-4o-mini

# Rebuild worker with new config
cd /path/to/memory-hub
docker compose up -d --build worker
```

### `embed_memory` / `sync_vector`

Embedding or Qdrant sync jobs.

```bash
# Check Qdrant health
curl -s http://127.0.0.1:6333/readyz
docker ps | grep qdrant

# Check embed errors
docker compose logs worker 2>&1 | grep -i "qdrant\|vector\|embed" | tail -20
```

### `decay_memories`

Daily decay cron (runs at 3:15am). Usually fails if Postgres is temporarily unavailable.

```bash
# Check if decay ran recently
docker compose exec -T postgres psql -U memhub -d memhub -c "
SELECT status, attempts, error, created_at, updated_at
FROM jobs
WHERE job_type = 'decay_memories'
ORDER BY created_at DESC LIMIT 5;
"
```

---

## Step 3: Check Worker Health

```bash
# Is the worker container running and actively polling?
docker compose ps worker

# Live log tail — should see "Polling for jobs" every ~1s
docker compose logs --tail=50 --follow worker
# Ctrl+C to stop

# Worker metrics
curl -s http://127.0.0.1:7781/metrics | grep -E 'jobs_|worker_'
```

**If worker is crash-looping:**
```bash
docker compose logs worker 2>&1 | tail -50
# Fix the underlying cause (bad env var, missing file)
cd /path/to/memory-hub && docker compose restart worker
```

---

## Step 4: Requeue Failed Jobs

**Requeue all failed jobs (reset to pending so worker picks them up):**

```bash
docker compose exec -T postgres psql -U memhub -d memhub -c "
UPDATE jobs
SET status = 'pending',
    attempts = 0,
    error = NULL,
    updated_at = now()
WHERE status = 'failed';
"
```

**Requeue only a specific job type:**

```bash
docker compose exec -T postgres psql -U memhub -d memhub -c "
UPDATE jobs
SET status = 'pending',
    attempts = 0,
    error = NULL,
    updated_at = now()
WHERE status = 'failed'
  AND job_type = 'extract_memories_from_turns';
"
```

**Requeue a single job by ID:**

```bash
docker compose exec -T postgres psql -U memhub -d memhub -c "
UPDATE jobs
SET status = 'pending', attempts = 0, error = NULL, updated_at = now()
WHERE id = '<JOB_ID>';
"
```

---

## Step 5: Verify Jobs Complete

```bash
# Watch job status (run 3-4 times over 30s)
watch -n 5 'docker compose exec -T postgres psql -U memhub -d memhub -c \
  "SELECT status, COUNT(*) FROM jobs GROUP BY status;"'

# Expected after requeue: status 'pending' → 'running' → 'done'
```

---

## Step 6: Reset Stuck 'running' Jobs

If the worker crashed mid-execution, jobs may be permanently stuck in `running` state:

```bash
# Find jobs stuck in running for more than 10 minutes
docker compose exec -T postgres psql -U memhub -d memhub -c "
SELECT id, job_type, attempts, updated_at
FROM jobs
WHERE status = 'running'
  AND updated_at < now() - INTERVAL '10 minutes';
"

# Reset them to pending
docker compose exec -T postgres psql -U memhub -d memhub -c "
UPDATE jobs
SET status = 'pending',
    updated_at = now()
WHERE status = 'running'
  AND updated_at < now() - INTERVAL '10 minutes';
"
```

---

## Step 7: Manually Enqueue a Decay Job

The decay job is normally enqueued by a daily cron at 3:15am. To run it immediately:

```bash
MH_TOKEN="${MEMORY_HUB_TOKEN:?export an admin token first}"

curl -s -X POST http://127.0.0.1:7780/api/admin/jobs/decay \
  -H "Authorization: Bearer ${MH_TOKEN}" \
  | python3 -m json.tool
```

---

## Step 8: Inspect Job Payload (for deep debugging)

```bash
docker compose exec -T postgres psql -U memhub -d memhub -c "
SELECT id, job_type, status, attempts, error,
       payload::text
FROM jobs
WHERE id = '<JOB_ID>';
"
```

---

## Monitoring

```bash
# Check Prometheus for job failure counters
curl -s 'http://127.0.0.1:9092/api/v1/query' \
  --data-urlencode 'query=memhub_jobs_failed_total' \
  | python3 -m json.tool

# Check queue depth
curl -s 'http://127.0.0.1:9092/api/v1/query' \
  --data-urlencode 'query=memhub_jobs_queue_depth' \
  | python3 -m json.tool
```

---

## Escalation

If jobs continue to fail after requeue and the root cause is unclear:

1. Capture full worker logs: `docker compose logs worker > /tmp/worker-$(date +%Y%m%d).log`
2. Export failed job payloads from Postgres for analysis
3. Check if the issue is isolated to specific `agent_id` or `project_id` values in the job payload
4. Review MemoryHub release notes (`CHANGELOG.md`) for known job-processing regressions
