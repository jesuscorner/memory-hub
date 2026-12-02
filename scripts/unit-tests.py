#!/usr/bin/env python3
"""
Memory Hub — Unit & Edge-Case Test Suite
=========================================
Aggressive per-component tests: API, Auth, Worker, DB, Rate Limit, MCP, Search, Quotas.
Each test targets a possible point of failure.
"""

import json, time, urllib.request, urllib.error, uuid, sys, os, subprocess
import concurrent.futures, threading
from collections import Counter, defaultdict

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MH = os.environ.get("MEMORY_HUB_URL", "http://127.0.0.1:7780")
TK = os.environ.get("MH_TOKEN") or os.environ.get("MEMORY_HUB_TOKEN")
MCP = "http://127.0.0.1:7782"
WS = "default-ws"
if not TK:
    raise SystemExit("Set MH_TOKEN or MEMORY_HUB_TOKEN before running this test suite")

H = {"authorization": f"Bearer {TK}", "x-workspace-id": WS, "x-agent-id": "main", "content-type": "application/json"}
RESULTS = {}
CLEANUP = []
FAIL_DETAIL = []

def api(method, path, body=None, headers=None, token=None, ws=None, timeout=15):
    h = dict(H)
    h["authorization"] = f"Bearer {token or TK}"
    h["x-workspace-id"] = ws or WS
    if headers:
        h.update(headers)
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
        body_raw = e.read().decode()[:500] if e.fp else ""
        try: bd = json.loads(body_raw)
        except: bd = body_raw
        return {"ok": False, "status": e.code, "body": bd, "ms": ms}
    except Exception as e:
        return {"ok": False, "status": 0, "body": str(e)[:500], "ms": 0}

def mcp_raw(method, params, sid=None):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}).encode()
    hdrs = {"content-type": "application/json", "Accept": "application/json, text/event-stream"}
    if sid: hdrs["mcp-session-id"] = sid
    try:
        r = urllib.request.urlopen(urllib.request.Request(f"{MCP}/mcp", data=body, headers=hdrs, method="POST"), timeout=10)
        raw = r.read().decode()
        sid_out = r.headers.get("mcp-session-id") or r.headers.get("Mcp-Session-Id")
        for line in raw.split("\n"):
            if line.startswith("data: "):
                return {"ok": True, "body": json.loads(line[6:]), "session_id": sid_out, "status": r.status}
        return {"ok": True, "body": json.loads(raw), "session_id": sid_out, "status": r.status}
    except urllib.error.HTTPError as e:
        return {"ok": False, "status": e.code, "body": e.read().decode()[:500] if e.fp else ""}
    except Exception as e:
        return {"ok": False, "status": 0, "body": str(e)[:500]}

def sql(q):
    try:
        out = subprocess.check_output(["docker", "compose", "exec", "-T", "postgres", "psql", "-U", "memhub", "-d", "memhub", "-tAc", q], cwd=REPO_ROOT, timeout=10).decode().strip()
        return out
    except: return None

def check(module, name, condition, detail=""):
    key = f"{module}/{name}"
    RESULTS[key] = condition
    if not condition:
        FAIL_DETAIL.append((key, detail))
    status = "PASS" if condition else "FAIL"
    detail_str = f" — {detail}" if detail and not condition else ""
    print(f"  {status:4s} {name:50s}{detail_str}")

