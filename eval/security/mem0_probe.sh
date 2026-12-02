#!/usr/bin/env bash
# eval/security/mem0_probe.sh — the same question as rls_probe.sh, asked of mem0 OSS:
# what does a query that forgets its user filter reach?
#
# mem0 separates users with application filters (user_id, agent_id, run_id) over
# one shared vector collection. This probe runs one unfiltered scroll against
# the Qdrant behind the study's mem0 server (project "mem0locomo", started by
# eval/locomo/study.sh mem0-up) and counts how many users' memories come back.
#
#   eval/security/mem0_probe.sh
set -euo pipefail
cd "$(dirname "$0")/../locomo/.work/memory-benchmarks"
docker compose -p mem0locomo exec -T mem0 python -I -c '
import json, urllib.request as u
base = "http://qdrant:6333"
cols = [c["name"] for c in json.load(u.urlopen(base + "/collections"))["result"]["collections"]]
print("collections:", ", ".join(cols))
for name in cols:
    users, points, unowned, offset = set(), 0, 0, None
    while True:
        body = {"limit": 1000, "with_payload": ["user_id"], **({"offset": offset} if offset else {})}
        req = u.Request(f"{base}/collections/{name}/points/scroll", data=json.dumps(body).encode(),
                        headers={"content-type": "application/json"})
        res = json.load(u.urlopen(req))["result"]
        for p in res["points"]:
            uid = (p.get("payload") or {}).get("user_id")
            points += 1
            if uid is None:
                unowned += 1
            else:
                users.add(uid)
        offset = res.get("next_page_offset")
        if not offset:
            break
    print(f"{name}: one unfiltered scroll returned {points} points from {len(users)} users"
          + (f" ({unowned} points without user_id)" if unowned else ""))
'
