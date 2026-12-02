#!/usr/bin/env python3
"""Draw the study's figures as static SVG, in a light and a dark variant.

Every number comes from a published run (summary.json, usage.json and
storage.json in eval/locomo/published/<date>/), so the figures cannot drift
from the tables. Standard library only.

  charts.py --run published/2026-12-02 --out ../../docs/assets/study

Form: Memory Hub is the subject, so it wears the accent hue and the other
systems a neutral gray (emphasis, not a categorical palette). Every mark is
labelled directly; the tables in docs/STUDY.md are the table view.
"""
from __future__ import annotations

import argparse
import json
import math
import os
from html import escape

THEMES = {
    "light": {"surface": "#ffffff", "ink": "#191919", "ink2": "#666666", "grid": "#e7e7e7", "axis": "#c2c2c2",
              "accent": "#257de0", "muted": "#8f8f8f", "border": "#e2e2e2"},
    "dark": {"surface": "#191919", "ink": "#efefef", "ink2": "#9c9c9c", "grid": "#303030", "axis": "#474747",
             "accent": "#338ced", "muted": "#8a8a8a", "border": "#303030"},
}
FONT = 'system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif'
NAMES = {"memoryhub": "Memory Hub, memories only", "memoryhub-tx": "Memory Hub, memories + transcript",
         "mem0": "mem0 OSS 2.2.1", "rag": "Naive RAG, one chunk per turn", "full": "Full context"}
OURS = ("memoryhub", "memoryhub-tx")
W = 800


class Svg:
    def __init__(self, height: int, theme: dict, title: str, subtitle: str, desc: str):
        self.t, self.h = theme, height
        self.parts = [
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {height}" width="{W}" height="{height}" '
            f'role="img" aria-label="{escape(desc, quote=True)}" font-family=\'{FONT}\'>',
            f"<title>{escape(title)}</title><desc>{escape(desc)}</desc>",
            f'<rect x="0.5" y="0.5" width="{W - 1}" height="{height - 1}" rx="10" fill="{theme["surface"]}" '
            f'stroke="{theme["border"]}"/>',
        ]
        self.text(28, 36, title, size=16, weight=600)
        self.text(28, 57, subtitle, size=12.5, fill="ink2")

    def text(self, x, y, s, size=12.5, fill="ink", weight=400, anchor="start"):
        self.parts.append(f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" font-weight="{weight}" '
                          f'fill="{self.t[fill]}" text-anchor="{anchor}">{escape(str(s))}</text>')

    def line(self, x1, y1, x2, y2, stroke="grid", width=1.0, cap="butt"):
        self.parts.append(f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="{self.t[stroke]}" '
                          f'stroke-width="{width}" stroke-linecap="{cap}"/>')

    def dot(self, x, y, color, r=6.0, hollow=False):
        # 2px surface ring keeps overlapping marks apart; a hollow dot is a ring in the series colour
        if hollow:
            self.parts.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{r + 1:.1f}" fill="{self.t["surface"]}"/>'
                              f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{r - 1:.1f}" fill="{self.t["surface"]}" '
                              f'stroke="{self.t[color]}" stroke-width="2"/>')
        else:
            self.parts.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="{r:.1f}" fill="{self.t[color]}" '
                              f'stroke="{self.t["surface"]}" stroke-width="2"/>')

    def bar(self, x, y, w, h, color):
        r = min(4.0, w / 2)  # rounded data end, square at the baseline
        self.parts.append(f'<path d="M{x:.1f},{y:.1f} h{w - r:.1f} a{r},{r} 0 0 1 {r},{r} v{h - 2 * r:.1f} '
                          f'a{r},{r} 0 0 1 -{r},{r} h-{w - r:.1f} z" fill="{self.t[color]}"/>')

    def done(self) -> str:
        return "\n".join(self.parts + ["</svg>"]) + "\n"


def color(system: str) -> str:
    return "accent" if system in OURS else "muted"


def fmt_tokens(n: float) -> str:
    return f"{round(n, -2 if n >= 1000 else -1):,.0f}"


