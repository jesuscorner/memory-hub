"""
Memory Hub Python Client — lightweight SDK to integrate Memory Hub into Python apps.

Usage:
    from memory_hub_sdk import MemoryHub

    # Use a token bound to one agent; `agent` is then optional (it must match
    # the bound agent if given). Without it the server acts as "default".
    mh = MemoryHub(base_url="http://127.0.0.1:7780", token="...", workspace="default-ws")

    # Store
    mem = mh.remember("The staging database is rebuilt every Monday", memory_class="fact", importance=0.8)

    # Search
    results = mh.search("When is the staging database rebuilt?")

    # Context for an LLM
    ctx = mh.context_pack("How do we deploy to staging?", intent="fact_answer")

    # Feedback
    mh.feedback(mem["id"], "useful", "correct context")

    # Upload documents
    docs = mh.upload_documents([
        {"filename": "runbook.md", "content": "# Staging deploys run from CI on merge"}
    ])
"""

import json
import urllib.request
import urllib.error
import time
from typing import Optional, List, Dict, Any


class MemoryHub:
    def __init__(
        self,
        base_url: str = "http://127.0.0.1:7780",
        token: str = "",
        workspace: str = "default-ws",
        agent: Optional[str] = None,
        timeout: int = 90,
    ):
        self.base = base_url.rstrip("/")
        self.headers = {
            "authorization": f"Bearer {token}",
            "x-workspace-id": workspace,
            "content-type": "application/json",
        }
        if agent:
            self.headers["x-agent-id"] = agent
        self.timeout = timeout

    def _post(self, path: str, payload: dict) -> dict:
        data = json.dumps(payload).encode()
        req = urllib.request.Request(f"{self.base}{path}", data=data, headers=self.headers, method="POST")
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            return json.loads(r.read() or "{}")

    def _get(self, path: str) -> dict:
        req = urllib.request.Request(f"{self.base}{path}", headers=self.headers)
        with urllib.request.urlopen(req, timeout=self.timeout) as r:
            return json.loads(r.read() or "{}")

    def _delete(self, path: str):
        req = urllib.request.Request(f"{self.base}{path}", headers=self.headers, method="DELETE")
        urllib.request.urlopen(req, timeout=self.timeout).read()

    def health(self) -> dict:
        return self._get("/healthz")

    def search(
        self,
        query: str,
        k: int = 10,
        include_memories: bool = True,
        include_documents: bool = True,
        doc_class: Optional[str] = None,
        memory_class: Optional[str] = None,
        min_importance: Optional[float] = None,
    ) -> dict:
        body = {"query": query, "k": k, "include_memories": include_memories, "include_documents": include_documents}
        if doc_class:
            body["doc_class"] = doc_class
        if memory_class:
            body["memory_class"] = [memory_class]
        if min_importance is not None:
            body["min_importance"] = min_importance
        return self._post("/search", body)

    def context_pack(
        self,
        query: str,
        intent: str = "auto",
        token_budget: int = 900,
        format: str = "both",
        doc_class: Optional[str] = None,
    ) -> dict:
        body = {"query": query, "intent": intent, "token_budget": token_budget, "format": format}
        if doc_class:
            body["doc_class"] = doc_class
        return self._post("/context/pack", body)

    def remember(
        self,
        content: str,
        memory_class: str = "fact",
        scope: str = "workspace",
        importance: float = 0.7,
        confidence: float = 0.8,
        metadata: Optional[dict] = None,
        valid_from: Optional[str] = None,
        valid_until: Optional[str] = None,
    ) -> dict:
        body = {"content": content, "memory_class": memory_class, "scope": scope, "importance": importance, "confidence": confidence}
        if metadata:
            body["metadata"] = metadata
        if valid_from:
            body["valid_from"] = valid_from
        if valid_until:
            body["valid_until"] = valid_until
        return self._post("/memories", body)

    def get_memory(self, mid: str) -> dict:
        return self._get(f"/memories/{mid}")

    def delete_memory(self, mid: str):
        self._delete(f"/memories/{mid}")

    def feedback(self, memory_id: str, feedback: str, notes: str = "", metadata: Optional[dict] = None) -> dict:
        body = {"feedback": feedback, "notes": notes}
        if metadata:
            body["metadata"] = metadata
        return self._post(f"/memories/{memory_id}/feedback", body)

    # doc_class uses the worker's fixed taxonomy labels (see worker/src/jobs/classify.ts); "otro" means "other".
    def upload_document(self, filename: str, content: str, doc_class: str = "otro", language: str = "en", scope: str = "workspace") -> dict:
        import base64
        body = {"filename": filename, "content_b64": base64.b64encode(content.encode()).decode(), "mime_type": "text/markdown", "doc_class": doc_class, "language": language, "scope": scope}
        return self._post("/documents", body)

    def upload_documents(self, files: List[dict], doc_class: str = "otro", language: str = "en") -> dict:
        body = {"doc_class": doc_class, "language": language, "files": [
            {**f, "content": f.get("content", ""), "filename": f.get("filename", f"doc-{int(time.time())}.md")}
            for f in files
        ]}
        return self._post("/documents/batch", body)

    def list_documents(self, limit: int = 50, offset: int = 0) -> dict:
        return self._get(f"/documents?limit={limit}&offset={offset}")

    def stats(self) -> dict:
        return {"health": self.health()}

    def __repr__(self):
        return f"MemoryHub(base={self.base})"
