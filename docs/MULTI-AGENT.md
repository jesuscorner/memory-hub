# Multi-agent conventions

Memory Hub assumes several specialised agents may share one workspace (for
example `research`, `finance`, `fitness`, `tasks`, `health`, `dev`). They share
the same Postgres backend; isolation is enforced by tenant, workspace, agent
identity and memory `scope`, with Row Level Security on every data table.

## Recommended layout

- One **workspace** per context (for example `personal`, `work-acme`).
- One **agent** per specialised domain inside that workspace.
- One **token per agent, bound to that agent** (`agent_id` in
  `POST /admin/tokens`). With a bound token the agent identity comes from the
  token, not from the client.
- Use `scope=private` for what only that agent should read, and
  `scope=workspace` to share with sibling agents.

```bash
export BOOTSTRAP_ADMIN_TOKEN="$(grep '^BOOTSTRAP_ADMIN_TOKEN=' .env | cut -d= -f2-)"   # from the repo root
ADMIN="Authorization: Bearer $BOOTSTRAP_ADMIN_TOKEN"
for a in research finance fitness; do
  curl -fsS -X POST http://127.0.0.1:7780/admin/agents -H "$ADMIN" -H 'Content-Type: application/json' \
       -d "{\"id\":\"$a\",\"workspace_id\":\"default-ws\",\"name\":\"$a\"}"
  curl -fsS -X POST http://127.0.0.1:7780/admin/tokens -H "$ADMIN" -H 'Content-Type: application/json' \
       -d "{\"name\":\"$a\",\"workspace_id\":\"default-ws\",\"agent_id\":\"$a\"}"
done
```

Each response contains the agent's token (`"token": "mh_..."`), shown only
once. Store it in your secret manager and hand it to that agent's process, for
example as `FINANCE_AGENT_TOKEN` in its environment. Each agent runtime then
uses its own token:

```ts
import { MemoryHubClient } from "@memory-hub/sdk";

const finance = new MemoryHubClient({
  baseUrl: "http://127.0.0.1:7780",
  token: process.env.FINANCE_AGENT_TOKEN!, // bound to agent "finance"
  workspaceId: "default-ws",
});
```

## Agent identity rules

| Token | `X-Agent-Id` header | Acts as |
|---|---|---|
| bound to agent A | omitted or `A` | A |
| bound to agent A | anything else | rejected (403) |
| unbound, non-admin | omitted | `default` (no special rights) |
| unbound, non-admin | an agent flagged `is_main` | rejected (403) |
| unbound, non-admin | `user:<someone else>` | rejected (403) |
| unbound, non-admin | any other id | that id (a label, not a security boundary) |
| admin | any | that id |

A **main agent** (`is_main = true`, created with every workspace) reads every
agent's private memories, so only a token bound to it may act as it.
Agent-private isolation is a security boundary only between agent-bound
tokens: with an unbound token, any member of the workspace can choose any
non-main agent label.

## What is shared with every agent of the workspace

`scope` protects memories only. These are visible to every member of the
workspace, whatever agent it acts as:

- conversations and their turns, and the episodes summarising them;
- entities and their relations;
- topic clusters, their dossiers and topic summaries.

The worker therefore derives topics, dossiers, entities and topic summaries
only from `workspace` and `public` memories, so a private or shared memory
never surfaces through them. Daily summaries are built per agent and are
readable only by that agent, main agents and admins. Conflict detection only
compares memories within the same visibility group (one agent's private and
shared memories, or the workspace and public ones). Keep agent-private
material out of conversations.

## Cross-agent signals: the `life_event` convention

Some facts are domain-specific but relevant to other agents (a financial loss
may matter to a wellbeing agent). Instead of a new permission system, use
`type='life_event'` with `scope='workspace'`:

```jsonc
{
  "content": "Lost 1000 EUR on a failed trade. Mood impact reported.",
  "type": "life_event",
  "scope": "workspace",
  "category": "finance",
  "tags": ["loss", "money", "stress"],
  "importance": 0.8
}
```

- `scope='workspace'` makes it readable by every agent in the workspace.
- `category` names the originating domain; `tags` enable cross-cutting recall.
- Agents can be prompted to emit `life_event` memories for events with likely
  cross-domain impact and to recall recent ones at session start.

## `agent_grants` for `shared` memories

Memories with `scope='shared'` are readable by the owner, main agents, admins,
and agents the owner granted `read` to:

```sql
INSERT INTO agent_grants (workspace_id, grantor_agent, grantee_agent, permissions)
VALUES ('default-ws', 'finance', 'research', ARRAY['read']);
```

There is no API endpoint for grants yet; insert them with `psql` as the
database owner. Prefer `scope=workspace` plus the `life_event` convention, and
use grants only when that is not enough.
