# LoCoMo study results

## Accuracy at top_20 (LLM judge J, %)

| System | Passes | Questions | J overall (95% CI over passes) | J bootstrap 95% CI | F1 | multi-hop | temporal | open-domain | single-hop |
|---|---|---|---|---|---|---|---|---|---|
| Memory Hub (memories) | 2 | 1540 | 80.4 ± 2.5 | 78.5–82.3 | 27.9 | 87.4 | 69.2 | 74.5 | 83.0 |
| Memory Hub (memories + transcript) | 1 | 1540 | 92.6 ± – | 91.2–93.9 | 30.6 | 93.6 | 83.5 | 89.6 | 96.1 |
| mem0 OSS 2.2.1 | 2 | 1540 | 86.5 ± 1.2 | 84.9–88.2 | 29.3 | 89.2 | 73.1 | 84.9 | 91.0 |
| Naive RAG (turn chunks) | 2 | 1540 | 92.3 ± 5.8 | 91.1–93.6 | 31.8 | 92.6 | 88.6 | 88.0 | 94.2 |

## Accuracy at top_100 (LLM judge J, %)

| System | Passes | Questions | J overall (95% CI over passes) | J bootstrap 95% CI | F1 | multi-hop | temporal | open-domain | single-hop |
|---|---|---|---|---|---|---|---|---|---|
| Memory Hub (memories) | 2 | 1540 | 82.5 ± 1.7 | 80.7–84.3 | 26.7 | 88.8 | 72.3 | 78.6 | 84.8 |
| Memory Hub (memories + transcript) | 1 | 1540 | 91.7 ± – | 90.3–93.1 | 29.2 | 94.3 | 80.4 | 88.5 | 95.5 |
| mem0 OSS 2.2.1 | 2 | 1540 | 90.5 ± 1.2 | 89.0–91.9 | 28.5 | 93.1 | 74.6 | 88.0 | 96.0 |
| Naive RAG (turn chunks) | 2 | 1540 | 93.6 ± 3.3 | 92.4–94.6 | 31.5 | 94.9 | 89.7 | 85.9 | 95.5 |

## Accuracy at top_100000 (LLM judge J, %)

| System | Passes | Questions | J overall (95% CI over passes) | J bootstrap 95% CI | F1 | multi-hop | temporal | open-domain | single-hop |
|---|---|---|---|---|---|---|---|---|---|
| Full context | 1 | 1540 | 91.5 ± – | 90.1–92.9 | 31.6 | 94.7 | 82.6 | 87.5 | 94.3 |

## Paired differences (same questions, per-question mean over passes)

| Comparison | Cutoff | Δ J (points) | 95% CI | p (bootstrap) | n |
|---|---|---|---|---|---|
| Memory Hub (memories) − mem0 OSS 2.2.1 | top_20 | -6.1 | -8.4 … -3.9 | 0.000 | 1540 |
| Memory Hub (memories) − Naive RAG (turn chunks) | top_20 | -11.9 | -14.0 … -9.9 | 0.000 | 1540 |
| Memory Hub (memories) − Memory Hub (memories + transcript) | top_20 | -12.2 | -14.2 … -10.2 | 0.000 | 1540 |
| Memory Hub (memories + transcript) − mem0 OSS 2.2.1 | top_20 | +6.1 | +4.2 … +7.9 | 0.000 | 1540 |
| Memory Hub (memories + transcript) − Naive RAG (turn chunks) | top_20 | +0.3 | -1.2 … +1.8 | 0.722 | 1540 |
| Memory Hub (memories) − mem0 OSS 2.2.1 | top_100 | -8.0 | -10.0 … -5.8 | 0.000 | 1540 |
| Memory Hub (memories) − Naive RAG (turn chunks) | top_100 | -11.0 | -12.9 … -9.1 | 0.000 | 1540 |
| Memory Hub (memories) − Memory Hub (memories + transcript) | top_100 | -9.2 | -11.1 … -7.1 | 0.000 | 1540 |
| Memory Hub (memories + transcript) − mem0 OSS 2.2.1 | top_100 | +1.2 | -0.3 … +2.8 | 0.120 | 1540 |
| Memory Hub (memories + transcript) − Naive RAG (turn chunks) | top_100 | -1.9 | -3.2 … -0.5 | 0.006 | 1540 |
| Memory Hub (memories) − Full context | top_20 | -11.1 | -13.2 … -9.1 | 0.000 | 1540 |
| Memory Hub (memories) − Full context | top_100 | -9.0 | -10.9 … -6.9 | 0.000 | 1540 |
| Memory Hub (memories + transcript) − Full context | top_20 | +1.1 | -0.5 … +2.7 | 0.190 | 1540 |
| Memory Hub (memories + transcript) − Full context | top_100 | +0.2 | -1.4 … +1.8 | 0.822 | 1540 |
| mem0 OSS 2.2.1 − Full context | top_20 | -5.0 | -6.9 … -3.1 | 0.000 | 1540 |
| mem0 OSS 2.2.1 − Full context | top_100 | -1.0 | -2.7 … +0.6 | 0.256 | 1540 |
| Naive RAG (turn chunks) − Full context | top_20 | +0.8 | -0.6 … +2.3 | 0.270 | 1540 |
| Naive RAG (turn chunks) − Full context | top_100 | +2.1 | +0.7 … +3.5 | 0.004 | 1540 |

