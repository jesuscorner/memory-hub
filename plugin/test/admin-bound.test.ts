// Regression: a workspace-bound admin token was not confined under /admin/*
// and could mint an unbound (tenant-wide) admin token.
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createFakeDb } from "./fake-db.ts";

const db = createFakeDb((call) => (call.text.includes("INSERT INTO api_tokens") ? [{ id: "new-token" }] : [{ id: "x" }]));
mock.module("../src/db.ts", () => db);
const admin = await import("../src/api/admin.ts");

const unbound = { tenantId: "t", userId: "u", workspaceId: "", agentId: "admin", isAdmin: true, boundWorkspaceId: null };
const bound = { ...unbound, workspaceId: "ws-a", boundWorkspaceId: "ws-a" };
const agentBound = { ...bound, agentId: "alice", boundAgentId: "alice" };

beforeEach(() => {
  db.calls.length = 0;
});

describe("token minting never widens the caller", () => {
  test("bound admin cannot mint an unbound admin token", async () => {
    expect((await admin.createApiToken(bound, { name: "x", is_admin: true })).status).toBe(403);
    expect((await admin.createApiToken(bound, { name: "x", workspace_id: "ws-b" })).status).toBe(403);
    expect(db.calls.some((c) => c.text.includes("INSERT INTO api_tokens"))).toBe(false);
  });
  test("bound admin can mint tokens bound to its own workspace", async () => {
    expect((await admin.createApiToken(bound, { name: "x", workspace_id: "ws-a" })).status).toBe(201);
  });
  test("agent-bound admin can only mint tokens for its agent", async () => {
    expect((await admin.createApiToken(agentBound, { name: "x", workspace_id: "ws-a" })).status).toBe(403);
    expect((await admin.createApiToken(agentBound, { name: "x", workspace_id: "ws-a", agent_id: "bob" })).status).toBe(403);
    expect((await admin.createApiToken(agentBound, { name: "x", workspace_id: "ws-a", agent_id: "alice" })).status).toBe(201);
  });
  test("unbound admin keeps full tenant rights", async () => {
    expect((await admin.createApiToken(unbound, { name: "x", is_admin: true })).status).toBe(201);
  });
});

describe("workspace-bound admin is confined to its workspace", () => {
  test("tenant-wide operations are refused", async () => {
    expect((await admin.createUser(bound, { id: "new-user" })).status).toBe(403);
    expect((await admin.createWorkspace(bound, { id: "ws-new", name: "n", owner_id: "u" })).status).toBe(403);
    expect(db.calls).toHaveLength(0);
  });
  test("other workspaces are refused", async () => {
    expect((await admin.createAgent(bound, { id: "a", workspace_id: "ws-b", name: "A" })).status).toBe(403);
    expect((await admin.addWorkspaceMember(bound, "ws-b", { user_id: "u2" })).status).toBe(403);
    expect((await admin.listFailedJobs(bound, 50, 0, "ws-b")).status).toBe(403);
    expect((await admin.listAudit(bound, "ws-b", null)).status).toBe(403);
    expect(db.calls).toHaveLength(0);
  });
  test("job, stats, audit and revoke queries are pinned to the bound workspace", async () => {
    await admin.listFailedJobs(bound);
    await admin.listAllJobs(bound, null);
    await admin.requeueJobs(bound, null);
    await admin.jobStats(bound);
    await admin.listAudit(bound, null, null);
    await admin.revokeApiToken(bound, "00000000-0000-4000-8000-000000000001");
    expect(db.calls.length).toBeGreaterThanOrEqual(7);
    for (const c of db.calls) {
      const m = c.text.match(/workspace_id = \$(\d+)/);
      expect(m).not.toBeNull();
      expect(c.values[Number(m![1]) - 1]).toBe("ws-a");
    }
  });
});

describe("job workspace filter validation (CodeRabbit: invalid filter widened the result)", () => {
  test("an invalid workspace filter is rejected, not ignored", async () => {
    expect((await admin.listFailedJobs(unbound, 50, 0, "bad id")).status).toBe(400);
    expect((await admin.listAllJobs(unbound, null, 50, 0, "bad id")).status).toBe(400);
    expect(db.calls).toHaveLength(0);
  });
});

describe("minted token expiry never exceeds the caller's (CodeRabbit r2)", () => {
  const inOneHour = new Date(Date.now() + 3_600_000).toISOString();
  const expiring = { ...unbound, expiresAt: inOneHour };
  test("an expiring admin cannot mint a non-expiring token", async () => {
    expect((await admin.createApiToken(expiring, { name: "x", is_admin: true })).status).toBe(403);
  });
  test("an expiring admin cannot mint a token that outlives it", async () => {
    const later = new Date(Date.now() + 7_200_000).toISOString();
    expect((await admin.createApiToken(expiring, { name: "x", expires_at: later })).status).toBe(403);
  });
  test("an expiring admin can mint a token that expires no later than itself", async () => {
    const sooner = new Date(Date.now() + 1_800_000).toISOString();
    expect((await admin.createApiToken(expiring, { name: "x", expires_at: sooner })).status).toBe(201);
  });
  test("expires_at in the past is rejected", async () => {
    expect((await admin.createApiToken(unbound, { name: "x", expires_at: "2000-01-01T00:00:00Z" })).status).toBe(400);
    expect(db.calls.some((c) => c.text.includes("INSERT INTO api_tokens"))).toBe(false);
  });
});