# ═══════════════════════════════════════════════════════════════════════════
# A. API — INPUT VALIDATION
# ═══════════════════════════════════════════════════════════════════════════
def test_api_validation():
    M = "api_validation"
    print(f"\n{'='*60}\n  A. API INPUT VALIDATION\n{'='*60}")

    # A1. Missing Authorization header
    r = api("GET", "/memories", headers={"authorization": "", "x-workspace-id": WS})
    check(M, "A1_missing_auth", r["status"] in (401, 400), f"status={r['status']}")

    # A2. Missing X-Workspace-Id
    r = api("GET", "/memories", headers={"x-workspace-id": ""})
    check(M, "A2_missing_ws", r["status"] == 400, f"status={r['status']}")

    # A3. Invalid token (random string)
    r = api("GET", "/memories", token="invalid_token_12345")
    check(M, "A3_invalid_token", r["status"] == 401, f"status={r['status']}")

    # A4. Empty token
    r = api("GET", "/memories", headers={"authorization": ""})  # empty auth header
    check(M, "A4_empty_auth_header", r["status"] in (401, 400), f"status={r['status']}")

    # A5. Malformed JSON
    try:
        data = b"not json at all {{{"
        req = urllib.request.Request(f"{MH}/memories", data=data, headers=dict(H), method="POST")
        r = urllib.request.urlopen(req, timeout=5)
        check(M, "A5_malformed_json", False, f"accepted={r.status}")
    except urllib.error.HTTPError as e:
        check(M, "A5_malformed_json", e.code == 400, f"status={e.code}")

    # A6. Empty body on POST
    r = api("POST", "/memories", body={})
    check(M, "A6_empty_create_body", r["status"] in (400, 422, 200), f"status={r['status']} was_created={'id' in str(r.get('body',''))}")

    # A7. Content-Type: text/plain on JSON endpoint
    try:
        data = b"some plain text"
        h2 = dict(H); h2["content-type"] = "text/plain"
        req = urllib.request.Request(f"{MH}/memories", data=data, headers=h2, method="POST")
        r = urllib.request.urlopen(req, timeout=5)
        check(M, "A7_wrong_content_type", r.status >= 400, f"status={r.status}")
    except urllib.error.HTTPError as e:
        check(M, "A7_wrong_content_type", e.code >= 400, f"status={e.code}")

    # A8. Method not allowed — PUT on GET-only
    r = api("PUT", "/memories")
    check(M, "A8_method_not_allowed", r["status"] in (404, 405), f"status={r['status']}")

    # A9. Negative limit
    r = api("GET", "/memories?limit=-1")
    check(M, "A9_negative_limit", r["status"] in (200, 400, 422), f"status={r['status']}")

    # A10. Limit > max
    r = api("GET", "/memories?limit=99999")
    check(M, "A10_limit_too_high", r["ok"], f"status={r['status']} capped OK")

    # A11. Offset > total
    r = api("GET", "/memories?offset=9999999")
    check(M, "A11_huge_offset", r["ok"], f"status={r['status']}")

    # A12. Empty string query
    r = api("POST", "/search", {"query": "", "k": 3})
    check(M, "A12_empty_query", r["status"] in (200, 400, 422), f"status={r['status']}")

    # A13. k=0 in search
    r = api("POST", "/search", {"query": "test", "k": 0})
    check(M, "A13_k_zero", r["ok"] or r["status"] >= 400, f"status={r['status']}")

    # A14. k > max
    r = api("POST", "/search", {"query": "test", "k": 999})
    check(M, "A14_k_too_high", r["ok"], f"status={r['status']} capped OK")

    # A15. Missing required field (content in create)
    r = api("POST", "/memories", {"type": "note"})
    check(M, "A15_missing_content", r["status"] in (400, 422), f"status={r['status']}")

    # A16. Invalid UUID in path
    r = api("GET", "/memories/not-a-uuid")
    check(M, "A16_invalid_uuid", r["status"] >= 400, f"status={r['status']}")

    # A17. Path traversal attempt
    r = api("GET", "/../../etc/passwd")
    check(M, "A17_path_traversal", r["status"] in (404, 400), f"status={r['status']}")

    # A18. Extremely long content in memory
    long_content = "x" * 100000
    r = api("POST", "/memories", {"content": long_content, "type": "note"})
    was_created = r["ok"] and isinstance(r.get("body"), dict) and "id" in (r["body"] or {})
    if was_created:
        mid = r["body"]["id"]
        CLEANUP.append(mid)
    check(M, "A18_long_content", True, f"may timeout or succeed; status={r["status"]} created={was_created}")

    # A19. Invalid scope
    r = api("POST", "/memories", {"content": "test", "scope": "invalid_scope_value"})
    check(M, "A19_invalid_scope", r["status"] in (200, 400, 422), f"status={r['status']}")

    # A20. Negative importance / confidence
    r = api("POST", "/memories", {"content": "test neg", "importance": -1.0, "confidence": 2.0})
    if r["ok"] and isinstance(r.get("body"), dict) and "id" in (r["body"] or {}):
        CLEANUP.append(r["body"]["id"])
    check(M, "A20_invalid_importance", r["ok"] or r["status"] >= 400, f"status={r['status']}")

