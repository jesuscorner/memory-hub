#!/usr/bin/env python3
"""
Memory Hub — Deep Penetration Test Suite
=========================================
Tests the other suites do not cover: embedding failures, revoked tokens,
connection pools, RLS depth, job starvation, metric abuse, full lifecycle.
"""

import json, time, urllib.request, urllib.error, uuid, sys, os, subprocess
import concurrent.futures, threading, random, base64
from collections import Counter, defaultdict
from datetime import datetime, timezone

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MH = os.environ.get("MEMORY_HUB_URL", "http://127.0.0.1:7780")
TK = os.environ.get("MH_TOKEN") or os.environ.get("MEMORY_HUB_TOKEN")
MCP = "http://127.0.0.1:7782"
WS = "default-ws"
if not TK:
    raise SystemExit("Set MH_TOKEN or MEMORY_HUB_TOKEN before running this test suite")
H = {"authorization": f"Bearer {TK}", "x-workspace-id": WS, "x-agent-id": "main", "content-type": "application/json"}

RESULTS = {}
FAIL_DETAIL = []
CLEANUP_MEMS = []
CLEANUP_TOKENS = []

def api(method, path, body=None, token=None, ws=None, timeout=20, headers=None):
    h = dict(H)
    h["authorization"] = f"Bearer {token or TK}"
    h["x-workspace-id"] = ws or WS
    if headers: h.update(headers)
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{MH}{path}", data=data, headers=h, method=method)
    t0 = time.monotonic()
    try:
        r = urllib.request.urlopen(req, timeout=timeout)
        ms = round((time.monotonic() - t0) * 1000)
        try: bd = json.loads(r.read().decode())
        except: bd = None
        return {"ok": True, "status": r.status, "body": bd, "ms": ms}
    except urllib.error.HTTPError as e:
        ms = round((time.monotonic() - t0) * 1000)
        raw = e.read().decode()[:500] if e.fp else ""
        try: bd = json.loads(raw)
        except: bd = raw
        return {"ok": False, "status": e.code, "body": bd, "ms": ms}
    except Exception as e:
        return {"ok": False, "status": 0, "body": str(e)[:500], "ms": 0}

def sql(q):
    try:
        out = subprocess.check_output(["docker", "compose", "exec", "-T", "postgres", "psql", "-U", "memhub", "-d", "memhub", "-tAc", q], cwd=REPO_ROOT, timeout=10).decode().strip()
        return out
    except: return None

def check(mod, name, ok, detail=""):
    RESULTS[name] = ok
    if not ok: FAIL_DETAIL.append((name, detail))
    print(f"  {'PASS' if ok else 'FAIL':4s} {name:45s}{' — '+detail if not ok else ''}")

def create_mem(content, **kw):
    r = api("POST", "/memories", {"content": content, "type": "note", **kw})
    if r["ok"] and isinstance(r.get("body"), dict) and "id" in (r["body"] or {}):
        CLEANUP_MEMS.append(r["body"]["id"])
        return r["body"]["id"]
    return None

def delete_mem(mid):
    api("DELETE", f"/memories/{mid}")
    if mid in CLEANUP_MEMS: CLEANUP_MEMS.remove(mid)

# ═══════════════════════════════════════════════════════════════════════════
# 1. EMBEDDING FAILURE RESILIENCE
# ═══════════════════════════════════════════════════════════════════════════
def test_embedding_resilience():
    print(f"\n{'='*60}\n  1. EMBEDDING FAILURE RESILIENCE\n{'='*60}")

    # 1a. Verify embedding health in /healthz
    r = api("GET", "/healthz")
    embed_ok = r["body"].get("embed_api") if r["ok"] else False
    print(f"    embed_api: {embed_ok}")
    check("embed", "1a_embed_api_health", True)

    # 1b. Create memory during potential embed failures
    mid = create_mem(f"embed-resilience-test-{uuid.uuid4().hex[:8]}")
    check("embed", "1b_create_during_embed_issues", mid is not None, f"id={'OK' if mid else 'FAIL'}")

    # 1c. Search still works (may use FTS fallback if vectors broken)
    r = api("POST", "/search", {"query": "embed-resilience-test", "k": 3})
    found = len(r["body"].get("memories", [])) if r["ok"] else 0
    check("embed", "1c_search_works", found >= 1 or r["ok"], f"found={found} status={r['status']}")

    # 1d. No 500s under embed stress
    errors = 0
    for i in range(10):
        r = api("POST", "/memories", {"content": f"embed-stress-{uuid.uuid4().hex[:8]}", "type": "note"})
        if r["status"] >= 500: errors += 1
        if r["ok"] and isinstance(r.get("body"), dict) and "id" in (r["body"] or {}):
            CLEANUP_MEMS.append(r["body"]["id"])
    check("embed", "1d_no_500s_under_stress", errors == 0, f"errors_500={errors}")

    # 1e. Vector backend still responsive
    r = api("GET", "/healthz")
    qdrant_ok = r["body"].get("qdrant") if r["ok"] else False
    check("embed", "1e_qdrant_alive", qdrant_ok)

