---
layout: home

hero:
  name: Memory Hub
  text: A multi-tenant memory layer for AI agents
  tagline: Postgres + pgvector, optional Qdrant, Bun. Persistent memory, hybrid search, context packing, conflict handling, observability, SDK and MCP.
  image:
    src: /logo.svg
    alt: Memory Hub
  actions:
    - theme: brand
      text: System overview
      link: /SYSTEM
    - theme: alt
      text: Technical study
      link: /STUDY
    - theme: alt
      text: API and OpenAPI
      link: /API

features:
  - title: Measured on LoCoMo
    details: 1,540 questions against mem0 OSS, naive RAG and full context, with metered cost, confidence intervals and a tenant-isolation probe.
    link: /STUDY
  - title: How it works
    details: Components, data flows, data model, jobs, security model, hybrid search and the optional Qdrant index.
    link: /SYSTEM
  - title: Running it
    details: Install, migrate, monitor, back up, restore and debug the stack with the scripts in the repository.
    link: /OPERATIONS
  - title: Integrating agents
    details: Use Memory Hub over REST, the OpenAPI contract, the TypeScript SDK or MCP, with multi-agent conventions.
    link: /SDK
---

## Results at a glance

![Accuracy against the context each question costs, five systems](./assets/study/accuracy-vs-context-light.svg#gh-light-mode-only)
![Accuracy against the context each question costs, five systems](./assets/study/accuracy-vs-context-dark.svg#gh-dark-mode-only)

With session transcripts stored next to the extracted memories, Memory Hub
answers 92.6 % of the LoCoMo questions, level with naive RAG and full context.
With extracted memories alone it answers 80.4 %, behind mem0 (86.5 %), while
writing memory with 3.5 million input tokens against 54 million. All 14
database-level isolation checks pass. The [technical study](/STUDY) has the
method, the intervals and the limitations.

## Suggested reading order

1. [System overview](/SYSTEM)
2. [Operations](/OPERATIONS)
3. [API](/API)
4. [OpenAPI](/OPENAPI)
5. [TypeScript SDK](/SDK)
6. [MCP server](/MCP)
7. [Multi-agent conventions](/MULTI-AGENT)
8. [Technical study](/STUDY)

The security model (tenants, workspaces, agent identity, Row Level Security)
is described in the [repository README](https://github.com/jesuscorner/memory-hub#security-model).