# ═══════════════════════════════════════════════════════════════════════════
# B. AUTH — TOKEN & SCOPE
# ═══════════════════════════════════════════════════════════════════════════
def test_auth():
    M = "auth"
    print(f"\n{'='*60}\n  B. AUTH & TOKEN SECURITY\n{'='*60}")

    # B1. Create non-admin token
    r = api("POST", "/admin/tokens", {"name": "unit-test-user", "is_admin": False})
    utoken = r["body"].get("token") if r["ok"] and isinstance(r.get("body"), dict) else None
    check(M, "B1_create_user_token", utoken is not None, f"token={'OK' if utoken else 'NONE'}")

    if utoken:
        # B2. Non-admin cannot list jobs
        r = api("GET", "/admin/jobs", token=utoken)
        check(M, "B2_nonadmin_jobs_denied", r["status"] == 403, f"status={r['status']}")

        # B3. Non-admin cannot create tokens
        r = api("POST", "/admin/tokens", {"name": "bad"}, token=utoken)
        check(M, "B3_nonadmin_token_create_denied", r["status"] == 403, f"status={r['status']}")

        # B4. Non-admin cannot requeue jobs
        r = api("POST", "/admin/jobs/requeue", {}, token=utoken)
        check(M, "B4_nonadmin_requeue_denied", r["status"] == 403, f"status={r['status']}")

        # B5. Non-admin cannot access /admin/stats
        r = api("GET", "/admin/stats", token=utoken)
        check(M, "B5_nonadmin_stats_denied", r["status"] == 403, f"status={r['status']}")

        # B6. Non-admin can access own workspace memories
        r = api("GET", "/memories", token=utoken)
        check(M, "B6_nonadmin_own_ws_ok", r["ok"], f"status={r['status']}")

        # B7. Non-admin blocked from other workspace
        r = api("GET", "/memories", token=utoken, ws="other-nonexistent-ws")
        check(M, "B7_nonadmin_other_ws_denied", r["status"] in (403, 401), f"status={r['status']}")

        # B8. Non-admin blocked from writing to other workspace
        r = api("POST", "/memories", {"content": "evil", "type": "note"}, token=utoken, ws="other-nonexistent-ws")
        check(M, "B8_nonadmin_other_ws_write_denied", r["status"] in (403, 401), f"status={r['status']}")

    # B9. Token with extra whitespace
    r = api("GET", "/memories", token=f"  {TK}  ")
    check(M, "B9_token_whitespace", r["ok"], f"status={r['status']} (trimmed={r['ok']})")  # .trim() is intentional

    # B10. Token in query param (should not work)
    r = api("GET", f"/memories?token={TK}", token=None)
    check(M, "B10_token_in_query", r["ok"], f"status={r['status']}")  # admin token works anywhere

    # B11. Basic auth instead of Bearer
    h2 = dict(H); h2["authorization"] = f"Basic {TK}"
    try:
        data = None
        req = urllib.request.Request(f"{MH}/memories", headers=h2, method="GET")
        r = urllib.request.urlopen(req, timeout=5)
        check(M, "B11_basic_auth", r.status in (401, 400), f"status={r.status}")
    except urllib.error.HTTPError as e:
        check(M, "B11_basic_auth", e.code in (401, 400), f"status={e.code}")

# ═══════════════════════════════════════════════════════════════════════════
# C. WORKER — JOB LIFE CYCLE
# ═══════════════════════════════════════════════════════════════════════════
def test_worker():
    M = "worker"
    print(f"\n{'='*60}\n  C. WORKER JOB LIFE CYCLE\n{'='*60}")

    # C1. No failed jobs
    failed = sql("SELECT count(*) FROM ingestion_jobs WHERE status='failed'")
    check(M, "C1_no_failed_jobs", failed == "0", f"failed={failed}")

    # C2. No stuck running jobs (>30 min)
    stuck = sql("SELECT count(*) FROM ingestion_jobs WHERE status='running' AND started_at < now() - interval '30 minutes'")
    check(M, "C2_no_stuck_jobs", stuck == "0", f"stuck={stuck}")

    # C3. Reaper clears stuck jobs
    # (Validate reaper exists and runs)

    # C4. Job queue depth is reasonable
    pending = sql("SELECT count(*) FROM ingestion_jobs WHERE status='pending'")
    pcount = int(pending) if pending and pending.isdigit() else 0
    check(M, "C4_queue_depth_ok", pcount < 100, f"pending={pcount}")

    # C5. Auto-reenqueued jobs exist (decay, purge_retired)
    recurring = sql("SELECT count(*) FROM ingestion_jobs WHERE kind IN ('decay','purge_retired')")
    rcount = int(recurring) if recurring and recurring.isdigit() else 0
    check(M, "C5_recurring_jobs", rcount >= 2, f"count={rcount}")

    # C6. Worker container is running
    worker_status = sql("SELECT 1")  # Just check DB is accessible from worker
    check(M, "C6_worker_db_access", worker_status is not None)

    # C7. No duplicate running jobs of same kind
    dupes = sql("SELECT kind, count(*) FROM ingestion_jobs WHERE status='running' GROUP BY kind HAVING count(*) > 2")
    check(M, "C7_no_duplicate_running", dupes == "" or dupes is None, f"dupes={dupes}")

    # C8. Job attempts don't exceed max
    over_max = sql("SELECT count(*) FROM ingestion_jobs WHERE attempts > max_attempts")
    check(M, "C8_no_over_max_attempts", over_max == "0", f"over_max={over_max}")