def accuracy_vs_context(d: dict, theme: dict) -> str:
    s = d["summary"]["systems"]
    svg = Svg(450, theme, "Accuracy against the context each question costs",
              "LoCoMo, 1,540 questions, top 20 retrieved items (full context: the whole conversation). "
              "Whiskers: 95 % bootstrap interval.",
              "Scatter plot of answer accuracy against context size for five systems.")
    x0, x1, y0, y1 = 70, 772, 392, 92
    lo, hi, ymin, ymax = 300, 40000, 76, 96
    fx = lambda v: x0 + (x1 - x0) * math.log(v / lo) / math.log(hi / lo)
    fy = lambda v: y0 - (y0 - y1) * (v - ymin) / (ymax - ymin)
    for v in (80, 85, 90, 95):
        svg.line(x0, fy(v), x1, fy(v))
        svg.text(x0 - 10, fy(v) + 4, v, size=11.5, fill="ink2", anchor="end")
    svg.line(x0, y0, x1, y0, stroke="axis")
    for v, lab in ((500, "500"), (1000, "1,000"), (2000, "2,000"), (5000, "5,000"), (10000, "10,000"), (20000, "20,000")):
        svg.line(fx(v), y0, fx(v), y0 + 5, stroke="axis")
        svg.text(fx(v), y0 + 20, lab, size=11.5, fill="ink2", anchor="middle")
    svg.text((x0 + x1) / 2, y0 + 42, "Context given to the answer model (≈ tokens per question, log scale)", size=12,
             fill="ink2", anchor="middle")
    svg.text(28, y1 - 14, "Correct answers (%)", size=12, fill="ink2")
    # label placement per point: (dx, dy, anchor) chosen so that no two labels meet
    place = {"memoryhub": (14, -3, "start"), "mem0": (14, -3, "start"), "rag": (14, -3, "start"),
             "memoryhub-tx": (0, -56, "middle"), "full": (0, 44, "middle")}
    for name in ("mem0", "rag", "full", "memoryhub", "memoryhub-tx"):
        cut = "top_100000" if name == "full" else "top_20"
        j, (clo, chi) = 100 * s[name][cut]["j_mean"], [100 * v for v in s[name][cut]["j_bootstrap_ci95"]]
        ctx = s[name]["retrieval"]["context_tokens_approx_top100" if name == "full" else "context_tokens_approx_top20"]
        x, y = fx(ctx), fy(j)
        svg.line(x, fy(clo), x, fy(chi), stroke=color(name), width=1.5, cap="round")
        svg.dot(x, y, color(name))
        dx, dy, anchor = place[name]
        svg.text(x + dx, y + dy, NAMES[name], weight=600 if name in OURS else 400, anchor=anchor)
        svg.text(x + dx, y + dy + 16, f"{j:.1f} % · ≈ {fmt_tokens(ctx)} tokens", size=11.5, fill="ink2", anchor=anchor)
    return svg.done()


def accuracy_intervals(d: dict, theme: dict) -> str:
    s = d["summary"]["systems"]
    svg = Svg(352, theme, "Correct answers by system",
              "LoCoMo, 1,540 questions, gpt-4o-mini as answer model and judge. Whiskers: 95 % bootstrap interval.",
              "Dot plot of answer accuracy with confidence intervals for five systems at two retrieval budgets.")
    x0, x1, lo, hi = 290, 650, 76, 96
    fx = lambda v: x0 + (x1 - x0) * (v - lo) / (hi - lo)
    top, row = 118, 44
    order = sorted(s, key=lambda n: -max(c["j_mean"] for k, c in s[n].items() if k.startswith("top_")))
    for v in (80, 85, 90, 95):
        svg.line(fx(v), top - 22, fx(v), top + row * (len(order) - 1) + 22)
        svg.text(fx(v), top + row * (len(order) - 1) + 42, f"{v} %", size=11.5, fill="ink2", anchor="middle")
    # legend: the two retrieval budgets, told apart by fill, not by hue
    svg.dot(x0 + 6, 82, "ink2", r=5)
    svg.text(x0 + 18, 86, "top 20 items", size=12, fill="ink2")
    svg.dot(x0 + 118, 82, "ink2", r=5, hollow=True)
    svg.text(x0 + 130, 86, "top 100 items (full context: everything)", size=12, fill="ink2")
    for i, name in enumerate(order):
        y = top + i * row
        svg.text(28, y + 4, NAMES[name], weight=600 if name in OURS else 400)
        values = []
        for cut, off, hollow in (("top_20", -7, False), ("top_100", 7, True), ("top_100000", 7, True)):
            if cut not in s[name]:
                continue
            j, (clo, chi) = 100 * s[name][cut]["j_mean"], [100 * v for v in s[name][cut]["j_bootstrap_ci95"]]
            svg.line(fx(clo), y + off, fx(chi), y + off, stroke=color(name), width=1.5, cap="round")
            svg.dot(fx(j), y + off, color(name), r=5, hollow=hollow)
            values.append(f"{j:.1f}")
        svg.text(x1 + 22, y + 4, " / ".join(values) if len(values) > 1 else f"– / {values[0]}", size=12, fill="ink2")
    svg.text(x1 + 22, 86, "top 20 / top 100", size=11.5, fill="ink2")
    return svg.done()


