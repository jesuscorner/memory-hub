import { sql } from "../db.ts";
import { generate } from "../ollama.ts";
import { env } from "../db.ts";

const MIN_TURNS = 3;
const WINDOW_HOURS = 24;

export async function buildNewEpisodes(): Promise<number> {
  const sessions = await sql`
    SELECT DISTINCT ct.session_id, ct.workspace_id, ct.agent_id,
           min(ct.created_at) AS start_time, max(ct.created_at) AS end_time,
           count(*) AS turn_count,
           array_agg(ct.content ORDER BY ct.created_at) AS contents
    FROM conversation_turns ct
    WHERE ct.created_at > now() - ${WINDOW_HOURS}::text::interval
    GROUP BY ct.session_id, ct.workspace_id, ct.agent_id
    HAVING count(*) >= ${MIN_TURNS}
    ORDER BY max(ct.created_at) ASC
    LIMIT 10
  `;

  let created = 0;
  for (const sess of sessions) {
    try {
      const transcript = (sess.contents as string[]).slice(-10).join("\n");
      const model = env.llmModel || "deepseek-v4-flash";
      const summaryPrompt = `Summarize this conversation in one paragraph. Key topics, decisions, facts. Max 300 chars. Language: Spanish.\n\n${transcript}`;
      const summary = await generate(model, summaryPrompt, { max_tokens: 300 });
      const entitiesPrompt = `Extract named entities from this conversation as JSON array. People, companies, projects. Only clear entities. Language: Spanish.\n\n${transcript}`;
      const entitiesRaw = await generate(model, entitiesPrompt, { max_tokens: 100 });
      let entities = [];
      try { const p = JSON.parse(entitiesRaw); if (Array.isArray(p)) entities = p.slice(0, 5); } catch {}

      await sql`
        INSERT INTO episodes (workspace_id, tenant_id, agent_id, conversation_id,
          episode_type, summary, importance, started_at, ended_at,
          metadata)
        VALUES (${sess.workspace_id}, ${sess.workspace_id}, ${sess.agent_id}, ${sess.session_id},
          conversation, ${summary}, 0.6, ${sess.start_time}, ${sess.end_time},
          ${JSON.stringify({ entities, turn_count: sess.turn_count })}::jsonb)
      `;
      created++;
      console.log(`[build-episodes] episode: ${entities.slice(0,2).join(", ") || "conversation"} turns=${sess.turn_count}`);
    } catch (e) { console.warn(`[build-episodes] skip: ${(e as Error).message}`); }
  }
  return created;
}
