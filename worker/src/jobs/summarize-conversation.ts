// src/jobs/summarize-conversation.ts
import type postgres from "postgres";
import { generate } from "../ollama.ts";
import { env } from "../db.ts";

export async function summarizeConversation(
  tx: postgres.TransactionSql,
  payload: { conversation_id: string },
) {
  const turns = await tx<Array<{ role: string; content: string }>>`
    SELECT role::text, content FROM conversation_turns
    WHERE conversation_id = ${payload.conversation_id}
    ORDER BY turn_index
  `;
  if (turns.length === 0) return;
  const transcript = turns.map((t) => `[${t.role}] ${t.content}`).join("\n").slice(0, 16000);

  const summary = await generate(
    env.extractorModel,
    `Summarize this conversation in at most 3 sentences. Return only the summary.\n\n${transcript}`,
  ).catch((e) => {
    console.warn(`[summarize] ${(e as Error).message}`);
    return null;
  });

  if (summary) {
    await tx`UPDATE conversations SET title = COALESCE(title, ${summary.slice(0, 200)}) WHERE id = ${payload.conversation_id}`;
  }
}