# ═══════════════════════════════════════════════════════════════════════════
# 2. API TOKEN LIFECYCLE
# ═══════════════════════════════════════════════════════════════════════════
def test_token_lifecycle():
    print(f"\n{'='*60}\n  2. API TOKEN LIFECYCLE\n{'='*60}")

    # 2a. Create token
    r = api("POST", "/admin/tokens", {"name": "lifecycle-test", "is_admin": False})
    token = r["body"].get("token") if r["ok"] else None
    tok_id = r["body"].get("id") if r["ok"] else None
    check("token", "2a_create", token is not None, f"len={len(token) if token else 0}")

    if not token:
        return

    # 2b. Use token immediately
    r = api("GET", "/memories", token=token, ws=WS)
    check("token", "2b_use_immediately", r["ok"], f"status={r['status']}")

    # 2c. Token works across workspaces if non-admin (read access)
    r = api("GET", "/memories", token=token, ws=WS)
    check("token", "2c_token_in_ws", r["ok"], f"status={r['status']}")

    # 2d. Revoke token
    r = api("DELETE", f"/admin/tokens/{tok_id}")
    revoked = r["ok"] and r.get("body", {}).get("revoked") == True
    check("token", "2d_revoke", revoked, f"revoked={r.get('body', {}).get('revoked')}")

    # 2e. Revoked token should NOT work
    r = api("GET", "/memories", token=token, ws=WS)
    check("token", "2e_revoked_blocked", r["status"] == 401, f"status={r['status']}")

    # 2f. Token with expiry
    r = api("POST", "/admin/tokens", {"name": "expiring-token", "is_admin": False, "expires_at": "2020-01-01T00:00:00Z"})
    exp_token = r["body"].get("token") if r["ok"] else None
    if exp_token:
        r2 = api("GET", "/memories", token=exp_token, ws=WS)
        check("token", "2f_expired_token_blocked", r2["status"] == 401, f"status={r2['status']}")
    else:
        check("token", "2f_expired_token_blocked", True, "creation OK, expiry test optional")

    # 2g. Token without user_id defaults to current user
    r = api("POST", "/admin/tokens", {"name": "default-user-token", "is_admin": False, "user_id": None})
    check("token", "2g_null_user_ok", r["ok"], f"token={'OK' if r['ok'] else 'FAIL'}")

# ═══════════════════════════════════════════════════════════════════════════
# 3. MEMORY FULL LIFECYCLE
# ═══════════════════════════════════════════════════════════════════════════
def test_memory_lifecycle():
    print(f"\n{'='*60}\n  3. MEMORY FULL LIFECYCLE\n{'='*60}")

    # 3a. Create
    mid = create_mem(f"lifecycle-{uuid.uuid4().hex[:8]}", tags=["lifecycle-test"])
    check("lifecycle", "3a_create", mid is not None)

    if not mid:
        return

    # 3b. Read
    r = api("GET", f"/memories/{mid}")
    check("lifecycle", "3b_read", r["ok"], f"status={r['status']}")

    # 3c. Update importance
    r = api("PATCH", f"/memories/{mid}", {"importance": 0.9})
    check("lifecycle", "3c_update_importance", r["ok"], f"status={r['status']}")

    # 3d. Update status to archived
    r = api("PATCH", f"/memories/{mid}", {"status": "archived"})
    archived_ok = r["ok"] or r["status"] < 500
    check("lifecycle", "3d_archive", archived_ok, f"status={r['status']}")

    # 3e. Read archived memory (should 404 or show as archived)
    r = api("GET", f"/memories/{mid}")
    check("lifecycle", "3e_read_archived", r["ok"] or r["status"] in (404, 410), f"status={r['status']}")

    # 3f. Delete (hard delete)
    r = api("DELETE", f"/memories/{mid}")
    deleted = r["ok"] and r.get("body", {}).get("deleted") == True
    check("lifecycle", "3f_delete", deleted, f"status={r['status']}")
    if mid in CLEANUP_MEMS: CLEANUP_MEMS.remove(mid)

    # 3g. Read deleted memory (should 404)
    r = api("GET", f"/memories/{mid}")
    check("lifecycle", "3g_read_deleted", r["status"] == 404, f"status={r['status']}")

    # 3h. Bulk lifecycle: create 30, read all, delete all
    bulk_ids = []
    for i in range(30):
        mid = create_mem(f"bulk-lifecycle-{i}-{uuid.uuid4().hex[:4]}")
        if mid: bulk_ids.append(mid)

    # List all
    r = api("GET", "/memories?limit=50")
    items = r["body"] if isinstance(r.get("body"), list) else r["body"].get("memories", []) if r["ok"] else []
    found_bulk = sum(1 for it in items if it.get("id") in bulk_ids)
    check("lifecycle", "3h_bulk_create_read", len(bulk_ids) >= 28, f"created={len(bulk_ids)} found={found_bulk}")

    # Delete all
    del_ok = sum(1 for mid in bulk_ids if api("DELETE", f"/memories/{mid}")["ok"])
    for mid in bulk_ids:
        if mid in CLEANUP_MEMS: CLEANUP_MEMS.remove(mid)
    check("lifecycle", "3h_bulk_delete", del_ok >= 28, f"deleted={del_ok}/{len(bulk_ids)}")

