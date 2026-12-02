import { describe, expect, test } from "bun:test";
import { inferIntent } from "../src/api/context.ts";

describe("context pack intent heuristics", () => {
  test("a document question that mentions sources stays document_qa (CodeRabbit r2)", () => {
    expect(inferIntent({ query: "which sources mention the contract renewal" })).toBe("document_qa");
  });
  test("multiple sources still asks for a topic brief", () => {
    expect(inferIntent({ query: "compare multiple sources on the pricing change" })).toBe("topic_brief");
  });
  test("plain questions are fact answers", () => {
    expect(inferIntent({ query: "when is the billing migration due" })).toBe("fact_answer");
  });
});

describe("embedding config warnings (CodeRabbit r2)", () => {
  test("OpenAI as embedder or a non-4096 dimension is flagged; the default is not", async () => {
    const { embedConfigWarnings, DEFAULT_EMBED_BASE_URL, DEFAULT_EMBED_MODEL } = await import("../src/config.ts");
    expect(embedConfigWarnings({ embedOpenaiBaseUrl: DEFAULT_EMBED_BASE_URL, embedModel: DEFAULT_EMBED_MODEL, embedDim: 4096 })).toEqual([]);
    expect(embedConfigWarnings({ embedOpenaiBaseUrl: "https://api.openai.com/v1", embedModel: DEFAULT_EMBED_MODEL, embedDim: 4096 })).toHaveLength(1);
    expect(embedConfigWarnings({ embedOpenaiBaseUrl: DEFAULT_EMBED_BASE_URL, embedModel: "x", embedDim: 1536 })).toHaveLength(1);
  });
});