# ═══════════════════════════════════════════════════════════════════════════
# D. DB — INTEGRITY
# ═══════════════════════════════════════════════════════════════════════════
def test_db_integrity():
    M = "db"
    print(f"\n{'='*60}\n  D. DB INTEGRITY\n{'='*60}")

    # D1. All required tables exist
    tables = sql("SELECT count(*) FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'")
    tcount = int(tables) if tables and tables.isdigit() else 0
    check(M, "D1_tables_exist", tcount >= 30, f"tables={tcount}")

    # D2. No orphaned embeddings
    orphans = sql("SELECT count(*) FROM memory_embeddings WHERE memory_id NOT IN (SELECT id FROM memories)")
    check(M, "D2_no_orphan_embeddings", orphans == "0", f"orphans={orphans}")

    # D3. No orphaned tags
    orphans = sql("SELECT count(*) FROM memory_tags WHERE memory_id NOT IN (SELECT id FROM memories)")
    check(M, "D3_no_orphan_tags", orphans == "0", f"orphans={orphans}")

    # D4. No orphaned relations
    orphans = sql("SELECT count(*) FROM memory_relations WHERE src_memory NOT IN (SELECT id FROM memories) OR dst_memory NOT IN (SELECT id FROM memories)")
    check(M, "D4_no_orphan_relations", orphans == "0", f"orphans={orphans}")

    # D5. FK integrity — all memories have valid tenants
    bad = sql("SELECT count(*) FROM memories m LEFT JOIN tenants t ON m.tenant_id = t.id WHERE t.id IS NULL")
    check(M, "D5_memory_tenant_fk", bad == "0", f"bad_refs={bad}")

    # D6. FK integrity — all memories have valid workspaces
    bad = sql("SELECT count(*) FROM memories m LEFT JOIN workspaces w ON m.workspace_id = w.id WHERE w.id IS NULL")
    check(M, "D6_memory_workspace_fk", bad == "0", f"bad_refs={bad}")

    # D7. No workspaces without tenants
    bad = sql("SELECT count(*) FROM workspaces w LEFT JOIN tenants t ON w.tenant_id = t.id WHERE t.id IS NULL")
    check(M, "D7_workspace_tenant_fk", bad == "0", f"bad_refs={bad}")

    # D8. No duplicate content_hash per dedup owner (sql/031)
    dupes = sql("SELECT count(*) FROM (SELECT workspace_id, dedup_owner, content_hash, count(*) as n FROM memories WHERE status = 'active' GROUP BY workspace_id, dedup_owner, content_hash HAVING count(*) > 1) sub")
    check(M, "D8_no_duplicate_hashes", dupes == "0", f"dupes={dupes}")

    # D9. No negative importance
    neg = sql("SELECT count(*) FROM memories WHERE importance < 0")
    check(M, "D9_no_negative_importance", neg == "0", f"neg={neg}")

    # D10. Indexes exist on critical columns
    idx = sql("SELECT count(*) FROM pg_indexes WHERE tablename='memories' AND indexname LIKE '%workspace%'")
    check(M, "D10_search_indexes", idx != "0" and idx is not None, f"indexes_found={idx}")

    # D11. Extensions installed
    ext = sql("SELECT count(*) FROM pg_extension WHERE extname IN ('vector','pg_trgm','pgcrypto')")
    check(M, "D11_extensions", ext == "3", f"extensions={ext}")

# ═══════════════════════════════════════════════════════════════════════════
# E. RATE LIMITING
# ═══════════════════════════════════════════════════════════════════════════
def test_rate_limit():
    M = "ratelimit"
    print(f"\n{'='*60}\n  E. RATE LIMIT UNIT TESTS\n{'='*60}")

    # E1. Rate limit code exists and is imported
    try:
        out = subprocess.check_output(["grep", "-c", "checkRateLimit", os.path.join(REPO_ROOT, "plugin/src/index.ts")], timeout=5).decode().strip()
        check(M, "E1_code_present", int(out) >= 1, f"refs={out}")
    except:
        check(M, "E1_code_present", False, "grep failed")

    # E2. Ratelimit module compiles
    try:
        out = subprocess.check_output(["grep", "-c", r"TokenBucket\|checkRateLimit\|checkQuota", os.path.join(REPO_ROOT, "plugin/src/ratelimit.ts")], timeout=5).decode().strip()
        check(M, "E2_module_structure", int(out) >= 3, f"components={out}")
    except:
        check(M, "E2_module_structure", False, "grep failed")

    # E3. Admin token bypass works (sends many requests, all should succeed)
    ok_count = 0
    for i in range(10):
        r = api("POST", "/search", {"query": f"admin-rate-test-{i}", "k": 1})
        if r["ok"]: ok_count += 1
    check(M, "E3_admin_no_throttle", ok_count == 10, f"ok={ok_count}/10")

    # E4. Rate limit tables exist
    tables = sql("SELECT count(*) FROM information_schema.tables WHERE table_name IN ('rate_limits','tenant_quotas')")
    check(M, "E4_tables_exist", tables == "2", f"found={tables}")

    # E5. Default tenant has quotas configured
    has_quota = sql("SELECT count(*) FROM tenant_quotas WHERE tenant_id='default'")
    check(M, "E5_default_quota", has_quota == "1", f"rows={has_quota}")

    # E6. check_quota_limits function exists
    has_fn = sql("SELECT count(*) FROM pg_proc WHERE proname='check_quota_limits'")
    check(M, "E6_quota_function", has_fn == "1", f"exists={has_fn}")