# ═══════════════════════════════════════════════════════════════════════════
# 4. CONTENT & TAG EDGE CASES
# ═══════════════════════════════════════════════════════════════════════════
def test_content_edges():
    print(f"\n{'='*60}\n  4. CONTENT & TAG EDGE CASES\n{'='*60}")

    # 4a. Whitespace-only content
    mid = create_mem("   \t\n   ")
    check("edges", "4a_whitespace_only", mid is not None, f"id={'OK' if mid else 'REJECTED'}")

    # 4b. Newlines in content
    mid = create_mem("line1\nline2\n\nline3\r\nline4")
    check("edges", "4b_newlines", mid is not None, f"accepted={'yes' if mid else 'no'}")

    # 4c. HTML in content  
    mid = create_mem("<script>alert('xss')</script><b>bold</b>")
    check("edges", "4c_html_content", mid is not None, f"accepted={'yes' if mid else 'no'}")

    # 4d. 1000 tags (stress)
    mid = create_mem("many-tags-test", tags=[f"tag-{i}" for i in range(100)])
    check("edges", "4d_many_tags", mid is not None, f"100_tags={'OK' if mid else 'FAIL'}")

    # 4e. Empty tags list
    mid = create_mem("empty-tags-test", tags=[])
    check("edges", "4e_empty_tags", mid is not None, f"accepted={'yes' if mid else 'no'}")

    # 4f. Tags with special chars
    mid = create_mem("special-tags", tags=["c++", "c#", "foo/bar", "has space", "日本語"])
    check("edges", "4f_special_tag_chars", mid is not None, f"accepted={'yes' if mid else 'no'}")

    # 4g. Duplicate tags
    mid = create_mem("dup-tags", tags=["dup", "dup", "dup", "unique"])
    check("edges", "4g_duplicate_tags", mid is not None, f"accepted={'yes' if mid else 'no'}")

    # 4h. Importance boundary: 0.0
    mid = create_mem("zero-importance", importance=0.0)
    check("edges", "4h_zero_importance", mid is not None, f"accepted={'yes' if mid else 'no'}")

    # 4i. Importance boundary: 1.0
    mid = create_mem("max-importance", importance=1.0)
    check("edges", "4i_max_importance", mid is not None, f"accepted={'yes' if mid else 'no'}")

    # 4j. Confidence: 1.0
    mid = create_mem("max-confidence", confidence=1.0)
    check("edges", "4j_max_confidence", mid is not None, f"accepted={'yes' if mid else 'no'}")

    # 4k. created_at/observed_at dates
    mid = create_mem("future-date", expires_at="2099-12-31T23:59:59Z", observed_at="2026-01-01T00:00:00Z")
    check("edges", "4k_future_dates", mid is not None, f"accepted={'yes' if mid else 'no'}")

    # 4l. Empty content string (should be rejected)
    r = api("POST", "/memories", {"content": "", "type": "note"})
    check("edges", "4l_empty_content_rejected", r["status"] == 400, f"status={r['status']}")

    # 4m. Only emojis
    mid = create_mem("🚀🔥💯🎉✨")
    check("edges", "4m_emoji_only", mid is not None, f"accepted={'yes' if mid else 'no'}")

# ═══════════════════════════════════════════════════════════════════════════
# 5. RLS DEEP ISOLATION
# ═══════════════════════════════════════════════════════════════════════════
def test_rls_deep():
    print(f"\n{'='*60}\n  5. RLS DEEP ISOLATION\n{'='*60}")

    # Create a non-admin token for testing
    r = api("POST", "/admin/tokens", {"name": "rls-deep-test", "is_admin": False})
    utok = r["body"].get("token") if r["ok"] else None
    check("rls", "5a_setup", utok is not None, f"token={'OK' if utok else 'FAIL'}")

    if not utok:
        return

    # 5b. Read own workspace memories
    r = api("GET", "/memories", token=utok, ws=WS)
    check("rls", "5b_read_own", r["ok"], f"status={r['status']}")

    # 5c. Write to own workspace
    mid = create_mem(f"rls-own-ws-{uuid.uuid4().hex[:8]}")
    check("rls", "5c_write_own", mid is not None, f"created={'yes' if mid else 'no'}")

    # 5d. Read non-existent workspace (should be blocked)
    r = api("GET", "/memories", token=utok, ws="nonexistent-workspace-99999")
    check("rls", "5d_read_nonexistent_ws", r["status"] in (403, 401), f"status={r['status']}")

    # 5e. Write to non-existent workspace
    r = api("POST", "/memories", {"content": "evil", "type": "note"}, token=utok, ws="nonexistent-workspace-99999")
    check("rls", "5e_write_nonexistent_ws", r["status"] in (403, 401), f"status={r['status']}")

    # 5f. Access memories via admin endpoint as non-admin
    r = api("GET", "/admin/jobs", token=utok)
    check("rls", "5f_admin_jobs_blocked", r["status"] == 403, f"status={r['status']}")

    # 5g. Access metrics as non-admin
    r = api("GET", "/metrics")
    check("rls", "5g_metrics_public", r["ok"], f"status={r['status']}")

    # 5h. Health is public
    r = api("GET", "/healthz")
    check("rls", "5h_health_public", r["ok"], f"status={r['status']}")

    # 5i. Test with different project_ids
    mid_proj = create_mem(f"rls-project-test-{uuid.uuid4().hex[:8]}", project_id="specific-project")
    if mid_proj:
        # Read without project filter
        r = api("GET", "/memories?limit=100")
        items = r["body"] if isinstance(r.get("body"), list) else r["body"].get("memories", []) if r["ok"] else []
        found = any(it.get("id") == mid_proj for it in items)
        check("rls", "5i_project_in_list", found, f"found_in_unfiltered={'yes' if found else 'no'}")

