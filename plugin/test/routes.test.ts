import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createFakeDb, type Recorded } from "./fake-db.ts";

const MEM_ID = "00000000-0000-4000-8000-0000000000aa";
const ADMIN = process.env.BOOTSTRAP_ADMIN_TOKEN!;
const MEMBER = "member-token-not-the-bootstrap-one";

let memberRole = "member";
let failWith: string | null = null; // make the next memory INSERT fail with this SQLSTATE
const db = createFakeDb((call: Recorded) => {
  if (failWith && call.text.includes("INSERT INTO memories")) {
    const err = Object.assign(new Error(`pg error ${failWith}`), { code: failWith });
    failWith = null;
    throw err;
  }
  if (call.text.includes("FROM api_tokens")) {
    return [{ id: "tok-member", tenant_id: "default", user_id: "u-member", is_admin: false, workspace_id: null, agent_id: null }];
  }
  if (/^SELECT 1 FROM agents WHERE/.test(call.text)) return []; // auth: requested agent is not a main agent
  if (call.text.includes("FROM workspace_members")) return [{ role: memberRole }];
  if (call.text.includes("memhub_metrics_snapshot")) return [{ snapshot: { memories: 0 } }];
  return [{ id: MEM_ID, content_hash: "h" }];
});
mock.module("../src/db.ts", () => db);
mock.module("../src/embed.ts", () => ({
  embed: async () => null,
  embedBatch: async () => null,
  vectorLiteral: (v: number[]) => `[${v.join(",")}]`,
}));
const { routes, dispatch } = await import("../src/index.ts");

const server = { requestIP: () => ({ address: "127.0.0.1" }) };

function call(method: string, path: string, token: string, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "x-workspace-id": "ws-a" };
  if (body !== undefined) headers["content-type"] = "application/json";
  return dispatch(
    new Request(`http://localhost${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    server,
  );
}

const statements = (re: RegExp) => db.calls.filter((c) => re.test(c.text));

beforeEach(() => {
  db.calls.length = 0;
  memberRole = "member";
});

describe("route table", () => {
  test("exactly one handler per method and path", () => {
    const seen = new Map<string, number>();
    for (const r of routes) seen.set(`${r.method} ${r.path}`, (seen.get(`${r.method} ${r.path}`) ?? 0) + 1);
    const dups = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
    expect(dups).toEqual([]);
  });

  test("no route is unreachable because an earlier route of the same method matches it", () => {
    const shadowed: string[] = [];
    routes.forEach((r, i) => {
      // Probe with the route's own path, parameters replaced by a sample value.
      const probe = r.path.replace(/:([a-zA-Z_]+)/g, "sample");
      const first = routes.findIndex((o) => o.method === r.method && o.pattern.test(probe));
      if (first !== i) shadowed.push(`${r.method} ${r.path} (shadowed by ${routes[first].path})`);
    });
    expect(shadowed).toEqual([]);
  });
});

describe("POST /memories/:id/review (regression: governance route shadowed the admin-only handler)", () => {
  test("a workspace member cannot review", async () => {
    const res = await call("POST", `/memories/${MEM_ID}/review`, MEMBER, { verdict: "verified" });
    expect(res.status).toBe(403);
    expect(statements(/UPDATE memories/)).toHaveLength(0);
  });

  test("an admin reviews with truth_status, scoped to the workspace", async () => {
    const res = await call("POST", `/memories/${MEM_ID}/review`, ADMIN, { truth_status: "verified", review_note: "checked" });
    expect(res.status).toBe(200);
    const [update] = statements(/UPDATE memories SET truth_status/);
    expect(update).toBeDefined();
    expect(update.values).toContain("verified");
    expect(update.values).toContain("ws-a");
  });

  test("PATCH cannot be used by a member to set truth_status", async () => {
    const res = await call("PATCH", `/memories/${MEM_ID}`, MEMBER, { truth_status: "verified" });
    expect(res.status).toBe(403);
    expect(statements(/truth_status/)).toHaveLength(0);
  });
});

describe("DELETE /memories/:id (regression: hard delete never deleted and returned 200)", () => {
  test("hard=true deletes the row and returns 204", async () => {
    const res = await call("DELETE", `/memories/${MEM_ID}?hard=true`, ADMIN);
    expect(res.status).toBe(204);
    expect(statements(/^DELETE FROM memories WHERE id/)).toHaveLength(1);
  });

  test("default is a soft delete and returns 204", async () => {
    const res = await call("DELETE", `/memories/${MEM_ID}`, MEMBER);
    expect(res.status).toBe(204);
    expect(statements(/^DELETE FROM memories/)).toHaveLength(0);
    expect(statements(/UPDATE memories SET status = 'deleted'/)).toHaveLength(1);
  });
});

describe("POST /memories/:id/override", () => {
  test("members are rejected before any write", async () => {
    const res = await call("POST", `/memories/${MEM_ID}/override`, MEMBER, { content: "x", reason: "y" });
    expect(res.status).toBe(403);
    expect(statements(/UPDATE memories|INSERT INTO memories/)).toHaveLength(0);
  });

  test("admin override goes through the PII scanner and is audited", async () => {
    const res = await call("POST", `/memories/${MEM_ID}/override`, ADMIN, {
      content: "Corrected: contact ops at someone@example.com",
      reason: "fix",
    });
    expect(res.status).toBe(200);
    const [insert] = statements(/INSERT INTO memories/);
    expect(insert.values.some((v) => typeof v === "string" && v.includes("someone@example.com"))).toBe(false);
    expect(statements(/INSERT INTO audit_log/)).toHaveLength(1);
  });

  test("blocked content (private key) is rejected", async () => {
    const res = await call("POST", `/memories/${MEM_ID}/override`, ADMIN, {
      content: ["-----BEGIN", "PRIVATE KEY-----\nabc\n-----END", "PRIVATE KEY-----"].join(" "),
      reason: "fix",
    });
    expect(res.status).toBe(400);
    expect(statements(/INSERT INTO memories/)).toHaveLength(0);
  });
});

describe("GET /metrics (regression: open by default, exposed every tenant's ids)", () => {
  const get = (auth?: string) =>
    dispatch(new Request("http://localhost/metrics", { headers: auth ? { authorization: auth } : {} }), server);

  test("no token -> 401", async () => {
    expect((await get()).status).toBe(401);
  });
  test("wrong token -> 401", async () => {
    expect((await get("Bearer not-the-metrics-token")).status).toBe(401);
    expect((await get(`Bearer ${process.env.METRICS_TOKEN}x`)).status).toBe(401);
  });
  test("METRICS_TOKEN -> 200", async () => {
    const res = await get(`Bearer ${process.env.METRICS_TOKEN}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("memhub_memories");
  });
});

