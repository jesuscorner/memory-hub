#!/usr/bin/env python3
"""Run mem0's LoCoMo harness against a chosen memory system.

The harness (mem0ai/memory-benchmarks, pinned in setup.sh) is used unchanged:
same dataset parsing, ingestion order (one turn per add), answer prompt, judge
prompt and metrics. Only the memory client is swapped:

  --system mem0          mem0 OSS server (harness default client)
  --system memoryhub     Memory Hub, conversations -> extracted memories
  --system memoryhub-tx  Memory Hub, memories + session transcripts as documents
  --system rag           naive RAG baseline (one embedded chunk per turn)
  --system full          full-context upper bound (whole conversation; use --top-k-cutoffs 100000)

Everything after `--` goes to the harness, e.g.
  run_study.py --system memoryhub -- --project-name mh --predict-only ...
"""
from __future__ import annotations

import argparse
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--system", required=True, choices=["mem0", "memoryhub", "memoryhub-tx", "rag", "full"])
    ap.add_argument("--harness", default=os.path.join(HERE, ".work", "memory-benchmarks"))
    ap.add_argument("--mh-host", default="http://127.0.0.1:7780")
    ap.add_argument("--mh-token-env", default="MH_ADMIN_TOKEN")
    ap.add_argument("--rag-base-url", default="http://127.0.0.1:11500/rag/v1")
    ap.add_argument("--proxy-token-env", default="PROXY_TOKEN")
    a, rest = ap.parse_known_args()
    if rest and rest[0] == "--":
        rest = rest[1:]

    sys.path.insert(0, a.harness)
    sys.path.insert(0, HERE)
    import benchmarks.locomo.run as R  # noqa: E402
    import backends  # noqa: E402

    if a.system == "mem0":
        # Same input as every other system: the turn text carries the session
        # date, and the date travels as metadata (mem0 OSS rejects `timestamp`).
        original_add = R.Mem0Client.add

        async def add_with_date(self, messages, user_id, observation_date=None, timestamp=None,
                                custom_instructions=None, metadata=None):
            dated = [{**m, "content": backends.turn_line(timestamp, m["content"])} for m in messages]
            meta = {**(metadata or {}), "session_ts": timestamp} if timestamp else metadata
            return await original_add(self, dated, user_id, custom_instructions=custom_instructions, metadata=meta)

        R.Mem0Client.add = add_with_date
    else:
        def factory(*_args, **_kwargs):  # noqa: E306
            if a.system == "full":
                return backends.FullContextClient()
            if a.system == "rag":
                return backends.RagClient(a.rag_base_url, os.environ[a.proxy_token_env])
            mode = "memories+transcript" if a.system == "memoryhub-tx" else "memories"
            return backends.MemoryHubClient(a.mh_host, os.environ[a.mh_token_env], mode=mode)
        R.Mem0Client = factory

        original_ingest = R.ingest_conversation

        async def ingest_then_flush(conv_idx, entry, client, *args, **kwargs):
            result = await original_ingest(conv_idx, entry, client, *args, **kwargs)
            # (success, user_id, chunks) at the pinned harness commit
            if not (isinstance(result, tuple) and len(result) == 3 and isinstance(result[1], str)):
                raise RuntimeError(f"unexpected ingest_conversation result: {result!r}")
            await client.flush(result[1])  # wait for async processing outside search latency
            return result

        R.ingest_conversation = ingest_then_flush

    if a.system == "full":
        import benchmarks.locomo.prompts as P  # the answer prompt caps memories at 200
        P.ANSWERER_MEMORY_LIMIT = 10**6

    sys.argv = [sys.argv[0]] + rest
    R.main()


if __name__ == "__main__":
    main()
