"""Memory backends for mem0's LoCoMo harness (mem0ai/memory-benchmarks).

Each class implements the subset of ``benchmarks.common.mem0_client.Mem0Client``
that ``benchmarks/locomo/run.py`` uses: ``add``, ``search``, ``delete_user``,
``close`` and the async context manager, plus ``flush(user_id)``, which
``run_study.py`` calls once a conversation is fully ingested (so that the wait
for asynchronous processing is never counted as search latency).

Search results use the harness format: ``{"memory", "score", "id", "created_at"}``.
``created_at`` must be the date of the event (the harness shows it to the
answerer and orders memories by it), which is what mem0 receives via its
``timestamp`` argument. Both backends here derive it from the LoCoMo session
date, never from the wall clock.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import math
import os
import re
import time
from datetime import datetime, timezone
from typing import Any

import aiohttp


def iso(ts: int | None) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S") if ts else ""


def human(ts: int | None) -> str:
    if not ts:
        return "unknown date"
    d = datetime.fromtimestamp(ts, tz=timezone.utc)
    return f"{d.strftime('%I:%M %p').lstrip('0').lower()} on {d.day} {d.strftime('%B')}, {d.year}"


def turn_line(ts: int | None, content: str) -> str:
    # content is already "Speaker: text" (harness format)
    return f"[{human(ts)}] {content}"


class _Http:
    def __init__(self, timeout: float = 120.0):
        self._session: aiohttp.ClientSession | None = None
        self._timeout = aiohttp.ClientTimeout(total=timeout)

    async def session(self) -> aiohttp.ClientSession:
        if self._session is None or self._session.closed:
            self._session = aiohttp.ClientSession(timeout=self._timeout, connector=aiohttp.TCPConnector(limit=64))
        return self._session

    async def close(self) -> None:
        if self._session and not self._session.closed:
            await self._session.close()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc: Any) -> None:
        await self.close()


class MemoryHubClient(_Http):
    """Memory Hub over its public HTTP API, used the way an agent would use it.

    * one workspace per LoCoMo conversation (``user_id``), created with the
      bootstrap admin token;
    * one Memory Hub conversation per LoCoMo session; each turn is appended as
      it arrives and the conversation is closed when the next session starts
      (closing enqueues summarisation and memory extraction in the worker);
    * ``mode="memories+transcript"`` additionally stores each session
      transcript as a text document, so search also covers raw chunks.
    """

    def __init__(self, host: str, admin_token: str, mode: str = "memories", poll_s: float = 3.0,
                 drain_timeout_s: float = 3600.0, k_max: int = 100):
        super().__init__()
        if mode not in ("memories", "memories+transcript"):
            raise ValueError(mode)
        self.host = host.rstrip("/")
        self.token = admin_token
        self.mode = mode
        self.poll_s = poll_s
        self.drain_timeout_s = drain_timeout_s
        self.k_max = k_max
        self.workspaces: set[str] = set()
        self.open_conv: dict[str, tuple[int | None, str, list[str]]] = {}  # ws -> (ts, conv_id, lines)
        self.mem_session: dict[str, int | None] = {}  # memory id -> session ts (cache)
        self.locks: dict[str, asyncio.Lock] = {}
        self.stats = {"memories_without_date": 0, "memories_seen": 0}
        self.failed_jobs: dict[str, int] = {}
        self.memory_counts: dict[str, int] = {}

    # Housekeeping kinds that run on a schedule and never "finish" for a workspace.
    PERIODIC = {"cluster_topics", "decay", "purge_retired", "detect_conflicts_batch",
                "synthesize_cluster", "build_episodes", "auto_link", "reembed", "sync_qdrant",
                "build_daily_summaries", "build_topic_summaries"}

    @staticmethod
    def ws_id(user_id: str) -> str:
        return re.sub(r"[^a-z0-9-]", "-", user_id.lower())[:60]

    async def _req(self, method: str, path: str, ws: str | None = None, json: Any = None,
                   params: dict | None = None, ok=(200, 201)) -> Any:
        s = await self.session()
        headers = {"Authorization": f"Bearer {self.token}"}
        if ws:
            headers["X-Workspace-Id"] = ws
        for attempt in range(5):
            try:
                async with s.request(method, f"{self.host}{path}", headers=headers, json=json, params=params) as r:
                    body = await r.json(content_type=None)
                    if r.status in ok:
                        return body
                    if r.status == 409 and path == "/admin/workspaces":
                        return body
                    if r.status < 500 and r.status != 429:
                        raise RuntimeError(f"{method} {path} -> {r.status}: {str(body)[:300]}")
            except (aiohttp.ClientError, asyncio.TimeoutError):
                pass
            await asyncio.sleep(2 * (attempt + 1))
        raise RuntimeError(f"{method} {path} failed after retries")

    async def _ensure_ws(self, ws: str) -> None:
        if ws in self.workspaces:
            return
        await self._req("POST", "/admin/workspaces", json={"id": ws, "name": f"LoCoMo {ws}", "owner_id": "system"})
        self.workspaces.add(ws)

    async def _close(self, ws: str) -> None:
        cur = self.open_conv.pop(ws, None)
        if not cur:
            return
        ts, conv_id, lines = cur
        await self._req("POST", f"/conversations/{conv_id}/close", ws=ws)
        if self.mode == "memories+transcript" and lines:
            text = "\n".join(lines) + "\n"
            await self._req("POST", "/documents", ws=ws, json={
                "filename": f"session-{ts}.txt", "mime_type": "text/plain", "scope": "workspace",
                "content_b64": base64.b64encode(text.encode()).decode(),
            })

    async def add(self, messages: list[dict[str, str]], user_id: str, observation_date: str | None = None,
                  timestamp: int | None = None, custom_instructions: str | None = None,
                  metadata: dict | None = None) -> dict | None:
        ws = self.ws_id(user_id)
        lock = self.locks.setdefault(ws, asyncio.Lock())
        async with lock:
            await self._ensure_ws(ws)
            cur = self.open_conv.get(ws)
            if cur is None or cur[0] != timestamp:
                await self._close(ws)
                conv = await self._req("POST", "/conversations", ws=ws, json={
                    "title": f"LoCoMo session {human(timestamp)}", "session_id": f"s{timestamp}"})
                cur = (timestamp, conv["id"], [])
                self.open_conv[ws] = cur
            for m in messages:
                line = turn_line(timestamp, m["content"])
                event = hashlib.sha256(f"{timestamp}|{len(cur[2])}|{line}".encode()).hexdigest()[:32]
                await self._req("POST", f"/conversations/{cur[1]}/turns", ws=ws, json={
                    "role": "user" if m.get("role") == "user" else "assistant", "content": line, "event_id": event})
                cur[2].append(line)
        return {"results": []}

    async def flush(self, user_id: str) -> None:
        """Close the last session and wait until the worker queue is empty."""
        ws = self.ws_id(user_id)
        async with self.locks.setdefault(ws, asyncio.Lock()):
            await self._close(ws)
        deadline = time.monotonic() + self.drain_timeout_s
        quiet = 0
        while time.monotonic() < deadline:
            stats = await self._req("GET", "/admin/jobs/stats", ws=ws)
            busy = failed = 0
            for row in stats.get("by_kind_status", []):
                if row.get("status") in ("pending", "running") and row.get("kind") not in self.PERIODIC:
                    busy += int(row.get("n") or 0)
                elif row.get("status") == "failed":
                    failed += int(row.get("n") or 0)
            self.failed_jobs[ws] = failed
            quiet = quiet + 1 if busy == 0 else 0
            if quiet >= 2:  # two consecutive empty polls: follow-up jobs had a chance to appear
                await self._prefetch_dates(ws)
                return
            await asyncio.sleep(self.poll_s)
        raise TimeoutError(f"worker queue not drained for {ws}")

    async def _prefetch_dates(self, ws: str) -> None:
        """Load every memory's session date once, so that measured search
        latency is the /search call alone (no per-result lookups)."""
        offset = 0
        while True:
            page = await self._req("GET", "/memories", ws=ws, params={"limit": 500, "offset": offset})
            rows = page.get("results", [])
            for m in rows:
                sid = m.get("session_id") or ""
                self.mem_session[m["id"]] = int(sid[1:]) if re.fullmatch(r"s\d+", sid) else None
            offset += len(rows)
            if not rows or offset >= int(page.get("total") or 0):
                break
        self.memory_counts[ws] = offset
        print(f"[memoryhub] {ws}: {offset} memories, {self.failed_jobs.get(ws, 0)} failed jobs", flush=True)

    async def _session_ts(self, ws: str, memory_id: str) -> int | None:
        if memory_id not in self.mem_session:
            m = await self._req("GET", f"/memories/{memory_id}", ws=ws, ok=(200, 404))
            sid = (m or {}).get("session_id") or ""
            self.mem_session[memory_id] = int(sid[1:]) if re.fullmatch(r"s\d+", sid) else None
        return self.mem_session[memory_id]

    async def search(self, query: str, user_id: str, top_k: int = 100, rerank: bool = False,
                     score_debug: bool = False) -> list[dict]:
        ws = self.ws_id(user_id)
        k = min(top_k, self.k_max)
        body = {"query": query, "k": k, "include_memories": True,
                "include_documents": self.mode == "memories+transcript", "rerank": False}
        data = await self._req("POST", "/search", ws=ws, json=body)
        out: list[dict] = []
        mems = data.get("memories", [])
        tss = await asyncio.gather(*(self._session_ts(ws, m["id"]) for m in mems))
        for m, ts in zip(mems, tss):
            self.stats["memories_seen"] += 1
            if ts is None:
                self.stats["memories_without_date"] += 1
            out.append({"memory": m["content"], "score": m["score"], "id": m["id"], "created_at": iso(ts),
                        "kind": "memory"})
        for c in data.get("chunks", []):
            mt = re.fullmatch(r"session-(\d+)\.txt", c.get("filename") or "")
            out.append({"memory": c["content"], "score": c["score"], "id": c["chunk_id"],
                        "created_at": iso(int(mt.group(1)) if mt else None), "kind": "chunk"})
        out.sort(key=lambda r: r["score"], reverse=True)
        return out[:k]

    async def delete_user(self, user_id: str) -> bool:
        return True  # workspaces are kept for inspection; the stack is torn down after the run


class RagClient(_Http):
    """Naive RAG baseline: every turn is one chunk ("[date] Speaker: text"),
    embedded with the same model, retrieved by cosine similarity. No
    extraction, no LLM at write time, no keyword search, no reranking."""

    def __init__(self, base_url: str, token: str, model: str = "text-embedding-3-large", batch: int = 128):
        super().__init__()
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.model = model
        self.batch = batch
        self.pending: dict[str, list[tuple[int | None, str]]] = {}
        self.index: dict[str, list[tuple[int | None, str, list[float]]]] = {}

    async def _embed(self, texts: list[str]) -> list[list[float]]:
        s = await self.session()
        last = "no response"
        for attempt in range(5):
            delay = 2 * (attempt + 1)
            try:
                async with s.post(f"{self.base_url}/embeddings", headers={"Authorization": f"Bearer {self.token}"},
                                  json={"model": self.model, "input": texts}) as r:
                    if r.status == 200:
                        data = await r.json()
                        return [d["embedding"] for d in sorted(data["data"], key=lambda d: d["index"])]
                    text = (await r.text())[:200]
                    last = f"HTTP {r.status}: {text}"
                    # A provider rate limit (429) passes; a bad token, a bad request or the
                    # proxy's exhausted study budget (also 429) do not.
                    if 400 <= r.status < 500 and (r.status != 429 or "budget_exhausted" in text):
                        break
                    retry_after = r.headers.get("Retry-After", "")
                    if retry_after.isdigit():
                        delay = max(delay, min(int(retry_after), 60))
            except (aiohttp.ClientError, asyncio.TimeoutError) as e:
                last = type(e).__name__
            await asyncio.sleep(delay)
        raise RuntimeError(f"embedding failed ({last})")

    async def add(self, messages, user_id, observation_date=None, timestamp=None, custom_instructions=None,
                  metadata=None):
        for m in messages:
            self.pending.setdefault(user_id, []).append((timestamp, turn_line(timestamp, m["content"])))
        return {"results": []}

    async def flush(self, user_id: str) -> None:
        items = self.pending.pop(user_id, [])
        idx = self.index.setdefault(user_id, [])
        for i in range(0, len(items), self.batch):
            part = items[i:i + self.batch]
            vecs = await self._embed([t for _, t in part])
            idx.extend((ts, t, v) for (ts, t), v in zip(part, vecs))

    async def search(self, query, user_id, top_k=100, rerank=False, score_debug=False):
        q = (await self._embed([query]))[0]
        qn = math.sqrt(sum(x * x for x in q)) or 1.0
        scored = []
        for i, (ts, text, v) in enumerate(self.index.get(user_id, [])):
            vn = math.sqrt(sum(x * x for x in v)) or 1.0
            scored.append((sum(a * b for a, b in zip(q, v)) / (qn * vn), i, ts, text))
        scored.sort(reverse=True)
        return [{"memory": t, "score": s, "id": f"turn-{i}", "created_at": iso(ts), "kind": "chunk"}
                for s, i, ts, t in scored[:top_k]]

    async def delete_user(self, user_id):
        self.index.pop(user_id, None)
        return True


class FullContextClient(_Http):
    """Upper-bound baseline: "search" returns the whole conversation, every
    turn in order, so the answerer reads everything (about 26k tokens)."""

    def __init__(self):
        super().__init__()
        self.turns: dict[str, list[tuple[int | None, str]]] = {}

    async def add(self, messages, user_id, observation_date=None, timestamp=None, custom_instructions=None,
                  metadata=None):
        for m in messages:
            self.turns.setdefault(user_id, []).append((timestamp, m["content"]))
        return {"results": []}

    async def flush(self, user_id: str) -> None:
        return None

    async def search(self, query, user_id, top_k=100, rerank=False, score_debug=False):
        # score = -position keeps conversation order through the harness's sorts
        return [{"memory": t, "score": -i, "id": f"turn-{i}", "created_at": iso(ts), "kind": "turn"}
                for i, (ts, t) in enumerate(self.turns.get(user_id, []))]

    async def delete_user(self, user_id):
        self.turns.pop(user_id, None)
        return True
