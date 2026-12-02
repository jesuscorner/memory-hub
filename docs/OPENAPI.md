# OpenAPI 3.1

The HTTP contract lives in `docs/openapi.yaml`. Use it for client generation,
contract validation and derived documentation; [API](/API) is the
human-oriented companion.

It covers health and metrics, memories, documents, conversations, hybrid
search, context packing, datasets, episodes, topics, admin and audit.

## Validation

CI lints the contract with Redocly:

```bash
npx -y @redocly/cli@2.78.0 lint docs/openapi.yaml
```
