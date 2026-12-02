// Regression: appendTurn never sent event_id/turn_index (the API answered 400)
// and listMemories expected `memories` while the API returns `results`.
import { describe, expect, test } from "bun:test";
import { MemoryHubClient } from "../src/index.ts";

function fakeFetch(responseBody: unknown, seen: Array<{ url: string; body: unknown; headers: Record<string, string> }>) {
  return (async (url: string, init?: RequestInit) => {
    seen.push({
      url,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(JSON.stringify(responseBody), { status: 200, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
}

describe("MemoryHubClient matches the API contract", () => {
  test("appendTurn always sends an idempotency key", async () => {
    const seen: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
    const hub = new MemoryHubClient({ baseUrl: "http://hub", token: "t", workspaceId: "ws", fetch: fakeFetch({ id: "x", turn_index: 0, duplicate: false }, seen) });
    await hub.appendTurn("c1", { role: "user", content: "hi" });
    await hub.appendTurn("c1", { role: "user", content: "hi", event_id: "evt-1" });
    await hub.appendTurn("c1", { role: "user", content: "hi", turn_index: 3 });
    expect(typeof seen[0].body.event_id).toBe("string");
    expect(seen[0].body.event_id.length).toBeGreaterThan(8);
    expect(seen[1].body.event_id).toBe("evt-1");
    expect(seen[2].body.turn_index).toBe(3);
    expect(seen[2].body.event_id).toBeUndefined();
  });

  test("listMemories returns the API's `results` field", async () => {
    const seen: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
    const hub = new MemoryHubClient({ baseUrl: "http://hub", token: "t", workspaceId: "ws", fetch: fakeFetch({ total: 1, limit: 5, offset: 0, results: [{ id: "m1" }] }, seen) });
    const res = await hub.listMemories({ limit: 5 });
    expect(res.results[0].id).toBe("m1");
    expect(seen[0].url).toBe("http://hub/memories?limit=5");
  });

  test("no X-Agent-Id unless configured", async () => {
    const seen: Array<{ url: string; body: unknown; headers: Record<string, string> }> = [];
    const hub = new MemoryHubClient({ baseUrl: "http://hub", token: "t", workspaceId: "ws", fetch: fakeFetch({}, seen) });
    await hub.healthz();
    expect(seen[0].headers["x-agent-id"]).toBeUndefined();
  });

  test("a retried keyless turn reuses the generated event_id (CodeRabbit r2)", async () => {
    const seen: Array<{ url: string; body: any; headers: Record<string, string> }> = [];
    const hub = new MemoryHubClient({ baseUrl: "http://hub", token: "t", workspaceId: "ws", fetch: fakeFetch({ id: "x", turn_index: 0, duplicate: false }, seen) });
    const turn = { role: "user" as const, content: "hi" };
    const first = await hub.appendTurn("c1", turn);
    await hub.appendTurn("c1", turn); // e.g. after a lost response
    expect(seen[0].body.event_id).toBe(seen[1].body.event_id);
    expect(first.event_id).toBe(seen[0].body.event_id);
  });
});