def write_cost(d: dict, theme: dict) -> str:
    u, st, cost = d["usage"], d["storage"], d["summary"]["cost_usd_by_label"]
    chat = lambda label: u[label]["chat/completions:gpt-4o-mini"]["prompt_tokens"] / 1e6
    panels = [
        ("Model input to write memory", "million tokens", chat("mem0"), chat("memoryhub"), lambda v: f"{v:.1f} M"),
        ("Memories stored", "10 conversations, 5,882 turns", st["mem0_memories"], st["memoryhub_memories"],
         lambda v: f"{v:,.0f}"),
        ("Metered cost of writing", "US dollars", cost["mem0"], cost["memoryhub"], lambda v: f"${v:.2f}"),
    ]
    svg = Svg(246, theme, "What it costs to write memory",
              "Same 10 conversations, same models. Tokens and cost of Memory Hub cover two ingestions (both modes); "
              "mem0, one.",
              "Bar charts comparing mem0 and Memory Hub on input tokens, memories stored and write cost.")
    pw, gap, left = 228, 30, 28
    for i, (title, unit, a, b, fmt) in enumerate(panels):
        px = left + i * (pw + gap)
        svg.text(px, 98, title, weight=600)
        svg.text(px, 115, unit, size=11.5, fill="ink2")
        bx, bw = px + 84, pw - 84 - 62
        svg.line(bx, 130, bx, 222, stroke="axis")
        for k, (label, v, col) in enumerate((("mem0", a, "muted"), ("Memory Hub", b, "accent"))):
            y = 142 + k * 40
            svg.text(bx - 10, y + 16, label, size=12, anchor="end", weight=600 if col == "accent" else 400)
            w = max(bw * v / max(a, b), 3)
            svg.bar(bx, y, w, 24, col)
            svg.text(bx + w + 8, y + 16, fmt(v), size=12, fill="ink2")
    return svg.done()


def latency(d: dict, theme: dict) -> str:
    s = d["summary"]["systems"]
    svg = Svg(318, theme, "Search latency, before and after the fix the study led to",
              "Median time of one search for 100 items, 10 conversations in parallel, query embedding included "
              "(log scale).",
              "Dot plot of median search latency for four systems, with Memory Hub before and after a fix.")
    x0, x1, lo, hi = 290, 740, 200, 40000
    fx = lambda v: x0 + (x1 - x0) * math.log(v / lo) / math.log(hi / lo)
    top, row = 122, 42
    rows = ["memoryhub", "memoryhub-tx", "mem0", "rag"]
    for v, lab in ((250, "0.25 s"), (500, "0.5 s"), (1000, "1 s"), (2500, "2.5 s"), (5000, "5 s"), (10000, "10 s"),
                   (25000, "25 s")):
        svg.line(fx(v), top - 22, fx(v), top + row * (len(rows) - 1) + 22)
        svg.text(fx(v), top + row * (len(rows) - 1) + 42, lab, size=11.5, fill="ink2", anchor="middle")
    svg.dot(x0 + 6, 84, "ink2", r=5, hollow=True)
    svg.text(x0 + 18, 88, "as first measured", size=12, fill="ink2")
    svg.dot(x0 + 150, 84, "ink2", r=5)
    svg.text(x0 + 162, 88, "after the fix (other systems: single measurement)", size=12, fill="ink2")
    for i, name in enumerate(rows):
        y = top + i * row
        svg.text(28, y + 4, NAMES[name], weight=600 if name in OURS else 400)
        first = s[name]["retrieval"]["search_ms_p50"]
        rerun = s[name].get("retrieval_rerun", {}).get("search_ms_p50")
        if rerun is None:
            svg.dot(fx(first), y, color(name))
            svg.text(fx(first) + 12, y + 4, f"{first / 1000:.2f} s", size=12, fill="ink2")
        else:
            svg.line(fx(rerun), y, fx(first), y, stroke=color(name), width=2, cap="round")
            svg.dot(fx(first), y, color(name), hollow=True)
            svg.dot(fx(rerun), y, color(name))
            svg.text(fx(rerun) - 12, y + 4, f"{rerun / 1000:.2f} s", size=12, fill="ink2", anchor="end")
            svg.text(fx(first) + 12, y + 4, f"{first / 1000:.1f} s", size=12, fill="ink2")
    return svg.done()


FIGURES = {"accuracy-vs-context": accuracy_vs_context, "accuracy": accuracy_intervals, "write-cost": write_cost,
           "latency": latency}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--run", required=True, help="published run directory")
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    d = {k: json.load(open(os.path.join(a.run, f"{k}.json"))) for k in ("summary", "usage", "storage")}
    os.makedirs(a.out, exist_ok=True)
    for name, draw in FIGURES.items():
        for mode, theme in THEMES.items():
            path = os.path.join(a.out, f"{name}-{mode}.svg")
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(draw(d, theme))
            print(path)


if __name__ == "__main__":
    main()