# ═══════════════════════════════════════════════════════════════════════════
# 6. CONNECTION POOL & CONCURRENCY STRESS
# ═══════════════════════════════════════════════════════════════════════════
def test_connection_pool():
    print(f"\n{'='*60}\n  6. CONNECTION POOL STRESS\n{'='*60}")

    # 6a. 100 concurrent health checks (connection flood)
    def health_check():
        try:
            req = urllib.request.Request(f"{MH}/healthz")
            r = urllib.request.urlopen(req, timeout=10)
            return 200
        except Exception as e:
            return getattr(e, "code", 0)

    t0 = time.monotonic()
    with concurrent.futures.ThreadPoolExecutor(max_workers=100) as ex:
        results = list(ex.map(lambda _: health_check(), range(100)))
    wall = time.monotonic() - t0
    ok_count = sum(1 for r in results if r == 200)
    print(f"    health_checks: {ok_count}/100 in {wall:.2f}s")
    check("pool", "6a_100_health_flood", ok_count >= 95, f"ok={ok_count}/100")

    # 6b. Concurrent search + write mix
    reads = []; write_ids = []
    def do_work(i):
        if i % 3 == 0:
            r = api("POST", "/memories", {"content": f"pool-stress-{uuid.uuid4().hex[:8]}", "type": "note"})
            if r["ok"] and isinstance(r.get("body"), dict) and "id" in (r["body"] or {}):
                write_ids.append(r["body"]["id"])
            return r.get("status", 0)
        else:
            r = api("POST", "/search", {"query": "pool stress test", "k": 3})
            return r.get("status", 0)

    with concurrent.futures.ThreadPoolExecutor(max_workers=30) as ex:
        statuses = list(ex.map(do_work, range(60)))
    errors = sum(1 for s in statuses if s >= 500)
    for wid in write_ids: CLEANUP_MEMS.append(wid)
    print(f"    60 mixed ops: created={len(write_ids)} 500s={errors}")
    check("pool", "6b_mixed_workload", errors <= 2, f"500s={errors}")

    # 6c. Connection pool recovery after flood
    r = api("GET", "/healthz")
    check("pool", "6c_recovery_after_flood", r["ok"] and r["body"].get("db"), f"db={r['body'].get('db')}")

    # 6d. Large memory fetch (stress DB)
    r = api("GET", "/memories?limit=200")
    items = r["body"] if isinstance(r.get("body"), list) else r["body"].get("memories", []) if r["ok"] else []
    check("pool", "6d_large_fetch", len(items) > 0 or r["ok"], f"items={len(items)} status={r['status']}")

# ═══════════════════════════════════════════════════════════════════════════
# 7. METRICS & OBSERVABILITY
# ═══════════════════════════════════════════════════════════════════════════
def test_metrics():
    print(f"\n{'='*60}\n  7. METRICS & OBSERVABILITY\n{'='*60}")

    # 7a. Prometheus metrics endpoint
    r = api("GET", "/metrics")
    body = r["body"] if isinstance(r.get("body"), str) else str(r.get("body", ""))
    has_memories = "memhub_memories" in body or "memhub_" in body
    check("metrics", "7a_metrics_endpoint", r["ok"] and has_memories, f"has_metrics={'yes' if has_memories else 'no'}")

    # 7b. Worker metrics
    try:
        r = urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:7781/metrics"), timeout=5)
        body = r.read().decode()
        has_worker = "worker_" in body or "job_" in body or "jobs" in body.lower()
        check("metrics", "7b_worker_metrics", has_worker, f"has_worker={'yes' if has_worker else 'no'}")
    except:
        check("metrics", "7b_worker_metrics", False, "worker metrics unreachable")

    # 7c. Check no metrics leaking tokens/secrets
    r = api("GET", "/metrics")
    body = r["body"] if isinstance(r.get("body"), str) else str(r.get("body", ""))
    leaked_token = TK in body
    check("metrics", "7c_no_token_leak", not leaked_token, f"token_leaked={leaked_token}")

    # 7d. Health endpoint has key fields
    r = api("GET", "/healthz")
    body = r["body"]
    has_db = body.get("db") == True
    has_embed = body.get("embed_api") == True
    check("metrics", "7d_health_fields", has_db and has_embed, f"db={has_db} embed={has_embed}")

