# Memory Hub: a technical study of long-term memory for multi-tenant agents

Status: results of the run of 2026-12-01 and 2026-12-02. Everything needed to repeat it is in
[`eval/locomo/`](https://github.com/jesuscorner/memory-hub/tree/main/eval/locomo) and [`eval/security/`](https://github.com/jesuscorner/memory-hub/blob/main/eval/security/rls_probe.sh).

## Abstract

Memory Hub is a self-hosted memory service for multi-tenant agents. This
study measures it on the LoCoMo benchmark (10 conversations, 1,540 questions)
against mem0 OSS 2.2.1, a naive retrieval baseline and full context, with
mem0's own harness, the same models for every system (gpt-4o-mini,
text-embedding-3-large), metered cost and repeated judge passes. It also
tests tenant isolation at the database level with deliberately wrong queries.

Main results. (1) Memory Hub's extracted memories alone answer 80.4 % of the
questions with 20 retrieved items, 6.1 points below mem0 (95 % CI −8.4 … −3.9),
while writing memory for about a tenth of the cost and storing a seventh of
the items. (2) When session transcripts are stored as well, Memory Hub reaches
92.6 %, 6.1 points above mem0 (+4.2 … +7.9) and level with full context
(91.5 %), at 14 times mem0's context size. (3) A naive baseline of one
embedding per turn scores 92.3 % with about 1,100 tokens of context: on this
benchmark and judge, no memory system beats it. (4) All 14 isolation checks
pass: a query bug in the API cannot read or modify another workspace, because
Postgres Row-Level Security refuses. (5) The study exposed a quadratic-time
defect in Memory Hub's ranking that made searches for 100 items take 10
seconds; the fix brings them to 0.4 s and is part of this change.

The total metered cost of the study was $57.

