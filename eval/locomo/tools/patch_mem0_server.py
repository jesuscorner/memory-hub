#!/usr/bin/env python3
"""Make the harness's mem0 wrapper (docker/mem0/main.py, written for an
unreleased mem0 branch) work with the released mem0ai and give mem0 the same
date information as every other system in the study:

1. search(): mem0ai 2.x rejects top-level user_id/agent_id/run_id and calls
   the result count `top_k`; pass them as filters / top_k.
2. Dates: mem0 OSS rejects `timestamp` ("Platform-only temporal parameter"),
   and the wrapper silently dropped it. The study client sends the session date
   as metadata {"session_ts": <epoch>}; search results then report it as
   `created_at`, exactly like the Memory Hub adapter does.
Idempotent; fails loudly if the wrapper changed.
"""
import sys

path = sys.argv[1]
src = open(path).read()
if "STUDY PATCH" in src:
    sys.exit(0)
old_search = '''    params: dict[str, Any] = {"limit": req.limit}
    if req.user_id:
        params["user_id"] = req.user_id
    if req.agent_id:
        params["agent_id"] = req.agent_id
    if req.run_id:
        params["run_id"] = req.run_id
    if req.filters:
        params["filters"] = req.filters
    if req.rerank:
        params["rerank"] = True

    try:
        result = mem.search(req.query, **params)
        return result'''
new_search = '''    # STUDY PATCH: mem0ai 2.x takes entity ids as filters and the count as top_k.
    filters: dict[str, Any] = dict(req.filters or {})
    for key in ("user_id", "agent_id", "run_id"):
        if getattr(req, key):
            filters[key] = getattr(req, key)
    params: dict[str, Any] = {"top_k": req.limit, "filters": filters}
    if req.rerank:
        params["rerank"] = True

    try:
        result = mem.search(req.query, **params)
        import datetime as _dt
        for item in (result.get("results", []) if isinstance(result, dict) else result):
            ts = (item.get("metadata") or {}).get("session_ts")
            if ts:
                item["created_at"] = _dt.datetime.fromtimestamp(int(ts), _dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
        return result'''
if old_search not in src:
    sys.exit("mem0 wrapper changed: search block not found")
src = src.replace(old_search, new_search)
open(path, "w").write(src)