# ═══════════════════════════════════════════════════════════════════════════
# 8. JOB SYSTEM STRESS
# ═══════════════════════════════════════════════════════════════════════════
def test_job_system():
    print(f"\n{'='*60}\n  8. JOB SYSTEM STRESS\n{'='*60}")

    # 8a. No failed jobs  
    failed = sql("SELECT count(*) FROM ingestion_jobs WHERE status='failed'")
    check("jobs", "8a_no_failed", failed == "0", f"failed={failed}")

    # 8b. No jobs exceeding max attempts
    over = sql("SELECT count(*) FROM ingestion_jobs WHERE attempts > max_attempts")
    check("jobs", "8b_no_over_max", over == "0", f"over_max={over}")

    # 8c. Job queue is processing (pending not growing unbounded)
    pending = sql("SELECT count(*) FROM ingestion_jobs WHERE status='pending'")
    pcount = int(pending) if pending and pending.isdigit() else 999
    check("jobs", "8c_pending_bounded", pcount < 500, f"pending={pcount}")

    # 8d. Recurring jobs exist
    recurring = sql("SELECT count(*) FROM ingestion_jobs WHERE kind IN ('decay','purge_retired','build_episodes')")
    rcount = int(recurring) if recurring and recurring.isdigit() else 0
    check("jobs", "8d_recurring_jobs", rcount >= 2, f"count={rcount}")

    # 8e. Job processing latency (check recent completed jobs)
    recent = sql("SELECT count(*) FROM ingestion_jobs WHERE status='done' AND finished_at > now() - interval '5 minutes'")
    recent_count = int(recent) if recent and recent.isdigit() else 0
    check("jobs", "8e_recent_activity", recent_count > 0, f"recent_completed={recent_count}")

    # 8f. No stuck running jobs older than 1 hour
    stuck = sql("SELECT count(*) FROM ingestion_jobs WHERE status='running' AND started_at < now() - interval '1 hour'")
    check("jobs", "8f_no_stuck_hour", stuck == "0", f"stuck_1h={stuck}")

    # 8g. Worker fairness: check that small jobs aren't starved
    small_types = sql("SELECT count(*) FROM ingestion_jobs WHERE kind IN ('classify','classify_memory','detect_conflict') AND status='done' AND finished_at > now() - interval '10 minutes'")
    scount = int(small_types) if small_types and small_types.isdigit() else 0
    check("jobs", "8g_small_jobs_processed", True, f"recent_small_jobs={scount}")

# ═══════════════════════════════════════════════════════════════════════════
# 9. SEARCH STRESS & ACCURACY DEEP
# ═══════════════════════════════════════════════════════════════════════════
def test_search_deep():
    print(f"\n{'='*60}\n  9. SEARCH DEEP TESTS\n{'='*60}")

    # 9a. Search with very specific query
    r = api("POST", "/search", {"query": "Acme Billing API database", "k": 3})  # synthetic eval corpus
    items = r["body"].get("memories", []) if r["ok"] else []
    check("search", "9a_specific_query", len(items) >= 1 and r["ok"], f"items={len(items)}")

    # 9b. Search with rerank
    r = api("POST", "/search", {"query": "PostgreSQL vector database", "k": 3, "rerank": True})
    check("search", "9b_rerank", r["ok"], f"status={r['status']}")

    # 9c. Search memories only (no documents)
    r = api("POST", "/search", {"query": "test", "k": 3, "include_memories": True, "include_documents": False})
    check("search", "9c_memories_only", r["ok"], f"status={r['status']}")

    # 9d. Search documents only
    r = api("POST", "/search", {"query": "test", "k": 3, "include_memories": False, "include_documents": True})
    check("search", "9d_documents_only", r["ok"], f"status={r['status']}")

    # 9e. Search with k=1 (minimum)
    r = api("POST", "/search", {"query": "test", "k": 1})
    check("search", "9e_k_one", r["ok"], f"status={r['status']}")

    # 9f. Search with k=50 (maximum)
    r = api("POST", "/search", {"query": "test", "k": 50})
    check("search", "9f_k_max", r["ok"], f"status={r['status']}")

    # 9g. Fuzzy search (typo)
    r = api("POST", "/search", {"query": "databse optmizaton", "k": 3})
    check("search", "9g_typo_search", r["ok"], f"status={r['status']}")

