import { describe, expect, test } from "bun:test";
import { AuthError, DEFAULT_AGENT_ID, canActForAgent, resolveAgentId, resolveWorkspaceId, type TokenClaims } from "../src/identity.ts";

const base: TokenClaims = { tokenId: "t1", tenantId: "acme", userId: "u1", isAdmin: false, boundWorkspaceId: null, boundAgentId: null };
const mains = new Set(["ws1/main"]);
const isMain = async (ws: string, id: string) => mains.has(`${ws}/${id}`);

async function status(p: Promise<unknown>): Promise<number | "ok"> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof AuthError) return e.status;
    throw e;
  }
}

describe("agent identity", () => {
  test("unbound token without X-Agent-Id gets the non-privileged default agent", async () => {
    expect(await resolveAgentId(base, "ws1", null, isMain)).toBe(DEFAULT_AGENT_ID);
    expect(DEFAULT_AGENT_ID).not.toBe("main");
  });

  test("unbound token cannot act as a main agent (regression: X-Agent-Id: main)", async () => {
    expect(await status(resolveAgentId(base, "ws1", "main", isMain))).toBe(403);
  });

  test("unbound token may use a non-main label", async () => {
    expect(await resolveAgentId(base, "ws1", "alice", isMain)).toBe("alice");
  });

  test("unbound token cannot use another user's personal agent", async () => {
    expect(await status(resolveAgentId(base, "ws1", "user:u2", isMain))).toBe(403);
    expect(await resolveAgentId(base, "ws1", "user:u1", isMain)).toBe("user:u1");
  });

  test("agent-bound token: header omitted or equal is fine, different is rejected", async () => {
    const bound = { ...base, boundWorkspaceId: "ws1", boundAgentId: "main" };
    expect(await resolveAgentId(bound, "ws1", null, isMain)).toBe("main");
    expect(await resolveAgentId(bound, "ws1", "main", isMain)).toBe("main");
    expect(await status(resolveAgentId(bound, "ws1", "alice", isMain))).toBe(403);
  });

  test("admin token may act as any agent", async () => {
    expect(await resolveAgentId({ ...base, isAdmin: true }, "ws1", "main", isMain)).toBe("main");
  });

  test("malformed agent ids are rejected", async () => {
    expect(await status(resolveAgentId(base, "ws1", "x'; DROP TABLE", isMain))).toBe(400);
    expect(await status(resolveAgentId(base, "ws1", "a".repeat(200), isMain))).toBe(400);
  });

  test("canActForAgent: only self or admin", () => {
    expect(canActForAgent({ agentId: "a", isAdmin: false }, "a")).toBe(true);
    expect(canActForAgent({ agentId: "a", isAdmin: false }, "main")).toBe(false);
    expect(canActForAgent({ agentId: "a", isAdmin: true }, "main")).toBe(true);
  });
});

describe("workspace header", () => {
  test("required and syntactically valid", () => {
    expect(() => resolveWorkspaceId(base, null)).toThrow(AuthError);
    expect(() => resolveWorkspaceId(base, "bad id")).toThrow(AuthError);
    expect(resolveWorkspaceId(base, " ws1 ")).toBe("ws1");
  });
  test("workspace-bound token must match", () => {
    const bound = { ...base, boundWorkspaceId: "ws1" };
    expect(resolveWorkspaceId(bound, "ws1")).toBe("ws1");
    expect(() => resolveWorkspaceId(bound, "ws2")).toThrow(AuthError);
  });
});
