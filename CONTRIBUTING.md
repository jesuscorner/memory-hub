# Contributing to Memory Hub

Thanks for considering a contribution. Memory Hub aims to be a best-in-class
memory layer for AI agents — small surface, ruthlessly tested, no surprises.

## Ground rules

- **Be kind.** See [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
- **No silent breakage.** Every API change ships with a migration and a CHANGELOG entry.
- **Tests over comments.** A failing smoke test is worth a thousand TODOs.

## Local development

Requirements: Docker (with compose), Bun ≥ 1.3, GNU coreutils, `openssl`,
`curl`, `jq`.

```bash
git clone https://github.com/jesuscorner/memory-hub.git
cd memory-hub
./scripts/install.sh --fake-embed   # bootstrap .env, migrate, bring services up (no model needed)
./scripts/smoke-test.sh             # end-to-end checks, including tenant isolation
```

To iterate on the plugin or worker without rebuilding the image every time:

```bash
# needs DATABASE_URL (as memory_hub_api) and BOOTSTRAP_ADMIN_TOKEN in the environment
cd plugin && bun install && bun run dev    # port 7780, hot reload
cd worker && bun install && bun run dev
```

## Branch model & commits

- Branch off `main`. Use short, descriptive names (`fix/decay-singleton`).
- Conventional Commits: `feat:`, `fix:`, `docs:`, `test:`, `refactor:`,
  `chore:`, `ci:`. Example: `fix(worker): never re-enqueue decay if pending`.
- Squash-merge PRs.

## Tests

| Suite | Run with | Purpose |
|---|---|---|
| Typecheck | `bun run typecheck` in `plugin/`, `worker/`; `bunx tsc --noEmit` in `sdk/typescript/`, `mcp/` | compile-time contract |
| Unit | `bun test` in `plugin/` and `mcp/` | dataset query allowlist, scope filters, agent identity, rate limiting, MCP auth/Origin |
| Smoke | `./scripts/smoke-test.sh` | full stack against running compose, incl. real tenant/workspace/agent isolation |
| Legacy integration | `python3 scripts/unit-tests.py`, `python3 scripts/deep-tests.py` | older API checks against a running stack; not run in CI and not yet updated for agent-bound tokens |
| Retrieval eval | `SEED=eval/datasets/sample-seed.jsonl bash scripts/eval.sh` | recall@k / MRR / latency on a synthetic corpus |

CI runs release hygiene, typechecks, unit tests, OpenAPI lint, the docs build,
and the quickstart (`install.sh --fake-embed`) followed by the smoke test and
the eval on every PR.

## Adding a SQL migration

1. New file: `sql/NNN_short_description.sql` with the next unused number
   (prefixes are unique; files apply in lexical order).
2. Idempotent only — use `IF NOT EXISTS`, `ON CONFLICT DO NOTHING`.
3. `scripts/migrate.sh` is the only way the schema is applied. It records a
   checksum per file and fails if an applied file changes, so don't edit a
   released migration: ship a follow-up migration instead.
4. A new table holding tenant data must enable Row Level Security with
   policies and get explicit `GRANT`s for `memory_hub_api` (there are no
   default privileges). The smoke test fails if an API-reachable table lacks RLS.
5. Document the change in `docs/ARCHITECTURE.md` if it affects schema.

## Releasing

Maintainers only. Run `bash scripts/release-check.sh`, update `CHANGELOG.md`
and see `docs/PACKAGING.md`.

## Reporting bugs / feature requests

- Bugs: open an issue with reproduction steps and `docker compose logs --tail=200`.
- Features: describe the use case before the implementation. PRs land faster
  with prior agreement.

## Security

Do **not** open a public issue for vulnerabilities. See [SECURITY.md](SECURITY.md).