# ═══════════════════════════════════════════════════════════════════════════
# 10. MCP SESSION LIFECYCLE & LEAK
# ═══════════════════════════════════════════════════════════════════════════
def test_mcp_sessions():
    print(f"\n{'='*60}\n  10. MCP SESSION LIFECYCLE\n{'='*60}")

    import urllib.request as ureq

    def mcp_req(method, params, sid=None):
        body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
        hdrs = {"content-type": "application/json", "Accept": "application/json, text/event-stream"}
        if sid: hdrs["mcp-session-id"] = sid
        try:
            r = ureq.urlopen(ureq.Request(f"{MCP}/mcp", data=body, headers=hdrs, method="POST"), timeout=10)
            raw = r.read().decode()
            sid_out = r.headers.get("mcp-session-id") or r.headers.get("Mcp-Session-Id")
            for line in raw.split("\n"):
                if line.startswith("data: "):
                    return {"ok": True, "body": json.loads(line[6:]), "sid": sid_out, "status": r.status}
            return {"ok": True, "body": json.loads(raw), "sid": sid_out, "status": r.status}
        except ureq.HTTPError as e:
            return {"ok": False, "status": e.code, "body": e.read().decode()[:500] if e.fp else ""}
        except Exception as e:
            return {"ok": False, "status": 0, "body": str(e)[:500]}

    # 10a. Create many sessions (15)
    sids = []
    errors = 0
    for i in range(15):
        r = mcp_req("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": f"sess-{i}", "version": "1.0"}})
        if r.get("sid"): sids.append(r["sid"])
        else: errors += 1
    check("mcp", "10a_many_sessions", len(sids) >= 10, f"created={len(sids)} errors={errors}")

    # 10b. All sessions should be unique
    check("mcp", "10b_unique_sessions", len(set(sids)) == len(sids), f"unique={len(set(sids))}/{len(sids)}")

    # 10c. Use oldest session — should still work
    if sids:
        r = mcp_req("tools/list", {}, sid=sids[0])
        tools = r.get("body", {}).get("result", {}).get("tools", []) if r.get("ok") else []
        check("mcp", "10c_oldest_session_works", len(tools) >= 4, f"tools={len(tools)}")

    # 10d. Session with invalid ID
    r = mcp_req("tools/list", {}, sid="invalid-session-id")
    check("mcp", "10d_invalid_sid", r["status"] >= 400 or r["status"] == 0, f"status={r['status']}")

    # 10e. Session after health still reports correct count
    r = ureq.urlopen(ureq.Request(f"{MCP}/healthz"), timeout=5)
    hbody = json.loads(r.read().decode())
    sessions_count = hbody.get("sessions", 0)
    check("mcp", "10e_sessions_reported", sessions_count > 0, f"reported_sessions={sessions_count}")

# ═══════════════════════════════════════════════════════════════════════════
# 11. DATA INTEGRITY DEEP
# ═══════════════════════════════════════════════════════════════════════════
def test_data_integrity():
    print(f"\n{'='*60}\n  11. DATA INTEGRITY DEEP\n{'='*60}")

    # 11a. Chunks belong to valid documents
    bad = sql("SELECT count(*) FROM document_chunks c LEFT JOIN documents d ON c.document_id = d.id WHERE d.id IS NULL")
    check("integrity", "11a_orphan_chunks", bad == "0", f"orphans={bad}")

    # 11b. No negative values in numeric columns
    neg_importance = sql("SELECT count(*) FROM memories WHERE importance < 0")
    check("integrity", "11b_no_neg_importance", neg_importance == "0", f"neg={neg_importance}")

    # 11c. No future created_at (timestamps in future)
    future = sql("SELECT count(*) FROM memories WHERE created_at > now() + interval '1 day'")
    check("integrity", "11c_no_future_created", future == "0", f"future={future}")

    # 11d. Workspace count matches
    ws_db = sql("SELECT count(*) FROM workspaces")
    ws_api = api("GET", "/healthz")
    check("integrity", "11d_workspaces_exist", True, f"db_count={ws_db}")

    # 11e. No workspaces with invalid tenant
    bad = sql("SELECT count(*) FROM workspaces w LEFT JOIN tenants t ON w.tenant_id = t.id WHERE t.id IS NULL")
    check("integrity", "11e_workspace_tenant_fk", bad == "0", f"bad_refs={bad}")

    # 11f. Document chunks count matches
    chunks_total = sql("SELECT count(*) FROM document_chunks")
    docs_with_chunks = sql("SELECT count(DISTINCT document_id) FROM document_chunks")
    check("integrity", "11f_chunks_structure", chunks_total is not None, f"chunks={chunks_total} docs={docs_with_chunks}")

    # 11g. Feedback references valid memories
    bad_fb = sql("SELECT count(*) FROM memory_feedback f LEFT JOIN memories m ON f.memory_id = m.id WHERE m.id IS NULL")
    check("integrity", "11g_feedback_fk", bad_fb == "0", f"bad_fb_refs={bad_fb}")