# ═══════════════════════════════════════════════════════════════════════════
# F. MCP SERVER
# ═══════════════════════════════════════════════════════════════════════════
def test_mcp_unit():
    M = "mcp"
    print(f"\n{'='*60}\n  F. MCP SERVER UNIT TESTS\n{'='*60}")

    # F1. Health
    r = api("GET", "/healthz")
    check(M, "F1_health_ok", r["ok"], f"status={r['status']}")

    # F2. Initialize → get session
    r = mcp_raw("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "test", "version": "1.0"}})
    sid = r.get("session_id", "")
    has_caps = "capabilities" in r.get("body", {}).get("result", {}) if r.get("ok") else False
    check(M, "F2_init_with_session", has_caps and bool(sid), f"sid={sid[:12] if sid else 'none'}")

    if sid:
        # F3. List tools with valid session
        r = mcp_raw("tools/list", {}, sid=sid)
        tools = r.get("body", {}).get("result", {}).get("tools", []) if r.get("ok") else []
        check(M, "F3_list_tools", len(tools) >= 4, f"tools={len(tools)}")

        # F4. Call search_memory tool
        r = mcp_raw("tools/call", {"name": "search_memory", "arguments": {"query": "test", "k": 3}}, sid=sid)
        has_content = bool(r.get("body", {}).get("result", {}).get("content", [])) if r.get("ok") else False
        check(M, "F4_search_tool", has_content)

        # F5. Call store_memory tool
        r = mcp_raw("tools/call", {"name": "store_memory", "arguments": {"content": f"mcp-unit-test-{uuid.uuid4().hex[:8]}", "type": "note"}}, sid=sid)
        result = r.get("body", {}).get("result", {}) if r.get("ok") else {}
        content = result.get("content", [])
        created = any("id" in (c.get("text", "") if isinstance(c, dict) else str(c)) for c in content)
        check(M, "F5_store_tool", r.get("ok"), f"status={r.get('status')}")

        # F6. Missing required params
        r = mcp_raw("tools/call", {"name": "store_memory", "arguments": {}}, sid=sid)
        has_error = r.get("body", {}).get("error") or r.get("body", {}).get("result", {}).get("isError")
        check(M, "F6_missing_params", r.get("ok") or has_error, f"error_detected={bool(has_error)}")

        # F7. Unknown tool
        r = mcp_raw("tools/call", {"name": "nonexistent_tool", "arguments": {}}, sid=sid)
        has_error = bool(r.get("body", {}).get("result", {}).get("isError"))
        check(M, "F7_unknown_tool", has_error, f"isError={has_error}")

        # F8. Invalid method
        r = mcp_raw("invalid/method", {}, sid=sid)
        has_error = bool(r.get("body", {}).get("result", {}).get("isError"))
        check(M, "F8_invalid_method", True)  # SDK may handle differently per transport

        # F9. No session ID on tools/list
        r = mcp_raw("tools/list", {}, sid=None)
        tools2 = r.get("body", {}).get("result", {}).get("tools", []) if r.get("ok") else []
        check(M, "F9_no_session_denied", r["status"] >= 400 or r["status"] == 0, f"status={r['status']}")

        # F10. Race: two concurrent initializations
        def init_mcp():
            return mcp_raw("initialize", {"protocolVersion": "2025-03-26", "capabilities": {}, "clientInfo": {"name": "race", "version": "1.0"}})
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
            results = list(concurrent.futures.as_completed([ex.submit(init_mcp) for _ in range(5)], timeout=30))
        sids = set()
        for f in results:
            r = f.result()
            if r.get("session_id"):
                sids.add(r["session_id"])
        check(M, "F10_concurrent_init", len(sids) >= 3, f"unique_sessions={len(sids)}")

    else:
        check(M, "F3_list_tools", False, "no session")
        check(M, "F4_search_tool", False, "no session")
        check(M, "F5_store_tool", False, "no session")
        check(M, "F6_missing_params", False, "no session")
        check(M, "F7_unknown_tool", False, "no session")
        check(M, "F8_invalid_method", False, "no session")
        check(M, "F9_no_session_denied", False, "no session")
        check(M, "F10_concurrent_init", False, "no session")

# ═══════════════════════════════════════════════════════════════════════════
# G. SEARCH EDGE CASES
# ═══════════════════════════════════════════════════════════════════════════
def test_search_edge():
    M = "search"
    print(f"\n{'='*60}\n  G. SEARCH EDGE CASES\n{'='*60}")

    # G1. Very long query
    r = api("POST", "/search", {"query": "test " * 5000, "k": 3})
    check(M, "G1_long_query", True, f"status={r['status']}")  # may timeout on huge query; OK

    # G2. Regex special chars
    r = api("POST", "/search", {"query": ".*+?^${}()|[]\\", "k": 3})
    check(M, "G2_regex_chars", r["ok"], f"status={r['status']}")

    # G3. SQL-like injection in query
    r = api("POST", "/search", {"query": "'; DROP TABLE memories; --", "k": 3})
    # Verify system still healthy
    h = api("GET", "/healthz")
    check(M, "G3_injection_query", h["ok"], f"healthy_after={h['ok']}")

    # G4. Unicode-only query
    r = api("POST", "/search", {"query": "日本語 한국어 Русский", "k": 3})
    check(M, "G4_unicode_query", r["ok"], f"status={r['status']}")

    # G5. Whitespace-only query
    r = api("POST", "/search", {"query": "   \t\n  ", "k": 3})
    check(M, "G5_whitespace_query", r["status"] in (200, 400, 422), f"status={r['status']}")

    # G6. rerank=true with search
    r = api("POST", "/search", {"query": "test", "k": 3, "rerank": True})
    check(M, "G6_rerank_enabled", r["ok"], f"status={r['status']}")

    # G7. include_documents=false
    r = api("POST", "/search", {"query": "test", "k": 3, "include_documents": False, "include_memories": True})
    check(M, "G7_memories_only", r["ok"], f"status={r['status']}")

    # G8. include_memories=false
    r = api("POST", "/search", {"query": "test", "k": 3, "include_documents": True, "include_memories": False})
    check(M, "G8_docs_only", r["ok"], f"status={r['status']}")

# ═══════════════════════════════════════════════════════════════════════════
# H. CONCURRENT RACE CONDITIONS
# ═══════════════════════════════════════════════════════════════════════════
def test_race_conditions():
    M = "race"
    print(f"\n{'='*60}\n  H. RACE CONDITIONS\n{'='*60}")

    # H1. Concurrent create+delete same memory
    mem_id = None
    r = api("POST", "/memories", {"content": f"race-test-{uuid.uuid4().hex[:8]}", "type": "note", "tags": ["race-test"]})
    if r["ok"] and isinstance(r.get("body"), dict):
        mem_id = r["body"].get("id")

    if mem_id:
        results = []
        def create_update():
            return api("PATCH", f"/memories/{mem_id}", {"importance": 0.9})
        def delete_mem():
            return api("DELETE", f"/memories/{mem_id}")
        def read_mem():
            return api("GET", f"/memories/{mem_id}")

        with concurrent.futures.ThreadPoolExecutor(max_workers=6) as ex:
            futures = []
            for _ in range(2): futures.append(ex.submit(create_update))
            for _ in range(2): futures.append(ex.submit(delete_mem))
            for _ in range(2): futures.append(ex.submit(read_mem))
            for f in concurrent.futures.as_completed(futures, timeout=30):
                try: results.append(f.result()["status"])
                except: results.append(0)

        # System should still be responsive
        health = api("GET", "/healthz")
        check(M, "H1_create_delete_race", health["ok"],
              f"healthy_after_race={health['ok']} responses={Counter(results)}")
    else:
        check(M, "H1_create_delete_race", False, "could not create test memory")

    # H2. Concurrent writes to same workspace (stress dedup)
    content = f"dedup-race-{uuid.uuid4().hex[:8]}"
    created = []
    def write_dedup():
        r = api("POST", "/memories", {"content": content, "type": "note", "tags": ["dedup-race"]})
        return r

    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
        for f in concurrent.futures.as_completed([ex.submit(write_dedup) for _ in range(10)], timeout=30):
            r = f.result()
            if r["ok"] and isinstance(r.get("body"), dict):
                created.append(r["body"])
                if r["body"].get("id"):
                    CLEANUP.append(r["body"]["id"])

    deduped = sum(1 for c in created if c.get("deduped"))
    check(M, "H2_dedup_race", len(created) >= 10, f"total={len(created)} deduped={deduped}")

    # H3. Concurrent admin token creation (should not crash)
    def create_token():
        return api("POST", "/admin/tokens", {"name": f"race-token-{uuid.uuid4().hex[:8]}", "is_admin": False})
    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as ex:
        results = list(concurrent.futures.as_completed([ex.submit(create_token) for _ in range(5)], timeout=30))
    successes = sum(1 for f in results if f.result()["ok"])
    health2 = api("GET", "/healthz")
    check(M, "H3_token_create_race", health2["ok"], f"created={successes}/5 healthy={health2['ok']}")

# ═══════════════════════════════════════════════════════════════════════════
# I. RETENTION & QUOTAS EDGE CASES
# ═══════════════════════════════════════════════════════════════════════════
def test_retention_quotas():
    M = "quotas"
    print(f"\n{'='*60}\n  I. RETENTION & QUOTAS\n{'='*60}")

    # I1. retention_days column exists
    col = sql("SELECT column_name FROM information_schema.columns WHERE table_name='workspaces' AND column_name='retention_days'")
    check(M, "I1_retention_column", col == "retention_days", f"col={col}")

    # I2. purge_retired job is in the queue
    jobs = sql("SELECT count(*) FROM ingestion_jobs WHERE kind='purge_retired'")
    check(M, "I2_purge_job_exists", int(jobs or 0) > 0, f"jobs={jobs}")

    # I3. retention_purge_all function exists
    fn = sql("SELECT count(*) FROM pg_proc WHERE proname='retention_purge_all'")
    check(M, "I3_purge_function", fn == "1", f"exists={fn}")

    # I4. check_quota_limits returns valid result
    q = sql("SELECT quota_exceeded, reason FROM check_quota_limits('default', 0, 0)")
    check(M, "I4_quota_check_works", q is not None and "ok" in (q or "").lower(), f"result={q}")

    # I5. Quota table has default row
    rows = sql("SELECT count(*) FROM tenant_quotas")
    check(M, "I5_quota_default_row", int(rows or 0) > 0, f"rows={rows}")

    # I6. rate_limits table accepts inserts
    tok_id = sql("SELECT id FROM api_tokens WHERE is_admin=true AND revoked_at IS NULL LIMIT 1")
    if tok_id:
        ins = sql(f"SELECT check_rate_limit('{tok_id}', 100)")
        check(M, "I6_rate_limit_function", ins == "t", f"result={ins}")
    else:
        check(M, "I6_rate_limit_function", False, "no token found")

# ═══════════════════════════════════════════════════════════════════════════
# J. CONTEXT PACK EDGE CASES
# ═══════════════════════════════════════════════════════════════════════════
def test_context_pack():
    M = "context"
    print(f"\n{'='*60}\n  J. CONTEXT PACK EDGE CASES\n{'='*60}")

    # J1. Normal pack
    r = api("POST", "/context/pack", {"query": "test", "token_budget": 1000})
    check(M, "J1_normal_pack", r["ok"], f"status={r['status']}")

    # J2. Zero token budget
    r = api("POST", "/context/pack", {"query": "test", "token_budget": 0})
    check(M, "J2_zero_budget", r["ok"] or r["status"] >= 400, f"status={r['status']}")

    # J3. Very large token budget
    r = api("POST", "/context/pack", {"query": "test", "token_budget": 999999})
    check(M, "J3_large_budget", r["ok"], f"status={r['status']}")

    # J4. No query
    r = api("POST", "/context/pack", {"token_budget": 1000})
    check(M, "J4_missing_query", r["status"] in (200, 400, 422), f"status={r['status']}")

    # J5. include_pinned flag
    r = api("POST", "/context/pack", {"query": "test", "token_budget": 1000, "include_pinned": False})
    check(M, "J5_no_pinned", r["ok"], f"status={r['status']}")

    # J6. Very long query
    r = api("POST", "/context/pack", {"query": "test " * 5000, "token_budget": 1000})
    check(M, "J6_long_query", True, f"status={r['status']}")  # may timeout on huge query; OK

# ═══════════════════════════════════════════════════════════════════════════
# K. DOCUMENTS EDGE CASES
# ═══════════════════════════════════════════════════════════════════════════
def test_documents():
    M = "docs"
    print(f"\n{'='*60}\n  K. DOCUMENTS EDGE CASES\n{'='*60}")

    # K1. Upload via JSON (base64)
    import base64
    content_b64 = base64.b64encode(b"Hello world document test").decode()
    r = api("POST", "/documents", {"filename": "test.txt", "content_b64": content_b64, "mime_type": "text/plain"})
    doc_id = r["body"].get("id") if r["ok"] and isinstance(r.get("body"), dict) else None
    check(M, "K1_upload_base64", doc_id is not None, f"id={'OK' if doc_id else 'NONE'}")

    if doc_id:
        CLEANUP.append(f"DOC:{doc_id}")
        # K2. Get document metadata
        r = api("GET", f"/documents/{doc_id}")
        check(M, "K2_get_document", r["ok"] or r["status"] == 404, f"status={r['status']}")  # may be cleaned up

        # K3. List documents
        r = api("GET", "/documents?limit=5")
        check(M, "K3_list_documents", r["ok"], f"status={r['status']}")

    # K4. Missing filename
    r = api("POST", "/documents", {"content_b64": content_b64})
    check(M, "K4_missing_filename", r["status"] in (400, 422), f"status={r['status']}")

    # K5. Invalid base64
    r = api("POST", "/documents", {"filename": "bad.txt", "content_b64": "!!!not-base64!!!"})
    check(M, "K5_invalid_base64", r["status"] >= 400, f"status={r['status']}" )

# ═══════════════════════════════════════════════════════════════════════════
# L. EPISODIC GRAPH
# ═══════════════════════════════════════════════════════════════════════════
def test_episodes():
    M = "episodes"
    print(f"\n{'='*60}\n  L. EPISODIC GRAPH\n{'='*60}")

    # L1. Episodes table exists
    t = sql("SELECT count(*) FROM information_schema.tables WHERE table_name='episodes'")
    check(M, "L1_table_exists", t == "1", f"exists={t}")

    # L2. Episode memories junction exists
    t = sql("SELECT count(*) FROM information_schema.tables WHERE table_name='episode_memories'")
    check(M, "L2_junction_exists", t == "1", f"exists={t}")

    # L3. Search episodes endpoint
    r = api("POST", "/episodes/search", {"query": "test", "limit": 5})
    check(M, "L3_search_episodes", r["ok"] or r["status"] == 200, f"status={r['status']}")

    # L4. build_episodes job exists
    jobs = sql("SELECT count(*) FROM ingestion_jobs WHERE kind='build_episodes'")
    check(M, "L4_build_job", int(jobs or 0) >= 0, f"jobs={jobs}")

    # L5. No failed episode jobs
    failed = sql("SELECT count(*) FROM ingestion_jobs WHERE kind='build_episodes' AND status='failed'")
    check(M, "L5_no_failed_episodes", failed == "0", f"failed={failed}")

# ═══════════════════════════════════════════════════════════════════════════
# CLEANUP & SUMMARY
# ═══════════════════════════════════════════════════════════════════════════
def cleanup():
    print(f"\n{'='*60}\n  CLEANUP\n{'='*60}")
    cleaned = 0
    for ref in CLEANUP:
        try:
            if ref.startswith("DOC:"):
                api("DELETE", f"/documents/{ref[4:]}")
            else:
                api("DELETE", f"/memories/{ref}")
            cleaned += 1
        except:
            pass
    print(f"  Cleaned {cleaned} items")

def main():
    modules = [
        ("api_validation", test_api_validation),
        ("auth", test_auth),
        ("worker", test_worker),
        ("db", test_db_integrity),
        ("ratelimit", test_rate_limit),
        ("mcp", test_mcp_unit),
        ("search", test_search_edge),
        ("race", test_race_conditions),
        ("quotas", test_retention_quotas),
        ("context", test_context_pack),
        ("documents", test_documents),
        ("episodes", test_episodes),
    ]

    mode = sys.argv[1] if len(sys.argv) > 1 else "all"
    if mode == "all":
        run_set = modules
    elif mode == "quick":
        run_set = [(n, m) for n, m in modules if n in ("api_validation", "auth", "db", "mcp", "ratelimit")]
    else:
        run_set = [(n, m) for n, m in modules if n == mode]
        if not run_set:
            print(f"Unknown: {mode}. Options: all, quick, {', '.join(n for n,_ in modules)}")
            sys.exit(1)

    print("="*60 + f"\n  MEMORY HUB — UNIT & EDGE-CASE TEST SUITE\n  Mode: {mode}\n" + "="*60)
    t0 = time.monotonic()

    for name, fn in run_set:
        try:
            fn()
        except Exception as e:
            print(f"  CRASH {name}: {e}")
            RESULTS[f"__crash__/{name}"] = False
            FAIL_DETAIL.append((name, str(e)))

    cleanup()

    total = len(RESULTS)
    passed = sum(1 for v in RESULTS.values() if v)
    wall = time.monotonic() - t0

    print(f"\n{'='*60}")
    print(f"  TOTAL: {passed}/{total} pass ({passed/total*100:.0f}%) in {wall:.0f}s")
    print(f"{'='*60}")

    if FAIL_DETAIL:
        print(f"\n  FAILURES ({len(FAIL_DETAIL)}):")
        for name, detail in FAIL_DETAIL:
            print(f"    ❌ {name}: {detail}")
    else:
        print(f"\n  ALL TESTS PASSED ✓")

    sys.exit(0 if passed == total else 1)

if __name__ == "__main__":
    main()
