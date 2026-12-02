#!/usr/bin/env python3
"""Aggregate the LoCoMo study: accuracy with confidence intervals, paired
comparisons, latency, context size and cost. Writes results/report.md and
results/summary.json. Standard library only.

Inputs (written by study.sh):
  results/<system>/pass-<n>/conv*_q*.json   answer+judge pass n (harness format)
  results/<system>/questions/predicted_locomo-<system>/conv*_q*.json   retrieval
  results/usage.json                        metering proxy (tokens per label/model)
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import random
import re
import statistics
from collections import Counter, defaultdict

CATS = {1: "multi-hop", 2: "temporal", 3: "open-domain", 4: "single-hop"}  # harness mapping
ORDER = ["memoryhub", "memoryhub-tx", "mem0", "rag", "full"]
NAMES = {"memoryhub": "Memory Hub (memories)", "memoryhub-tx": "Memory Hub (memories + transcript)",
         "mem0": "mem0 OSS 2.2.1", "rag": "Naive RAG (turn chunks)", "full": "Full context"}
# USD per 1M tokens (input, output). Update if prices change; the report prints them.
PRICES = {"gpt-4o-mini": (0.15, 0.60), "text-embedding-3-large": (0.13, 0.0)}
# Two-sided 95 % Student t quantiles by degrees of freedom (passes - 1).
T95 = {1: 12.706, 2: 4.303, 3: 3.182, 4: 2.776, 5: 2.571, 6: 2.447, 7: 2.365, 8: 2.306, 9: 2.262, 10: 2.228,
       11: 2.201, 12: 2.179, 13: 2.160, 14: 2.145, 15: 2.131, 16: 2.120, 17: 2.110, 18: 2.101, 19: 2.093,
       20: 2.086, 21: 2.080, 22: 2.074, 23: 2.069, 24: 2.064, 25: 2.060, 26: 2.056, 27: 2.052, 28: 2.048,
       29: 2.045, 30: 2.042}


def toks(s: str) -> list[str]:
    return re.findall(r"[a-z0-9]+", str(s).lower())


def f1(pred: str, gold: str) -> float:
    p, g = toks(pred), toks(gold)
    if not p or not g:
        return float(p == g)
    common = sum((Counter(p) & Counter(g)).values())
    if common == 0:
        return 0.0
    prec, rec = common / len(p), common / len(g)
    return 2 * prec * rec / (prec + rec)


def mean_ci_t(xs: list[float]) -> tuple[float, float]:
    m = statistics.fmean(xs)
    if len(xs) < 2:
        return m, float("nan")
    return m, T95.get(len(xs) - 1, 1.96) * statistics.stdev(xs) / len(xs) ** 0.5  # normal beyond 30 df


def bootstrap_ci(values: list[float], iters: int = 5000, seed: int = 7) -> tuple[float, float]:
    rnd = random.Random(seed)
    n = len(values)
    means = sorted(statistics.fmean(rnd.choices(values, k=n)) for _ in range(iters))
    return means[int(0.025 * iters)], means[int(0.975 * iters) - 1]


def paired_bootstrap(a: dict[str, float], b: dict[str, float], iters: int = 5000, seed: int = 11):
    keys = sorted(set(a) & set(b))
    diffs = [a[k] - b[k] for k in keys]
    rnd = random.Random(seed)
    boots = sorted(statistics.fmean(rnd.choices(diffs, k=len(diffs))) for _ in range(iters))
    lo, hi = boots[int(0.025 * iters)], boots[int(0.975 * iters) - 1]
    p = 2 * min(sum(x <= 0 for x in boots), sum(x >= 0 for x in boots)) / iters
    return statistics.fmean(diffs), lo, hi, min(p, 1.0), len(keys)


def load_passes(res: str, system: str):
    passes = {}
    for d in sorted(glob.glob(os.path.join(res, system, "pass-*"))):
        rows = {}
        for f in glob.glob(os.path.join(d, "conv*_q*.json")):
            q = json.load(open(f))
            rows[q["question_id"]] = q
        if rows:
            passes[os.path.basename(d)] = rows
    return passes


def pct(x: float) -> str:
    return "–" if x != x else f"{100 * x:.1f}"


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--results", required=True)
    ap.add_argument("--dataset", required=True)
    a = ap.parse_args()
    res = a.results
    systems = [s for s in ORDER if glob.glob(os.path.join(res, s, "pass-*"))]
    summary: dict = {"systems": {}, "prices_usd_per_mtok": PRICES}
    per_q_score: dict[tuple[str, str], dict[str, float]] = {}
    lines = ["# LoCoMo study results", ""]

    # ---- accuracy -----------------------------------------------------------
    cut_labels = sorted({c for s in systems for p in load_passes(res, s).values() for q in p.values()
                         for c in q.get("cutoff_results", {})}, key=lambda c: int(re.sub(r"\D", "", c) or 0))
    for cut in cut_labels:
        lines += [f"## Accuracy at {cut} (LLM judge J, %)", "",
                  "| System | Passes | Questions | J overall (95% CI over passes) | J bootstrap 95% CI | F1 | "
                  + " | ".join(CATS[c] for c in sorted(CATS)) + " |",
                  "|---|---|---|---|---|---|" + "---|" * len(CATS)]
        for s in systems:
            passes = load_passes(res, s)
            usable = {k: v for k, v in passes.items() if all(cut in q.get("cutoff_results", {}) for q in v.values())}
            if not usable:
                continue
            qids = sorted(set.intersection(*(set(v) for v in usable.values())))
            pass_means = [statistics.fmean(usable[p][q]["cutoff_results"][cut]["score"] for q in qids) for p in usable]
            m, h = mean_ci_t(pass_means)
            avg_q = {q: statistics.fmean(usable[p][q]["cutoff_results"][cut]["score"] for p in usable) for q in qids}
            per_q_score[(s, cut)] = avg_q
            lo, hi = bootstrap_ci(list(avg_q.values()))
            f1s = statistics.fmean(f1(usable[p][q]["cutoff_results"][cut].get("generated_answer", ""),
                                      usable[p][q]["ground_truth_answer"]) for p in usable for q in qids)
            cat_cells = []
            for c in sorted(CATS):
                cq = [q for q in qids if usable[next(iter(usable))][q]["category"] == c]
                cat_cells.append(pct(statistics.fmean(avg_q[q] for q in cq)) if cq else "–")
            lines.append(f"| {NAMES[s]} | {len(usable)} | {len(qids)} | {pct(m)} ± {pct(h)} | "
                         f"{pct(lo)}–{pct(hi)} | {pct(f1s)} | " + " | ".join(cat_cells) + " |")
            summary["systems"].setdefault(s, {})[cut] = {
                "passes": len(usable), "questions": len(qids), "j_mean": m, "j_ci95_passes": h,
                "j_bootstrap_ci95": [lo, hi], "f1": f1s, "pass_means": pass_means,
                "by_category": {CATS[c]: statistics.fmean(avg_q[q] for q in qids
                                if usable[next(iter(usable))][q]["category"] == c) for c in CATS
                                if any(usable[next(iter(usable))][q]["category"] == c for q in qids)},
            }
        lines.append("")

    # ---- paired comparisons ---------------------------------------------------
    lines += ["## Paired differences (same questions, per-question mean over passes)", "",
              "| Comparison | Cutoff | Δ J (points) | 95% CI | p (bootstrap) | n |", "|---|---|---|---|---|---|"]
    for cut in cut_labels:
        for base in ("memoryhub", "memoryhub-tx"):
            for other in ("mem0", "rag", "full", "memoryhub-tx"):
                if base == other or (base, cut) not in per_q_score or (other, cut) not in per_q_score:
                    continue
                if base == "memoryhub-tx" and other == "memoryhub-tx":
                    continue
                d, lo, hi, p, n = paired_bootstrap(per_q_score[(base, cut)], per_q_score[(other, cut)])
                lines.append(f"| {NAMES[base]} − {NAMES[other]} | {cut} | {100*d:+.1f} | {100*lo:+.1f} … {100*hi:+.1f} | {p:.3f} | {n} |")
    full_keys = [k for k in per_q_score if k[0] == "full"]
    for base in ("memoryhub", "memoryhub-tx", "mem0", "rag"):
        for cut in cut_labels:
            if (base, cut) in per_q_score and full_keys:
                d, lo, hi, p, n = paired_bootstrap(per_q_score[(base, cut)], per_q_score[full_keys[0]])
                lines.append(f"| {NAMES[base]} − Full context | {cut} | {100*d:+.1f} | {100*lo:+.1f} … {100*hi:+.1f} | {p:.3f} | {n} |")
    lines.append("")

    # ---- retrieval latency and context size ----------------------------------------
    def rerun_latency(s: str) -> str:
        """p50 / p95 of an optional second search run (questions-rerun/), e.g. after a fix."""
        lat = sorted(json.load(open(f)).get("retrieval", {}).get("search_latency_ms", 0.0) for f in
                     glob.glob(os.path.join(res, s, "questions-rerun", f"predicted_locomo-{s}", "conv*_q*.json")))
        if not lat:
            return "–"
        p50, p95 = lat[len(lat) // 2], lat[min(len(lat) - 1, int(0.95 * len(lat)))]
        summary["systems"].setdefault(s, {})["retrieval_rerun"] = {"search_ms_p50": p50, "search_ms_p95": p95}
        return f"{p50:.0f} / {p95:.0f}"

    lines += ["## Retrieval latency and context size", "",
              "| System | Search p50 (ms) | Search p95 (ms) | Rerun p50 / p95 (ms) | Items returned (median) | Context at top_20 (≈tokens) | Context at top_100 (≈tokens) |",
              "|---|---|---|---|---|---|---|"]
    for s in systems:
        files = glob.glob(os.path.join(res, s, "questions", f"predicted_locomo-{s}", "conv*_q*.json"))
        lat, n_items, ctx20, ctx100 = [], [], [], []
        for f in files:
            q = json.load(open(f))
            r = q.get("retrieval", {})
            lat.append(r.get("search_latency_ms", 0.0))
            items = r.get("search_results", [])
            n_items.append(len(items))
            ctx20.append(sum(len(x.get("memory", "")) for x in items[:20]) / 4)
            ctx100.append(sum(len(x.get("memory", "")) for x in (items if s == "full" else items[:100])) / 4)
        if not lat:
            continue
        lat.sort()
        p50, p95 = lat[len(lat) // 2], lat[min(len(lat) - 1, int(0.95 * len(lat)))]
        full = s == "full"
        lines.append(f"| {NAMES[s]} | {p50:.0f} | {p95:.0f} | {rerun_latency(s)} | {statistics.median(n_items):.0f} | "
                     f"{'–' if full else f'{statistics.fmean(ctx20):.0f}'} | {statistics.fmean(ctx100):.0f} |")
        summary["systems"].setdefault(s, {})["retrieval"] = {
            "search_ms_p50": p50, "search_ms_p95": p95, "items_median": statistics.median(n_items),
            "context_tokens_approx_top20": statistics.fmean(ctx20), "context_tokens_approx_top100": statistics.fmean(ctx100)}
    lines += ["", "Context size is characters / 4 of the retrieved items (an approximation). The rerun column is a "
              "second search run over the same ingested data (`./study.sh research SYSTEM`), when present.", ""]

    # ---- cost -------------------------------------------------------------------
    usage_path = os.path.join(res, "usage.json")
    if os.path.exists(usage_path):
        usage = json.load(open(usage_path))
        lines += ["## Tokens and cost (metered by the proxy)", "",
                  "| Label | Endpoint:model | Requests | Errors | Input tokens | Output tokens | USD |", "|---|---|---|---|---|---|---|"]
        totals: dict[str, float] = defaultdict(float)
        for label in sorted(usage):
            for key, row in sorted(usage[label].items()):
                model = key.split(":", 1)[1]
                pin, pout = next((v for k, v in PRICES.items() if model.startswith(k)), (float("nan"), float("nan")))
                usd = row["prompt_tokens"] / 1e6 * pin + row["completion_tokens"] / 1e6 * pout
                totals[label] += usd
                lines.append(f"| {label} | {key} | {row['requests']} | {row['errors']} | {row['prompt_tokens']:,} | "
                             f"{row['completion_tokens']:,} | {usd:.2f} |")
        lines += ["", f"Total: {sum(totals.values()):.2f} USD. Prices used (USD per 1M tokens): "
                  + ", ".join(f"{k} {v[0]}/{v[1]}" for k, v in PRICES.items()) + ".", ""]
        summary["cost_usd_by_label"] = dict(totals)

    os.makedirs(res, exist_ok=True)
    with open(os.path.join(res, "report.md"), "w") as fh:
        fh.write("\n".join(lines) + "\n")
    with open(os.path.join(res, "summary.json"), "w") as fh:
        json.dump(summary, fh, indent=1)
    print("\n".join(lines))


if __name__ == "__main__":
    main()