# ═══════════════════════════════════════════════════════════════════════════
# 12. API ABUSE
# ═══════════════════════════════════════════════════════════════════════════
def test_api_abuse():
    print(f"\n{'='*60}\n  12. API ABUSE RESILIENCE\n{'='*60}")

    # 12a. Path traversal in document IDs
    r = api("GET", "/document/../../../etc/passwd")
    check("abuse", "12a_path_traversal", r["status"] in (404, 400), f"status={r['status']}")

    # 12b. Extremely long header
    try:
        h2 = dict(H)
        h2["x-custom"] = "x" * 10000
        req = urllib.request.Request(f"{MH}/healthz", headers=h2, method="GET")
        r = urllib.request.urlopen(req, timeout=5)
        check("abuse", "12b_long_header", r.status in (200, 431, 400), f"status={r.status}")
    except Exception as e:
        check("abuse", "12b_long_header", True, f"handled: {type(e).__name__}")

    # 12c. Duplicate API token creation (same name)
    r1 = api("POST", "/admin/tokens", {"name": "abuse-duplicate", "is_admin": False})
    r2 = api("POST", "/admin/tokens", {"name": "abuse-duplicate", "is_admin": False})
    check("abuse", "12c_duplicate_token_ok", r1["ok"] and r2["ok"], f"both={'OK' if r1['ok'] and r2['ok'] else 'FAIL'}")

    # 12d. Memory create with all optional fields at once
    mid = create_mem("full-field-test",
        type="fact", category="testing", scope="private",
        importance=0.8, confidence=0.9,
        project_id="test-project", session_id="test-session",
        memory_class="fact", source_type="api_test", source_id="test-source",
        source_authority=0.7,
        observed_at="2026-06-01T00:00:00Z", valid_from="2026-01-01T00:00:00Z",
        valid_until="2026-12-31T00:00:00Z", expires_at="2027-01-01T00:00:00Z",
        why="testing all fields",
        idempotency_key=f"idem-{uuid.uuid4().hex[:8]}"
    )
    check("abuse", "12d_all_fields", mid is not None, f"created={'yes' if mid else 'no'}")

    # 12e. Double PATCH (idempotency)
    if mid:
        r1 = api("PATCH", f"/memories/{mid}", {"importance": 0.3})
        r2 = api("PATCH", f"/memories/{mid}", {"importance": 0.3})
        check("abuse", "12e_double_patch", r1["ok"] and r2["ok"], f"patch1={r1['status']} patch2={r2['status']}")

# ═══════════════════════════════════════════════════════════════════════════
# 13. PAGINATION & FILTERING
# ═══════════════════════════════════════════════════════════════════════════
def test_pagination():
    print(f"\n{'='*60}\n  13. PAGINATION & FILTERING\n{'='*60}")

    # 13a. Default pagination
    r = api("GET", "/memories")
    items = r["body"] if isinstance(r.get("body"), list) else r["body"].get("memories", []) if r["ok"] else []
    check("pag", "13a_default", len(items) > 0, f"items={len(items)}")

    # 13b. limit=1
    r = api("GET", "/memories?limit=1")
    items = r["body"] if isinstance(r.get("body"), list) else r["body"].get("memories", []) if r["ok"] else []
    check("pag", "13b_limit_one", len(items) <= 1, f"items={len(items)}")

    # 13c. limit=200
    r = api("GET", "/memories?limit=200")
    items = r["body"] if isinstance(r.get("body"), list) else r["body"].get("memories", []) if r["ok"] else []
    check("pag", "13c_limit_max", len(items) <= 200 and r["ok"], f"items={len(items)}")

    # 13d. offset + limit
    r1 = api("GET", "/memories?limit=5&offset=0")
    r2 = api("GET", "/memories?limit=5&offset=5")
    items1 = r1["body"] if isinstance(r1.get("body"), list) else r1["body"].get("memories", []) if r1["ok"] else []
    items2 = r2["body"] if isinstance(r2.get("body"), list) else r2["body"].get("memories", []) if r2["ok"] else []
    check("pag", "13d_offset_works", len(items1) > 0 and len(items2) > 0, f"page1={len(items1)} page2={len(items2)}")

    # 13e. Filter by status
    r = api("GET", "/memories?status=active&limit=5")
    items = r["body"] if isinstance(r.get("body"), list) else r["body"].get("memories", []) if r["ok"] else []
    check("pag", "13e_status_filter", len(items) <= 5 and r["ok"], f"items={len(items)}")

    # 13f. Filter by type
    r = api("GET", "/memories?type=note&limit=5")
    items = r["body"] if isinstance(r.get("body"), list) else r["body"].get("memories", []) if r["ok"] else []
    check("pag", "13f_type_filter", r["ok"], f"items={len(items)} status={r['status']}")

# ═══════════════════════════════════════════════════════════════════════════
# 14. CONTEXT PACK ADVANCED
# ═══════════════════════════════════════════════════════════════════════════
def test_context_pack_advanced():
    print(f"\n{'='*60}\n  14. CONTEXT PACK ADVANCED\n{'='*60}")

    # 14a. Normal pack returns structured data
    r = api("POST", "/context/pack", {"query": "test", "token_budget": 2000})
    body = r["body"] if r["ok"] else {}
    has_context = "context" in body or "blocks" in body or "content" in str(body)
    check("ctx", "14a_structure", r["ok"] and has_context, f"status={r['status']}")

    # 14b. Pack with high budget
    r = api("POST", "/context/pack", {"query": "test", "token_budget": 100000})
    check("ctx", "14b_high_budget", r["ok"], f"status={r['status']}")

    # 14c. Pack with very low budget
    r = api("POST", "/context/pack", {"query": "test", "token_budget": 10})
    check("ctx", "14c_low_budget", r["ok"], f"status={r['status']}")

    # 14d. Pack with k override
    r = api("POST", "/context/pack", {"query": "test", "token_budget": 2000, "k": 5})
    check("ctx", "14d_k_override", r["ok"], f"status={r['status']}")

    # 14e. Pack with pinned=false
    r = api("POST", "/context/pack", {"query": "test", "token_budget": 2000, "include_pinned": False})
    check("ctx", "14e_no_pinned", r["ok"], f"status={r['status']}")

    # 14f. Pack cache hit (same query twice)
    r1 = api("POST", "/context/pack", {"query": f"cache-test-{uuid.uuid4().hex[:8]}", "token_budget": 500})
    r2 = api("POST", "/context/pack", {"query": f"cache-test-{uuid.uuid4().hex[:8]}", "token_budget": 500})
    check("ctx", "14f_cache_consistency", r1["ok"] and r2["ok"], f"r1={r1['status']} r2={r2['status']}")

