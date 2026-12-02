#!/usr/bin/env python3
"""Dry-run stand-in for the OpenAI API (no network, no cost): deterministic
embeddings and canned chat answers, enough to exercise every code path of the
study before spending money. Not used for any reported number."""
import hashlib, json, math, re, sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

def vec(text, dim):
    out = []
    for w in re.findall(r"\w+", text.lower()) or ["empty"]:
        h = hashlib.sha256(w.encode()).digest()
        out.append(int.from_bytes(h[:4], "big") % dim)
    v = [0.0] * dim
    for i in out: v[i] += 1.0
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / n for x in v]

class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path.endswith("/embeddings"):
            inp = body["input"]; inp = [inp] if isinstance(inp, str) else inp
            data = {"data": [{"index": i, "embedding": vec(t, 3072)} for i, t in enumerate(inp)],
                    "usage": {"prompt_tokens": sum(len(t) // 4 for t in inp)}}
        else:
            msgs = body.get("messages", []); text = "\n".join(str(m.get("content", "")) for m in msgs)
            if body.get("response_format", {}).get("type") in ("json_object", "json_schema"):
                if "memory extractor" in text or '"memories"' in text:
                    lines = [l for l in text.splitlines() if l.startswith("[user") or l.startswith("[assistant")][:3]
                    content = json.dumps({"memories": [{"content": l.split("] ", 1)[-1], "type": "fact",
                        "importance": 0.8, "confidence": 0.9} for l in lines]})
                elif "CORRECT" in text:
                    content = json.dumps({"reasoning": "dry run", "label": "WRONG"})
                else:
                    content = json.dumps({"facts": [], "memory": [], "label": "other", "type": "fact"})
            else:
                content = "dry run\nANSWER: unknown"
            data = {"choices": [{"index": 0, "message": {"role": "assistant", "content": content}, "finish_reason": "stop"}],
                    "usage": {"prompt_tokens": len(text) // 4, "completion_tokens": len(content) // 4}, "model": body.get("model")}
        raw = json.dumps(data).encode()
        self.send_response(200); self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw))); self.end_headers(); self.wfile.write(raw)

ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 11599), H).serve_forever()