## Retrieval latency and context size

| System | Search p50 (ms) | Search p95 (ms) | Rerun p50 / p95 (ms) | Items returned (median) | Context at top_20 (≈tokens) | Context at top_100 (≈tokens) |
|---|---|---|---|---|---|---|
| Memory Hub (memories) | 10528 | 11836 | 420 / 562 | 100 | 451 | 2239 |
| Memory Hub (memories + transcript) | 26349 | 38616 | 937 / 1264 | 100 | 9971 | 29306 |
| mem0 OSS 2.2.1 | 592 | 794 | – | 100 | 693 | 3430 |
| Naive RAG (turn chunks) | 931 | 1109 | – | 100 | 1071 | 5027 |
| Full context | 1 | 2 | – | 663 | – | 23273 |

Context size is characters / 4 of the retrieved items (an approximation). The rerun column is a second search run over the same ingested data (`./study.sh research SYSTEM`), when present.

## Tokens and cost (metered by the proxy)

| Label | Endpoint:model | Requests | Errors | Input tokens | Output tokens | USD |
|---|---|---|---|---|---|---|
| judge-full | chat/completions:gpt-4o-mini | 3080 | 0 | 46,119,301 | 649,125 | 7.31 |
| judge-mem0 | chat/completions:gpt-4o-mini | 12320 | 0 | 29,336,470 | 3,415,982 | 6.45 |
| judge-memoryhub | chat/completions:gpt-4o-mini | 17060 | 0 | 35,691,861 | 4,600,875 | 8.11 |
| judge-memoryhub-tx | chat/completions:gpt-4o-mini | 9291 | 0 | 111,237,300 | 2,281,336 | 18.05 |
| judge-rag | chat/completions:gpt-4o-mini | 12320 | 0 | 38,793,706 | 2,855,723 | 7.53 |
| mem0 | chat/completions:gpt-4o-mini | 6301 | 0 | 54,060,471 | 507,298 | 8.41 |
| mem0 | embeddings:text-embedding-3-large | 20891 | 0 | 688,426 | 0 | 0.09 |
| memoryhub | chat/completions:gpt-4o-mini | 7790 | 0 | 3,511,271 | 512,064 | 0.83 |
| memoryhub | embeddings:text-embedding-3-large | 16210 | 0 | 557,447 | 0 | 0.07 |
| rag | embeddings:text-embedding-3-large | 1592 | 0 | 312,270 | 0 | 0.04 |
| smoke | chat/completions:gpt-4o-mini | 1 | 0 | 12 | 1 | 0.00 |
| smoke | embeddings:text-embedding-3-large | 19 | 0 | 170 | 0 | 0.00 |
| test | models-not-real:gpt-4o-mini | 1 | 1 | 0 | 0 | 0.00 |

Total: 56.91 USD. Prices used (USD per 1M tokens): gpt-4o-mini 0.15/0.6, text-embedding-3-large 0.13/0.0.