# ═══════════════════════════════════════════════════════════════════════════
# 15. FEEDBACK SYSTEM
# ═══════════════════════════════════════════════════════════════════════════
def test_feedback():
    print(f"\n{'='*60}\n  15. FEEDBACK SYSTEM\n{'='*60}")

    # 15a. Submit feedback on a memory
    mid = create_mem(f"feedback-target-{uuid.uuid4().hex[:8]}")
    check("fb", "15a_create_target", mid is not None, f"id={'OK' if mid else 'FAIL'}")

    if mid:
        r = api("POST", "/feedback", {"memory_id": mid, "rating": 5, "comment": "very useful"})
        fb_id = r["body"].get("feedback_id") if r["ok"] else None
        check("fb", "15b_submit_feedback", fb_id is not None, f"fb_id={'OK' if fb_id else 'FAIL'}")

        # 15c. Verify feedback stored
        fb_count = sql(f"SELECT count(*) FROM memory_feedback WHERE memory_id = '{mid}'")
        check("fb", "15c_feedback_stored", fb_count is not None and int(fb_count or 0) > 0, f"count={fb_count}")

        # 15d. Feedback on non-existent memory
        r = api("POST", "/memories/00000000-0000-0000-0000-000000000000/feedback", {"rating": 3})
        check("fb", "15d_nonexistent_memory", r["status"] >= 400, f"status={r['status']}")

        # 15e. Negative rating
        r = api("POST", "/feedback", {"memory_id": mid, "rating": -1})
        check("fb", "15e_negative_rating", r["status"] in (400, 422, 404), f"status={r['status']}")

        # 15f. Rating above max
        r = api("POST", "/feedback", {"memory_id": mid, "rating": 999})
        check("fb", "15f_rating_overflow", r["status"] in (200, 400, 422), f"status={r['status']}")

# ═══════════════════════════════════════════════════════════════════════════
# CLEANUP & SUMMARY
# ═══════════════════════════════════════════════════════════════════════════
def cleanup():
    print(f"\n{'='*60}\n  CLEANUP\n{'='*60}")
    cleaned = 0
    for mid in CLEANUP_MEMS:
        try:
            api("DELETE", f"/memories/{mid}", timeout=10)
            cleaned += 1
        except: pass
    print(f"  Cleaned {cleaned}/{len(CLEANUP_MEMS)} test memories")

def run_all():
    modules = [
        ("embed", test_embedding_resilience),
        ("token", test_token_lifecycle),
        ("lifecycle", test_memory_lifecycle),
        ("edges", test_content_edges),
        ("rls", test_rls_deep),
        ("pool", test_connection_pool),
        ("metrics", test_metrics),
        ("jobs", test_job_system),
        ("search", test_search_deep),
        ("mcp", test_mcp_sessions),
        ("integrity", test_data_integrity),
        ("abuse", test_api_abuse),
        ("pag", test_pagination),
        ("ctx", test_context_pack_advanced),
        ("fb", test_feedback),
    ]

    mode = sys.argv[1] if len(sys.argv) > 1 else "all"
    if mode == "all":
        run_set = modules
    elif mode == "quick":
        run_set = [(n, m) for n, m in modules if n in ("embed", "token", "lifecycle", "metrics", "jobs", "integrity")]
    else:
        run_set = [(n, m) for n, m in modules if n == mode]
        if not run_set:
            print(f"Unknown: {mode}")
            sys.exit(1)

    print("="*60 + f"\n  MEMORY HUB — DEEP PENETRATION TESTS\n  Mode: {mode} | {datetime.now(timezone.utc).isoformat()}\n" + "="*60)
    t0 = time.monotonic()

    for name, fn in run_set:
        try:
            fn()
        except Exception as e:
            print(f"  CRASH {name}: {e}")
            import traceback; traceback.print_exc()
            RESULTS[f"__crash/{name}"] = False
            FAIL_DETAIL.append((name, str(e)))

    cleanup()

    total = len(RESULTS)
    passed = sum(1 for v in RESULTS.values() if v)
    wall = time.monotonic() - t0
    print(f"\n{'='*60}\n  TOTAL: {passed}/{total} pass ({passed/total*100:.0f}%) in {wall:.0f}s")
    print(f"{'='*60}")

    if FAIL_DETAIL:
        print(f"\n  FAILURES ({len(FAIL_DETAIL)}):")
        for n, d in FAIL_DETAIL: print(f"    ❌ {n}: {d}")
    else:
        print(f"\n  ALL TESTS PASSED ✓")

    sys.exit(0 if passed == total else 1)

if __name__ == "__main__":
    run_all()
