# LoCoMo study

This folder reproduces the long-term conversational memory study reported in
[docs/STUDY.md](../../docs/STUDY.md). It runs the LoCoMo benchmark against
Memory Hub and against reference systems, with mem0's own evaluation harness,
the same models for every system, and metered cost.

## What is compared

| System | How it is used |
|---|---|
| `memoryhub` | One workspace per LoCoMo conversation. One Memory Hub conversation per session; turns are appended over the HTTP API and the conversation is closed when the next session starts, which triggers memory extraction in the worker. Search: `POST /search` over memories. |
| `memoryhub-tx` | As above, plus each session transcript stored as a text document, so search also covers raw chunks. |
| `mem0` | mem0 OSS 2.2.1 server with Qdrant 1.20.2, through the harness's own client. |
| `rag` | Naive baseline: one embedded chunk per turn, cosine top-k. No LLM at write time. |
| `full` | Upper bound: the whole conversation is given to the answerer. |

## Fixed for every system

- Harness: [mem0ai/memory-benchmarks](https://github.com/mem0ai/memory-benchmarks) at
  `4b61c5d` (Apache-2.0), unchanged except for the compatibility patch described below.
  The harness runs the same dataset parsing, ingestion order (one turn per add call), answer prompt, judge
  prompt (with evidence) and metrics for every system.
- Dataset: `locomo10.json` from [snap-research/locomo](https://github.com/snap-research/locomo),
  SHA-256 `79fa87e9…ff4`, categories 1–4 (1,540 questions; category 5 has no gold answer).
- Models: `gpt-4o-mini` for extraction, answers and judging; `text-embedding-3-large` for
  every embedding. Memory Hub stores 4096-d vectors: the proxy pads the 3072-d vectors with zeros, which
  keeps cosine similarity unchanged. Memory Hub's 1024-d HNSW index uses a Matryoshka
  truncation, and that truncation is valid for this model.
- Retrieval budget: top-20 and top-100 items for each question (Memory Hub's API caps `k` at 100).
- Dates: every system receives the same turn text, `"[<session date>] Speaker: text"`, and the session
  date as the item date shown to the answerer. mem0 OSS rejects its `timestamp` argument as a
  platform-only feature, and the harness dropped it silently. Memory Hub has no event-time field
  either. Both adapters therefore carry the date the same way: mem0 in metadata, Memory Hub through the
  session id.
- Repetitions: retrieval runs once per system. Answer and judge run in 2 passes for `memoryhub`,
  `mem0` and `rag`, and in 1 pass for `memoryhub-tx` and `full`, whose long contexts make a pass
  several times more expensive. The study key's spending cap set these numbers; add passes with
  `./study.sh judge SYSTEM N`. The report gives the mean, a t-interval over passes, a bootstrap
  interval over questions and paired bootstrap differences.

## Deviations from the published harness (all in code here)

- `tools/patch_mem0_server.py`: the harness's mem0 wrapper targets an unreleased mem0 branch.
  The patch passes `user_id` as a filter and the result count as `top_k` (mem0ai 2.x API), and maps the
  session date from metadata to `created_at`.
- The harness's default answerer and judge (`gpt-5`) are replaced with `gpt-4o-mini`, the model of the
  original mem0 paper.
- mem0 telemetry (PostHog) is disabled.

## Running it

Requirements: Docker with Compose, `uv`, Python 3.12, and an OpenAI key in a file
(default `~/.config/memory-hub-estudio/openai-key`, mode 600).

```bash
./study.sh setup            # pinned harness, venv, dataset checksum, mem0 wrapper patch
./study.sh proxy            # metering proxy (container on the "locomo" Docker network)
./study.sh mh-up            # throwaway Memory Hub stack (project "mhlocomo")
./study.sh mem0-up          # mem0 + Qdrant (project "mem0locomo")
for s in memoryhub memoryhub-tx mem0 rag full; do ./study.sh predict $s; done
for n in 1 2; do for s in memoryhub mem0 rag; do ./study.sh judge $s $n; done; done
./study.sh judge memoryhub-tx 1; ./study.sh judge full 1
./study.sh research memoryhub   # optional: search again over the same data (latency rerun)
./study.sh report           # results/report.md and results/summary.json
(cd .work/memoryhub && eval/security/rls_probe.sh | tee ../../results/rls_probe.txt)   # tenant isolation
../security/mem0_probe.sh | tee results/mem0_probe.txt   # the same question asked of mem0
./study.sh export published/$(date +%F)   # compact copy of the run, without retrieved texts
python3 tools/charts.py --run published/$(date +%F) --out ../../docs/assets/study   # figures, light and dark
./study.sh mh-down; ./study.sh mem0-down; ./study.sh proxy-down
```

The OpenAI key is read only by the proxy container. Every other process, including the
systems under test, receives a random per-run proxy token. The proxy meters tokens per system and
model into `results/usage.json`, and it refuses every call once spend reaches `BUDGET_USD`
(default 50). `tools/fake_openai.py` is a deterministic stand-in for dry runs: it tests the
whole pipeline without network access or cost and produces no reported number.

## Published run

[`published/2026-12-02/`](published/2026-12-02/) holds the outputs behind docs/STUDY.md: the
generated report, the summary, the metered usage, both probe outputs and `answers.jsonl.gz`, one
line per system, pass and question with the generated answer and the judge's verdict. The raw
results (every retrieved text, about 2.8 GB) are not in the repository.

The run cost $57 of OpenAI usage, more than four fifths of it in the answer and judge passes.
Set `BUDGET_USD` before `./study.sh proxy` to cap the spend.
