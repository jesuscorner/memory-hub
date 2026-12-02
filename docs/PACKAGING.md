# Packaging Memory Hub for public release

Memory Hub is already structured as a portable OSS repository. The base stack
boots from a clean checkout with `docker-compose.yml`, `.env.example`, and the
scripts under `scripts/`. Environment-specific integration points such as a
shared reverse-proxy network should live in local override files rather than in
the base repo.

## What is already portable

- Generic local defaults in `.env.example`.
- Base `docker-compose.yml` is self-contained.
- Reverse-proxy attachment lives in `docker-compose.override.example.yml`.
- Docs, OpenAPI, SDK, MCP, eval harness, and observability assets are included.
- Runtime data and secrets are excluded via `.gitignore`.

## What stays instance-private

- `.env`
- `data/`
- any local `docker-compose.override.yml`
- deployment-specific proxy or DNS automation scripts kept outside the OSS repo

## Recommended repo shape

```text
memory-hub/
├── docker-compose.yml
├── docker-compose.override.example.yml
├── .env.example
├── plugin/
├── worker/
├── sql/
├── scripts/
├── docs/
├── sdk/
├── mcp/
├── observability/
└── README.md
```

## Portability checklist

1. Copy the repo to a clean machine.
2. Run `./scripts/install.sh` (add `--fake-embed` to try it without an embedding model).
3. Run `bash scripts/release-check.sh`.
4. Confirm `curl http://127.0.0.1:7780/readyz` returns `200`.
5. Run `./scripts/smoke-test.sh` and expect `FAIL: 0`.
6. If you need a reverse proxy, create `docker-compose.override.yml` from the
   example and set the external network name there.

## Publishing checklist

1. Keep `.env`, `data/`, and local override files out of version control.
2. Ensure `.env.example` covers every environment variable read by the code.
3. Run `bash scripts/release-check.sh` on a clean checkout.
4. Run the smoke test after first install.
5. Build the docs site with `cd docs && bun install && bun run docs:build`.