![Accuracy against the context each question costs, five systems](./assets/study/accuracy-vs-context-light.svg#gh-light-mode-only)
![Accuracy against the context each question costs, five systems](./assets/study/accuracy-vs-context-dark.svg#gh-dark-mode-only)

## 1. Introduction and objectives

An agent that works for several people, or several agents that work for one
organisation, need memory that outlives the context window. Two requirements
pull in different directions. The memory must be **useful**: the right facts
come back when they are needed, at a cost and latency a production agent can
afford. The memory must also be **contained**: what one tenant, workspace or
agent stores must never reach another, even when the application has a bug.

Public memory systems are usually compared on the first requirement only, and
with numbers each vendor measured on its own setup. This study measures both
requirements on Memory Hub with a protocol that can be repeated by anyone. It
answers three questions:

- **Q1, accuracy.** On the LoCoMo long-conversation benchmark, how does Memory
  Hub compare with mem0 (the most used open-source memory layer), with a naive
  retrieval baseline and with giving the whole conversation to the model, when
  every system uses the same models, prompts, judge and retrieval budget?
- **Q2, cost.** What does each system spend to write and to read memory, in
  tokens, money, latency and context size?
- **Q3, isolation.** Which isolation properties hold at the database level when
  the application layer is assumed to be buggy?

## 2. State of the art

Consulted on 2026-12-01. Figures are the ones each project publishes unless
stated otherwise.

### 2.1 Benchmarks

**LoCoMo** (Maharana et al., ACL 2024, [arXiv:2402.17753](https://arxiv.org/abs/2402.17753))
contains very long conversations between two simulated speakers, about 300
turns and 9k tokens each over up to 35 sessions. The public file
`locomo10.json` holds 10 conversations and 1,986 questions in five categories.
In mem0's harness the mapping is: 1 multi-hop (282), 2 temporal (321),
3 open-domain (96), 4 single-hop (841) and 5 adversarial (446). Category 5 has
no reference answer and is excluded by mem0 and Zep alike, which leaves 1,540
scored questions.

LoCoMo has known weaknesses. Each conversation (16k to 26k tokens) fits in the
context of a current model, so full context is a strong baseline. There are no
knowledge-update questions. A third-party audit reports wrong reference answers
for 99 of the 1,540 questions (6.4 %), and a gpt-4o-mini judge that accepts most
wrong answers that stay on topic ([audit](https://github.com/dial481/locomo-audit);
not reproduced here). Absolute scores should therefore be read with care;
**differences between systems measured with the same judge** are the meaningful
quantity.

**LongMemEval** (Wu et al., ICLR 2025, [arXiv:2410.10813](https://arxiv.org/abs/2410.10813))
has 500 questions over five abilities (extraction, multi-session reasoning,
temporal reasoning, knowledge updates, abstention), with haystacks of about
115k tokens (S) or 1.5M tokens (M). It is left as future work (§9).

### 2.2 Systems

| System | Storage | Write path | Retrieval | Tenant isolation (as documented) | Licence | Published LoCoMo J |
|---|---|---|---|---|---|---|
| **mem0** | 22 vector stores (Qdrant default) | LLM extraction per message; v3 is add-only | semantic + BM25 + entity match, fused | application filters (`user_id`, `agent_id`, `run_id`); no database enforcement documented | Apache-2.0, open core | 66.9 (paper, gpt-4o-mini); 92.5 (managed platform, top-200) |
| **Graphiti / Zep** | Neo4j, FalkorDB, Neptune | LLM per episode into a bi-temporal graph; contradictions invalidate edges | cosine + BM25 + BFS, RRF/MMR/cross-encoder | `group_id`; the reference servers "do not authenticate callers" | Apache-2.0; Zep is SaaS | 75.1 (Zep's blog) vs 66.0 (measured by mem0) |
| **Letta** | Postgres + pgvector | the agent edits its own memory blocks | agent tools | shared server password; identities and tags | Apache-2.0 (legacy server) | 74.0 (filesystem approach) |
| **Cognee** | relational + vector + graph | LLM into a knowledge graph | routed graph/vector | authenticated API; a separate store per user and dataset | Apache-2.0 | not published |
| **Supermemory** | closed server binary | facts, contradictions, expiry | hybrid | `containerTag` inside one API key | MIT client, closed server | "#1" without a number |
| **claude-mem**, **basic-memory** | SQLite (+Chroma) / Markdown | agent compression / manual notes | FTS + vector | local, single user | Apache-2.0 / AGPL-3.0 | not published |

Three observations frame this study:

1. **Published scores are not comparable.** The answer model, the judge, the
   answer prompt, the retrieval budget and even managed platform versus open
   source change from one report to the next. mem0's own harness now defaults
   to `gpt-5` as answerer and judge, while its paper used `gpt-4o-mini`. Zep and
   mem0 publicly dispute each other's configuration. The only fair comparison is
   to rerun every system under one protocol and publish it.
2. **Hybrid retrieval is the norm.** Lexical plus vector search with rank
   fusion is used by mem0 v3, Graphiti, basic-memory and Supermemory. It is not
   a differentiator by itself.
3. **Isolation is mostly left to the integrator.** No reviewed system documents
   database-enforced tenant isolation (such as Postgres Row-Level Security) or
   binds an agent's identity to its credential. Cognee isolates physically, with
   one store per dataset.

## 3. System under study

Memory Hub is a self-hosted memory service: an HTTP API (Bun), an asynchronous
worker, Postgres 18 with pgvector as the source of truth, and an optional Qdrant
recall index. The README describes the architecture; this section covers
only what the study exercises.

**Write path.** Clients append conversation turns to a conversation
(`POST /conversations/{id}/turns`, idempotent by `event_id`). Closing a
conversation enqueues two jobs: a summary and a memory extraction. Extraction
reads the turns in windows of up to 12,000 characters and asks the chat model
for at most 12 memories per window. Each memory carries importance and
confidence, and candidates below 0.55 importance or 0.65 confidence are
dropped. Every new memory is then deduplicated by content hash, classified and
embedded. Contradictions with existing memories are detected later by a
periodic batch job. Documents
(`POST /documents`) are extracted, chunked and embedded separately. The LLM is
called **once per closed conversation window**, not once per message.

**Read path.** `POST /search` fuses Postgres full-text search and vector recall
with Reciprocal Rank Fusion, then adjusts for recency, confidence, importance,
pinning and temporal validity. Vectors are stored at full dimension plus a
1024-d Matryoshka `halfvec` slice. HNSW over the slice finds candidates, and
exact cosine over the full vector re-ranks them. The search can include document
chunks (`include_documents`).

**Security model.** Every token belongs to one tenant and one user. Every
non-admin request names a workspace the user must belong to. A token can be
bound to a workspace and to an agent. The API connects to Postgres as
`memory_hub_api`, a login role that is neither superuser nor `BYPASSRLS` and
owns no table. Every request runs in a transaction that sets tenant, user,
workspace and agent as transaction-local settings, and RLS policies enforce
them on every content table. Handlers also filter explicitly. RLS is therefore
a **second wall**: it decides what a buggy query can reach.

## 4. Threat model and security analysis

**Assets.** Memories, conversation turns, documents and their chunks,
embeddings and derived data (entities, topics, summaries).

**Adversaries considered.**

- A1: an authenticated member of workspace A who tries to read or change
  workspace B in the same tenant.
- A2: a client of another tenant.
- A3: **a bug in the API**: a missing `WHERE`, a handler that forgets to set the
  scope, a scope variable set from client input.
- A4: an agent that tries to act as another agent in the same workspace.

**Out of scope.** The database owner and the worker (trusted, not
network-exposed), the host, and the model provider. Prompt injection into
memories is also out of scope: it is an application concern, which Memory Hub
mitigates only by keeping derived data limited to shared memories.

A1, A2 and A4 are handled in the application layer (token, membership and
agent-binding checks) and are covered by the project's test suite. This study
targets **A3**, the case most systems leave undefended. The probe
[`eval/security/rls_probe.sh`](https://github.com/jesuscorner/memory-hub/blob/main/eval/security/rls_probe.sh) connects as the
API role and runs deliberately wrong queries inside rolled-back transactions,
on the database populated by the LoCoMo run. Each property is checked against
a superuser count; a positive control shows that the zero counts are not
vacuous. Results are in §7.4.

## 5. Testbed and methodology

### 5.1 Systems compared

| Label | Configuration |
|---|---|
| `memoryhub` | One workspace per LoCoMo conversation, one Memory Hub conversation per LoCoMo session, closed when the next session starts. Search over memories only. |
| `memoryhub-tx` | As above, plus each session transcript stored as a document, so search returns memories and raw chunks. |
| `mem0` | mem0 OSS 2.2.1 server with Qdrant 1.20.2, through the harness's own client. |
| `rag` | One embedding per turn, cosine top-k. No LLM at write time. |
| `full` | The whole conversation is given to the answer model. It is the reference ceiling. |

### 5.2 What is fixed for every system

- **Harness.** [mem0ai/memory-benchmarks](https://github.com/mem0ai/memory-benchmarks)
  at commit `4b61c5d` (Apache-2.0). It handles dataset parsing, ingestion order
  (one turn per call), the answer prompt, the category-specific judge prompt
  with evidence, and the metrics. Using the competitor's own harness removes the
  suspicion that the protocol favours Memory Hub.
- **Dataset.** `locomo10.json`, SHA-256 `79fa87e9…ff4`, categories 1 to 4,
  1,540 questions.
- **Models.** `gpt-4o-mini` (`gpt-4o-mini-2024-07-18`) for extraction,
  answering and judging, as in the mem0 paper. `text-embedding-3-large` for
  every embedding in every system. Memory Hub stores 4096-d vectors, so a proxy
  pads the 3072-d vectors with zeros. Padding leaves cosine similarity
  unchanged, and the 1024-d Matryoshka slice is a valid truncation for this
  model.
- **Retrieval budget.** The top 20 and top 100 items per question. Memory Hub's
  API caps `k` at 100, so the larger budget used in recent mem0 reports (top 200)
  is not used for any system.
- **Dates.** Every system receives the same turn text,
  `"[<session date>] Speaker: text"`, and the session date as the item date shown
  to the answerer. mem0 OSS rejects its `timestamp` argument as a platform-only
  feature, and the harness drops it silently. Memory Hub has no event-time
  field either. Both adapters carry the date the same way: in the text, plus
  the date of the item.
- **Metering.** All model traffic goes through one proxy that holds the only
  real API key, counts tokens per system and model, and stops at a spending
  limit.

### 5.3 Repetitions and statistics

Retrieval (ingestion and search) runs once per system. The answer and judge
steps are the only stochastic parts with a fixed retrieval. They run in **two
passes** for `memoryhub`, `mem0` and `rag`, and in one pass for `memoryhub-tx`
and `full`, whose long contexts make a pass several times more expensive. The
spending cap of the study key set these numbers. The report gives,
for each system and cutoff:

- J, the share of answers the judge marks correct, as the mean over passes with
  a 95 % t-interval;
- a 95 % bootstrap interval over questions (5,000 resamples);
- token F1 against the reference answer;
- J by category;
- **paired** bootstrap differences between systems on the same questions, with a
  two-sided bootstrap p-value.

Search latency is measured by the harness around the search call alone: date
look-ups and job waiting are done before timing starts. Context size is
characters / 4 of the retrieved items, an approximation.

### 5.4 Deviations from the published harness

All deviations are in code under `eval/locomo/`:

- The harness's mem0 wrapper targets an unreleased mem0 branch. A patch passes
  `user_id` as a filter and the result count as `top_k`, which is the mem0ai 2.x
  API, and maps the session date from metadata to `created_at`.
- The answer and judge model is `gpt-4o-mini` instead of the harness default
  `gpt-5`.
- mem0 telemetry is disabled.

## 6. Results: accuracy

J is the share of answers the judge marks correct. Intervals are 95 % bootstrap
intervals over the 1,540 questions. The full tables, including F1 and the
interval over passes, are generated by `./study.sh report`.

### 6.1 Overall

![Correct answers by system at top 20 and top 100, with 95 % intervals](./assets/study/accuracy-light.svg#gh-light-mode-only)
![Correct answers by system at top 20 and top 100, with 95 % intervals](./assets/study/accuracy-dark.svg#gh-dark-mode-only)

| System | Passes | J at top 20 | 95 % CI | J at top 100 | 95 % CI |
|---|---|---|---|---|---|
| Naive RAG (one chunk per turn) | 2 | 92.3 | 91.1–93.6 | **93.6** | 92.4–94.6 |
| Memory Hub, memories + transcript | 1 | **92.6** | 91.2–93.9 | 91.7 | 90.3–93.1 |
| Full context (whole conversation) | 1 | – | – | 91.5 | 90.1–92.9 |
| mem0 OSS 2.2.1 | 2 | 86.5 | 84.9–88.2 | 90.5 | 89.0–91.9 |
| Memory Hub, memories only | 2 | 80.4 | 78.5–82.3 | 82.5 | 80.7–84.3 |

The two passes of each system differ by at most 0.9 points (Memory Hub
80.6 / 80.2 and 82.4 / 82.7; mem0 86.4 / 86.6 and 90.4 / 90.6; RAG 92.8 / 91.9
and 93.8 / 93.3), so answer and judge noise is small next to the differences
between systems.

### 6.2 By category

| System | Cutoff | Multi-hop (282) | Temporal (321) | Open-domain (96) | Single-hop (841) |
|---|---|---|---|---|---|
| Naive RAG | top 20 | 92.6 | 88.6 | 88.0 | 94.2 |
| Memory Hub, memories + transcript | top 20 | 93.6 | 83.5 | 89.6 | 96.1 |
| mem0 OSS | top 20 | 89.2 | 73.1 | 84.9 | 91.0 |
| Memory Hub, memories only | top 20 | 87.4 | 69.2 | 74.5 | 83.0 |
| Naive RAG | top 100 | 94.9 | 89.7 | 85.9 | 95.5 |
| Memory Hub, memories + transcript | top 100 | 94.3 | 80.4 | 88.5 | 95.5 |
| mem0 OSS | top 100 | 93.1 | 74.6 | 88.0 | 96.0 |
| Memory Hub, memories only | top 100 | 88.8 | 72.3 | 78.6 | 84.8 |
| Full context | all | 94.7 | 82.6 | 87.5 | 94.3 |

Temporal questions separate the systems most. The systems that keep the
original text (RAG, transcript mode, full context) score 80 to 90; the two that
answer from extracted memories score 69 to 75.

### 6.3 Paired differences

Differences on the same 1,540 questions, in points of J, with a paired
bootstrap interval. An interval that excludes zero is marked **bold**.

| Comparison | Top 20 | Top 100 |
|---|---|---|
| Memory Hub (memories) − mem0 | **−6.1** (−8.4 … −3.9) | **−8.0** (−10.0 … −5.8) |
| Memory Hub (memories) − naive RAG | **−11.9** (−14.0 … −9.9) | **−11.0** (−12.9 … −9.1) |
| Memory Hub (transcript) − Memory Hub (memories) | **+12.2** (+10.2 … +14.2) | **+9.2** (+7.1 … +11.1) |
| Memory Hub (transcript) − mem0 | **+6.1** (+4.2 … +7.9) | +1.2 (−0.3 … +2.8) |
| Memory Hub (transcript) − naive RAG | +0.3 (−1.2 … +1.8) | **−1.9** (−3.2 … −0.5) |
| Memory Hub (transcript) − full context | +1.1 (−0.5 … +2.7) | +0.2 (−1.4 … +1.8) |
| mem0 − full context | **−5.0** (−6.9 … −3.1) | −1.0 (−2.7 … +0.6) |
| Naive RAG − full context | +0.8 (−0.6 … +2.3) | **+2.1** (+0.7 … +3.5) |

## 7. Results: cost, latency and isolation

### 7.1 Cost of writing memory

![Input tokens, memories stored and metered cost of writing memory, mem0 against Memory Hub](./assets/study/write-cost-light.svg#gh-light-mode-only)
![Input tokens, memories stored and metered cost of writing memory, mem0 against Memory Hub](./assets/study/write-cost-dark.svg#gh-dark-mode-only)

| | mem0 OSS | Memory Hub |
|---|---|---|
| LLM calls at write time | 6,301, one per turn | 7,708: one extraction per session window, one short classification per memory, summaries |
| Chat input tokens | 54.1 M | 3.5 M |
| Chat output tokens | 0.51 M | 0.51 M |
| Metered cost | $8.50 | $0.91 |
| Items stored for the 10 conversations | 9,526 memories | 1,410 memories |
| Items per conversation turn | 1.62 | 0.24 |

Both columns include one extra validation ingestion of conversation 0. The
Memory Hub column covers **both** modes (two full ingestions, plus fact
extraction from the transcript documents) and the query embeddings of three
search runs, so the real gap for one ingestion is wider than the 9.4× shown.
mem0 sends the growing set of related memories to the model on every turn,
which is where its 54 M input tokens come from.

The same numbers explain §6: mem0 keeps 6.8 times more memories. Memory Hub's
extractor returns at most 12 memories per 12,000-character window and drops
those under its importance and confidence thresholds. On a benchmark whose
questions ask for small details (a pet's name, the title of a book), that
compression loses the answer. The largest gap to mem0 is on single-hop
questions (83.0 against 91.0 at top 20).

**Dates in the stored memories.** Every system received each turn prefixed with
its session date, all between 2022 and 2024. In mem0, 632 of the 9,526 memories
(6.6 %) carry a date in 2025–2027, such as "Evan finished a painting of a sunset
around December 1, 2026". mem0 OSS resolves "yesterday" against the day of
ingestion; the event-time argument that would fix this is rejected by the
open-source server as a platform feature. In Memory Hub, 0 of the 1,410
memories carry such a date. Even so, Memory Hub scores lower on temporal
questions, because it more often has no memory of the event at all.

### 7.2 Cost of reading memory

| System | Context at top 20 (≈ tokens) | Context at top 100 (≈ tokens) |
|---|---|---|
| Memory Hub, memories only | 451 | 2,239 |
| mem0 OSS | 693 | 3,430 |
| Naive RAG | 1,071 | 5,027 |
| Memory Hub, memories + transcript | 9,971 | 29,306 |
| Full context | – | 23,273 |

The transcript mode buys its accuracy with context. Each session transcript
was stored as one document, and Memory Hub kept each as a single chunk of about
1,000 tokens. On average 9 of the top 20 results are such chunks. At top 100
the mode returns more text than the conversation itself, because memories
repeat what the chunks say, and it scores the same as full context (+0.2).
At top 20 it uses 43 % of the conversation, 14 times the context of mem0 and
9 times that of naive RAG.

Per token of context, naive RAG is the most efficient system on this
benchmark: 92.3 % with about 1,100 tokens.

### 7.3 Search latency, and a defect the study found

![Median search latency per system, with Memory Hub before and after the fix](./assets/study/latency-light.svg#gh-light-mode-only)
![Median search latency per system, with Memory Hub before and after the fix](./assets/study/latency-dark.svg#gh-dark-mode-only)

Latency is measured by the harness around the search call, with 10
conversations processed in parallel, and includes the query embedding (about
250 ms through the proxy).

| System | p50 (ms) | p95 (ms) |
|---|---|---|
| Memory Hub, memories only: as first measured | 10,528 | 11,836 |
| Memory Hub, memories + transcript: as first measured | 26,349 | 38,616 |
| mem0 OSS | 592 | 794 |
| Naive RAG (pure-Python cosine) | 931 | 1,109 |
| **Memory Hub, memories only: after the fix** | **420** | **562** |
| **Memory Hub, memories + transcript: after the fix** | **937** | **1,264** |

The first measurement exposed a real defect. The diversity step of the ranker
(greedy Maximal Marginal Relevance, `plugin/src/rank.ts`) recomputed the cosine
similarity of every candidate against every selected item at every step:
O(k²·n·d). At the default `k = 10` this is invisible. At `k = 100` the API
re-orders up to 200 candidates of 1,024 dimensions, and the step alone took
about 2.5 seconds of CPU per search. The API runs on one thread, so concurrent
searches queued behind each other, which is how the median reached 10 seconds.

The fix keeps, for each candidate, its highest similarity to the items selected
so far, updates it only against the newest pick, and computes each vector norm
once: O(k·n·d). The cosine formula is unchanged, so the picks are identical. On
200 candidates the step drops from 2,505 ms to 24 ms. A new test
(`plugin/test/mmr.test.ts`) checks that the new code selects exactly the same
items, in the same order, as the old code on random inputs that include
duplicate vectors, zero vectors, near-ties and items without a vector.

**Do the accuracy numbers still hold?** Accuracy in §6 was measured on the
retrieval produced before the fix. Three checks say the fix changes speed, not
results:

- The unit test above: identical picks, including on near-ties.
- An A/B test on the study database with the worker paused: 50 questions (25
  per mode) run against the old and the new code. The top 20 results contain
  the same items in 50 of 50 questions. The full order of 100 is identical in
  45 to 47 of 50, and two runs of the *same* code agree in 44 of 50.
- The cause of that residual difference is outside Memory Hub: the embedding
  API is not fully deterministic. In 15 repeated calls (three texts, five
  repeats each), one
  returned a vector that differed by up to 10⁻⁴, enough to flip near-ties far
  down the list.

Finally, all 1,540 searches of each mode were run again with the fixed code, a
day after the judged run. In memories mode the top 20 list is identical for
1,530 questions and overlaps 99.99 % on average. In transcript mode the top 20
overlaps 97.2 % on average and is identical for 815 questions. That mode kept
changing for a second reason, which is a limitation of its own: entity
extraction runs as a background batch of 25 memories every 20 minutes, entity
matches boost the ranking, and the batch was still working through the 4,269
memories of that mode. The accuracy of §6 describes the state at the time of
the judged run.

### 7.4 Isolation under a buggy application

`eval/security/rls_probe.sh` ran on the database the study produced: 5,781
memories in 21 workspaces of one tenant. The probe user belongs to workspace A
only. Every statement runs as the API's database role.

| # | Deliberately wrong query | Expected | Observed |
|---|---|---|---|
| P0 | (role check) API role can log in, is not superuser, has no `BYPASSRLS` | yes / no / no | yes / no / no |
| P1 | The handler forgot to set the scope: `SELECT count(*) FROM memories` | 0 | 0 |
| P2 | No `WHERE` clause: which workspaces come back? | A only | A only |
| P3 | No `WHERE` clause: how many rows? | 522 (A's readable rows) | 522 |
| P4 | Explicit filter on workspace B | 0 | 0 |
| P5 | Tenant id spoofed in the session settings | 0 | 0 |
| P6 | Workspace setting spoofed to B | 0 | 0 |
| P7 | `UPDATE` of every row of B | 0 rows | 0 rows |
| P8 | `DELETE` of every row of B | 0 rows | 0 rows |
| P9 | `INSERT` into B | rejected | rejected by RLS |
| P10 | B's conversation turns (675 exist) | 0 | 0 |
| P11 | B's document chunks (28 exist) | 0 | 0 |
| C1 | Control: A's own turns are visible | 681 | 681 |
| C2 | Control: A's shared chunks are visible | 30 | 30 |

All 14 checks pass. A query bug in the API cannot read or change another
workspace, because the database refuses, not because the handler was careful.

For comparison, `eval/security/mem0_probe.sh` asks the same question of the
mem0 deployment used in this study. mem0 keeps every user's memories in one
vector collection and separates them with a filter the application adds. One
scroll without that filter returned 10,258 memories from 11 users. This is
mem0's documented model, not a vulnerability: isolation there is the
integrator's job. The probe shows what each design leaves to the application.

## 8. Discussion

### 8.1 Answers to the three questions

**Q1, accuracy.** With its default extraction, Memory Hub's memories alone
answer 80.4 % (top 20) and 82.5 % (top 100) of LoCoMo, 6.1 and 8.0 points below
mem0 OSS. Storing the session transcripts as documents as well raises it to
92.6 % and 91.7 %: 6.1 points above mem0 at top 20, level with mem0 at top 100,
and level with naive RAG and with full context. No memory system, Memory Hub
included, beats one embedding per turn on this benchmark.

**Q2, cost.** Memory Hub writes memory for about a tenth of mem0's cost and
stores a seventh of the items. Its memories-only context is the smallest of
all systems. Its transcript mode is the most expensive reader after full
context. After the fix of §7.3 its search latency is 0.4 s for memories and
0.9 s with transcripts, against 0.6 s for mem0.

**Q3, isolation.** All 14 database-level properties hold on the real data. Of
the systems reviewed in §2, none documents an equivalent guarantee.

### 8.2 Advantages and limitations

Advantages shown by the measurements:

- **Tenant isolation enforced by the database**, verified with wrong queries
  rather than asserted.
- **Cheap writes.** Extraction reads each session window once, instead of
  sending related memories to the model on every turn: 15 times fewer input
  tokens than mem0, for two ingestions against one.
- **Correct dates in what it stores.** No memory carries the ingestion year;
  6.6 % of mem0's do.
- **Raw text and memories in one search.** The transcript mode reaches the
  benchmark ceiling without a second system.

Limitations shown by the measurements:

- **Extraction is too lossy for detail questions.** 0.24 memories per turn
  against 1.62 in mem0, and 8 points less accuracy. This is the main result
  against Memory Hub and the first thing to improve.
- **Document chunks are too coarse for conversations.** A session becomes one
  1,000-token chunk, so the transcript mode spends 14 times mem0's context.
  Turn-sized chunks would likely keep the accuracy at a fraction of the tokens,
  as naive RAG shows; this was not measured.
- **Search cost grew quadratically with `k`** until this study found it
  (§7.3). The API also caps `k` at 100.
- **Background enrichment is slow to catch up.** Entity extraction handles 25
  memories per 20-minute batch, so a bulk import waits hours for it.
- **No event time.** Memories are dated by ingestion. The ranking's recency
  decay therefore acts on ingestion time, which is meaningless for a
  conversation loaded in one batch.
- **Temporal questions** remain the weakest category for both memory systems.

A reader choosing a system should also note what the benchmark says about the
whole field: a 2024 benchmark whose conversations fit in context, scored by a
lenient judge, no longer separates memory systems from a plain vector search.
The published "state of the art" figures around 92 % are at the level of the
naive baseline measured here.

### 8.3 Threats to validity

- **Single judge model.** gpt-4o-mini is lenient, and LoCoMo has wrong
  reference answers (§2.1). Both effects apply equally to every system, so they
  shift absolute scores more than differences. A stricter judge could reorder
  close results.
- **One dataset.** LoCoMo conversations fit in context. Results may not
  transfer to histories far larger than the context window, which is where
  memory matters most (see LongMemEval, §9).
- **Retrieval is not bit-reproducible.** The embedding API returns slightly
  different vectors for the same text now and then, and Memory Hub's background
  entity extraction was still in progress (§7.3). A rerun gives nearly the
  same top results, but not always the same order.
- **Derived data was barely built.** When retrieval ran, entities had been
  extracted from only a small share of the memories (49 entity mentions for
  1,410 memories in memories mode). The study therefore measures Memory Hub
  almost without its entity boost; a system left running for a day would rank
  somewhat differently.
- **One ingestion per system.** Extraction is stochastic, so a second ingestion
  would give slightly different memories. Repeating the answer and judge steps
  captures answer variance, not extraction variance.
- **Open-source mem0, not the managed platform.** mem0's platform includes
  proprietary optimisations and an event-time field. The numbers here describe
  what a self-hoster gets.
- **Memory Hub settings are defaults.** Nothing was tuned on LoCoMo: no change
  to the extraction prompt, limits or ranking weights. This is fair to the
  product as shipped, but it is not its best possible score.
- **The author built the system under study.** This is why the competitor's
  harness, pinned versions, a metering proxy, raw outputs and a single command
  to rerun everything are part of the study.

## 9. Future work

- LongMemEval S and M, where histories exceed the context window and
  knowledge updates are tested.
- An event-time field for memories (`occurred_at`), separate from ingestion
  time. It would let relative dates ("yesterday") resolve against the
  conversation date rather than through the text.
- Lifting the per-window cap on extracted memories, or making it adaptive, and
  measuring the effect on multi-hop questions.
- A second, stronger judge and a human-checked subset, to bound judge error.
- `k` above 100 and the context-pack endpoint (`POST /context/pack`) with an
  explicit token budget, compared at equal tokens rather than equal items.

## 10. Reproducing the study

See [`eval/locomo/README.md`](https://github.com/jesuscorner/memory-hub/tree/main/eval/locomo). In short: `setup`,
`proxy`, `mh-up`, `mem0-up`, `predict` for each system, three `judge` passes,
`report`, then `rls_probe.sh`. The run needs Docker, `uv`, Python 3.12 and an
OpenAI key. The key is read only by the metering proxy; every other process
gets a random per-run token.
