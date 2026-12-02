#!/usr/bin/env python3
"""Metering proxy for the LoCoMo study.

Every system under test (Memory Hub, mem0, the RAG baseline and the
answer/judge client) talks to this proxy instead of api.openai.com, so that:

* the real OpenAI key lives only in this process (read from a file, never
  printed); clients authenticate with a random per-run proxy token;
* every call is metered per client label and model (requests, prompt and
  completion tokens) into a JSON file, which gives the cost of each system;
* /v1/embeddings can serve a fixed model for everyone. Memory Hub's schema is
  vector(4096); text-embedding-3-large returns 3072 dimensions, so the proxy
  pads with zeros. Zero padding leaves dot products and cosine similarity
  unchanged, and the first 1024 dimensions are a valid Matryoshka truncation of
  text-embedding-3-large, which is what Memory Hub's halfvec(1024) index uses.

Clients pick their label with the path prefix: http://HOST:PORT/<label>/v1/...
Standard library only.
"""
from __future__ import annotations

import argparse
import json
import os
import secrets
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

UPSTREAM = "https://api.openai.com/v1"
# USD per 1M tokens (input, output), used only for the budget guard.
PRICES = {"gpt-4o-mini": (0.15, 0.60), "text-embedding-3-large": (0.13, 0.0)}
MAX_BODY = 32 * 1024 * 1024


class Meter:
    def __init__(self, path: str):
        self.path = path
        self.lock = threading.Lock()
        self.data: dict = {}
        if os.path.exists(path):
            with open(path) as f:
                self.data = json.load(f)

    def add(self, label: str, model: str, endpoint: str, usage: dict, ms: float, ok: bool) -> None:
        with self.lock:
            row = self.data.setdefault(label, {}).setdefault(f"{endpoint}:{model}", {
                "requests": 0, "errors": 0, "prompt_tokens": 0, "completion_tokens": 0, "ms_total": 0.0,
            })
            row["requests"] += 1
            row["errors"] += 0 if ok else 1
            row["prompt_tokens"] += int(usage.get("prompt_tokens") or usage.get("input_tokens") or 0)
            row["completion_tokens"] += int(usage.get("completion_tokens") or usage.get("output_tokens") or 0)
            row["ms_total"] += ms
            tmp = self.path + ".tmp"
            with open(tmp, "w") as f:
                json.dump(self.data, f, indent=1, sort_keys=True)
            os.replace(tmp, self.path)

    def spent_usd(self) -> float:
        with self.lock:
            total = 0.0
            for rows in self.data.values():
                for key, r in rows.items():
                    model = key.split(":", 1)[1]
                    pin, pout = next((v for k, v in PRICES.items() if model.startswith(k)), (2.5, 10.0))
                    total += r["prompt_tokens"] / 1e6 * pin + r["completion_tokens"] / 1e6 * pout
            return total


def make_handler(key: str, token: str, meter: Meter, embed_model: str, pad_to: int, pad_labels: set[str],
                 upstream: str = UPSTREAM, budget_usd: float = 0.0):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *_):  # quiet
            pass

        def _reply(self, status: int, body: bytes, ctype: str = "application/json") -> None:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path == "/healthz":
                return self._reply(200, b'{"ok":true}')
            return self._reply(404, b'{"error":"not found"}')

        def do_POST(self):
            # Read the body before any early reply: on a keep-alive connection unread
            # bytes would be parsed as the next request (seen as spurious HTTP 400s).
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0 or length > MAX_BODY:
                self.close_connection = True
                return self._reply(413, b'{"error":"bad body size"}')
            raw_body = self.rfile.read(length)
            auth = self.headers.get("Authorization", "")
            if not secrets.compare_digest(auth, f"Bearer {token}"):
                return self._reply(401, b'{"error":"bad proxy token"}')
            if budget_usd and meter.spent_usd() >= budget_usd:
                return self._reply(429, json.dumps({"error": {"message": f"study budget of {budget_usd} USD reached",
                                                              "type": "budget_exhausted"}}).encode())
            parts = self.path.split("/", 3)  # '', label, 'v1', rest
            if len(parts) < 4 or parts[2] != "v1" or not parts[1]:
                return self._reply(404, b'{"error":"use /<label>/v1/..."}')
            label, rest = parts[1], parts[3]
            try:
                body = json.loads(raw_body)
            except ValueError:
                return self._reply(400, b'{"error":"invalid json"}')
            pad = 0
            if rest == "embeddings":
                body["model"] = embed_model
                body.pop("dimensions", None)
                body.pop("encoding_format", None)
                pad = pad_to if label in pad_labels else 0
            model = str(body.get("model", "?"))
            req = urllib.request.Request(
                f"{upstream}/{rest}", data=json.dumps(body).encode(), method="POST",
                headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
            )
            t0 = time.monotonic()
            try:
                with urllib.request.urlopen(req, timeout=600) as r:
                    status, raw = r.status, r.read()
            except urllib.error.HTTPError as e:
                status, raw = e.code, e.read()
            except Exception as e:  # network error: report as 502, never leak the key
                meter.add(label, model, rest, {}, (time.monotonic() - t0) * 1000, False)
                return self._reply(502, json.dumps({"error": f"upstream: {type(e).__name__}"}).encode())
            ms = (time.monotonic() - t0) * 1000
            usage = {}
            if status == 200:
                try:
                    data = json.loads(raw)
                    usage = data.get("usage") or {}
                    if pad:
                        for item in data.get("data", []):
                            vec = item.get("embedding")
                            if isinstance(vec, list) and len(vec) < pad:
                                item["embedding"] = vec + [0.0] * (pad - len(vec))
                        raw = json.dumps(data).encode()
                except ValueError:
                    pass
            meter.add(label, model, rest, usage, ms, status == 200)
            return self._reply(status, raw)

    return Handler


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--key-file", default=os.path.expanduser("~/.config/memory-hub-estudio/openai-key"))
    ap.add_argument("--token-file", required=True, help="written with a fresh random proxy token (0600)")
    ap.add_argument("--meter", required=True, help="JSON file with per-label usage")
    ap.add_argument("--bind", action="append", default=[], help="address to listen on (repeatable)")
    ap.add_argument("--port", type=int, default=11500)
    ap.add_argument("--budget-usd", type=float, default=50.0, help="refuse every call once metered spend reaches this")
    ap.add_argument("--upstream", default=UPSTREAM, help="dry runs only: a fake OpenAI-compatible server")
    ap.add_argument("--embed-model", default="text-embedding-3-large")
    ap.add_argument("--pad-to", type=int, default=4096)
    ap.add_argument("--pad-label", action="append", default=["memoryhub"], help="labels whose embeddings are zero-padded")
    a = ap.parse_args()
    with open(a.key_file) as f:
        key = f.read().strip()
    if not key:
        sys.exit("empty key file")
    token = secrets.token_urlsafe(24)
    fd = os.open(a.token_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(token + "\n")
    meter = Meter(a.meter)
    handler = make_handler(key, token, meter, a.embed_model, a.pad_to, set(a.pad_label), a.upstream.rstrip("/"), a.budget_usd)
    servers = [ThreadingHTTPServer((addr, a.port), handler) for addr in (a.bind or ["127.0.0.1"])]
    for s in servers[1:]:
        threading.Thread(target=s.serve_forever, daemon=True).start()
    print(f"proxy listening on {', '.join(a.bind or ['127.0.0.1'])}:{a.port}", flush=True)
    servers[0].serve_forever()


if __name__ == "__main__":
    main()
