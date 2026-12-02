#!/usr/bin/env python3
"""Draw the architecture diagram of the README as static SVG, light and dark.

  scripts/draw-architecture.py        # writes docs/assets/architecture-{light,dark}.svg

Standard library only. Edit the boxes and arrows below and run it again.
"""
from __future__ import annotations

import os
from html import escape

THEMES = {
    "light": {"surface": "#ffffff", "border": "#e2e2e2", "node": "#f5f6f8", "node_border": "#c9ced6",
              "ink": "#191919", "ink2": "#666666", "edge": "#7d7d7d"},
    "dark": {"surface": "#191919", "border": "#303030", "node": "#242424", "node_border": "#474747",
             "ink": "#efefef", "ink2": "#9c9c9c", "edge": "#9c9c9c"},
}
FONT = 'system-ui, -apple-system, "Segoe UI", Helvetica, Arial, sans-serif'
W, H = 800, 424

# name: (x, y, width, height, title, detail lines)
BOXES = {
    "apps": (28, 24, 220, 52, "Agents and apps", ["SDK, curl"]),
    "mcp": (268, 24, 220, 52, "MCP clients", ["MCP server, stdio or HTTP :7782"]),
    "api": (28, 120, 460, 66, "plugin-host · Bun :7780", ["auth · agent identity · search · context pack"]),
    "qdrant": (572, 120, 200, 66, "Qdrant, optional", ["recall index only,", "falls back to Postgres"]),
    "pg": (28, 232, 460, 52, "Postgres 18 + pgvector", ["source of truth · Row Level Security"]),
    "worker": (28, 330, 460, 70, "worker · Bun",
               ["extract text · chunk · embed · classify · facts and entities",
                "conflicts · topic clusters · decay and TTL · re-embed"]),
    "llm": (572, 337, 200, 56, "OpenAI-compatible API", ["Ollama, OpenRouter, OpenAI"]),
}


def draw(t: dict) -> str:
    out = [
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" role="img" '
        f'aria-label="Architecture: agents and MCP clients call the plugin-host API, which reads and writes Postgres '
        f'under Row Level Security and optionally recalls from Qdrant; a worker takes jobs from Postgres, calls an '
        f'OpenAI-compatible API and syncs Qdrant." font-family=\'{FONT}\'>',
        "<title>Memory Hub architecture</title>",
        f'<defs><marker id="a" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" '
        f'orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="{t["edge"]}"/></marker></defs>',
        f'<rect x="0.5" y="0.5" width="{W - 1}" height="{H - 1}" rx="10" fill="{t["surface"]}" stroke="{t["border"]}"/>',
    ]

    def edge(d: str, dashed: bool = False) -> None:
        dash = ' stroke-dasharray="5 4"' if dashed else ""
        out.append(f'<path d="{d}" fill="none" stroke="{t["edge"]}" stroke-width="1.5"{dash} marker-end="url(#a)"/>')

    def label(x: float, y: float, s: str, anchor: str = "start") -> None:
        out.append(f'<text x="{x}" y="{y}" font-size="11.5" fill="{t["ink2"]}" text-anchor="{anchor}">{escape(s)}</text>')

    edge("M138,76 V119")
    label(148, 102, "HTTP")
    edge("M378,76 V119")
    edge("M258,186 V231")
    label(270, 213, "API database role: Row Level Security applies")
    edge("M488,140 H571", dashed=True)
    label(530, 132, "recall", "middle")
    edge("M228,284 V329")
    label(216, 311, "job queue", "end")
    edge("M288,330 V285")
    label(300, 311, "results")
    edge("M488,348 H530 V168 H571", dashed=True)
    label(540, 262, "sync")
    edge("M488,378 H571")

    for x, y, w, h, title, lines in BOXES.values():
        out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="8" fill="{t["node"]}" '
                   f'stroke="{t["node_border"]}"/>')
        first = y + (h - 17 * len(lines) - 14) / 2 + 13
        out.append(f'<text x="{x + w / 2}" y="{first:.1f}" font-size="13.5" font-weight="600" fill="{t["ink"]}" '
                   f'text-anchor="middle">{escape(title)}</text>')
        for i, line in enumerate(lines):
            out.append(f'<text x="{x + w / 2}" y="{first + 18 + 17 * i:.1f}" font-size="12" fill="{t["ink2"]}" '
                       f'text-anchor="middle">{escape(line)}</text>')
    return "\n".join(out + ["</svg>"]) + "\n"


def main() -> None:
    out_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "docs", "assets")
    os.makedirs(out_dir, exist_ok=True)
    for mode, theme in THEMES.items():
        path = os.path.join(out_dir, f"architecture-{mode}.svg")
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(draw(theme))
        print(os.path.relpath(path))


if __name__ == "__main__":
    main()
