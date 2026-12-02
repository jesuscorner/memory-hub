#!/usr/bin/env python3
"""Export a compact, publishable copy of a study run.

The raw results hold every retrieved text (gigabytes). This keeps what a reader
needs to check the reported numbers: the report, the summary, the metered
usage, the isolation probes and, for every system, pass and question, the
generated answer with the judge's verdict. Questions and reference answers are
not copied (they belong to the LoCoMo dataset); `question_id` identifies them.

  export_results.py --results results --out published/2026-12-02
"""
from __future__ import annotations

import argparse
import glob
import gzip
import json
import os
import shutil


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--results", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    for name in ("report.md", "summary.json", "usage.json", "rls_probe.txt", "mem0_probe.txt"):
        src = os.path.join(a.results, name)
        if os.path.exists(src):
            shutil.copyfile(src, os.path.join(a.out, name))
    rows = 0
    with gzip.open(os.path.join(a.out, "answers.jsonl.gz"), "wt", encoding="utf-8") as out:
        for pass_dir in sorted(glob.glob(os.path.join(a.results, "*", "pass-*"))):
            system, pass_name = pass_dir.split(os.sep)[-2:]
            for f in sorted(glob.glob(os.path.join(pass_dir, "conv*_q*.json"))):
                q = json.load(open(f))
                retrieval = q.get("retrieval", {})
                out.write(json.dumps({
                    "system": system, "pass": pass_name, "question_id": q["question_id"], "category": q["category"],
                    "search_latency_ms": retrieval.get("search_latency_ms"),
                    "items_retrieved": len(retrieval.get("search_results", [])),
                    "cutoffs": {c: {"score": r.get("score"), "judgment": r.get("judgment"),
                                    "answer": r.get("generated_answer"), "reason": r.get("reason")}
                                for c, r in q.get("cutoff_results", {}).items()},
                }, ensure_ascii=False) + "\n")
                rows += 1
    print(f"{a.out}: {rows} judged answers")


if __name__ == "__main__":
    main()