describe("reader role is read-only (regression: accepted but not enforced)", () => {
  test("a reader cannot write", async () => {
    memberRole = "reader";
    expect((await call("POST", "/memories", MEMBER, { content: "x" })).status).toBe(403);
    expect((await call("PATCH", `/memories/${MEM_ID}`, MEMBER, { importance: 1 })).status).toBe(403);
    expect((await call("DELETE", `/memories/${MEM_ID}`, MEMBER)).status).toBe(403);
    expect((await call("POST", "/datasets", MEMBER, { name: "d" })).status).toBe(403);
    expect(statements(/^(INSERT|UPDATE|DELETE)/)).toHaveLength(0);
  });
  test("a reader can read and search", async () => {
    memberRole = "reader";
    expect((await call("GET", `/memories/${MEM_ID}`, MEMBER)).status).not.toBe(403);
    expect((await call("POST", "/memories/search", MEMBER, { query: "deployment" })).status).not.toBe(403);
    expect((await call("POST", "/context/pack", MEMBER, { query: "deployment" })).status).not.toBe(403);
  });
  test("a member can write", async () => {
    expect((await call("POST", "/memories", MEMBER, { content: "plain note" })).status).not.toBe(403);
  });
});

describe("memory upsert is deduplicated per visibility owner (regression: 409 existence oracle)", () => {
  test("the conflict target includes dedup_owner and no agent check can fail on an invisible row", async () => {
    await call("POST", "/memories", MEMBER, { content: "same text as someone's private memory", scope: "private" });
    const [insert] = statements(/INSERT INTO memories/);
    expect(insert.text).toContain("ON CONFLICT (workspace_id, dedup_owner, content_hash)");
    expect(insert.text).not.toMatch(/memories\.agent_id =/);
  });
});

describe("client address behind a proxy (CodeRabbit: leftmost X-Forwarded-For is client-controlled)", () => {
  test("TRUST_PROXY=false ignores X-Forwarded-For", async () => {
    const { clientIp } = await import("../src/index.ts");
    const req = new Request("http://localhost/", { headers: { "x-forwarded-for": "1.2.3.4" } });
    expect(clientIp(req, server)).toBe("127.0.0.1");
  });
});

describe("pickClientIp", () => {
  test("behind one trusted proxy the rightmost hop wins; spoofed left entries are ignored", async () => {
    const { pickClientIp } = await import("../src/index.ts");
    expect(pickClientIp("198.51.100.6, 203.0.113.9", "192.0.2.10", true)).toBe("203.0.113.9");
    expect(pickClientIp("random-1, random-2, 203.0.113.9", "192.0.2.10", true)).toBe("203.0.113.9");
    expect(pickClientIp(null, "192.0.2.10", true)).toBe("192.0.2.10");
    expect(pickClientIp("198.51.100.6", "192.0.2.10", false)).toBe("192.0.2.10");
  });
});

describe("soft delete under RLS (regression: member soft delete answered 500)", () => {
  test("the transaction opts into deleted rows before the UPDATE that marks the row deleted", async () => {
    await call("DELETE", `/memories/${MEM_ID}`, MEMBER);
    const i = db.calls.findIndex((c) => c.text.includes("set_config('app.include_deleted'"));
    const u = db.calls.findIndex((c) => /UPDATE memories SET status = 'deleted'/.test(c.text));
    expect(i).toBeGreaterThanOrEqual(0);
    expect(u).toBeGreaterThan(i);
  });
});

describe("client errors are 4xx, not 500 (CodeRabbit r2)", () => {
  test("malformed percent-encoding in the path -> 400", async () => {
    const res = await call("GET", "/memories/%E0%A4%A", ADMIN);
    expect(res.status).toBe(400);
  });
  for (const code of ["22001", "23502", "23514"]) {
    test(`PostgreSQL ${code} -> 400`, async () => {
      failWith = code;
      const res = await call("POST", "/memories", ADMIN, { content: "x" });
      expect(res.status).toBe(400);
    });
  }
});
