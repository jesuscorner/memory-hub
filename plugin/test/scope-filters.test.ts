import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createFakeDb } from "./fake-db.ts";

const db = createFakeDb();
mock.module("../src/db.ts", () => db);
const episodes = await import("../src/api/episodes.ts");
const admin = await import("../src/api/admin.ts");

const scope = { tenantId: "tenant-a", userId: "u1", workspaceId: "ws-a", agentId: "default", isAdmin: false };
const adminScope = { ...scope, isAdmin: true };

beforeEach(() => {
  db.calls.length = 0;
  db.scopes.length = 0;
});

function expectWorkspaceFiltered() {
  expect(db.calls.length).toBeGreaterThan(0);
  for (const c of db.calls) {
    const m = c.text.match(/workspace_id = \$(\d+)/);
    expect(m).not.toBeNull();
    expect(c.values[Number(m![1]) - 1]).toBe("ws-a");
  }
}

function expectTenantFiltered() {
  expect(db.calls.length).toBeGreaterThan(0);
  for (const c of db.calls) {
    const m = c.text.match(/tenant_id = \$(\d+)/);
    expect(m).not.toBeNull();
    expect(c.values[Number(m![1]) - 1]).toBe("tenant-a");
  }
}

describe("episodes are workspace-scoped (regression: cross-tenant listing)", () => {
  test("list", async () => {
    await episodes.listEpisodes(scope, 20, 0);
    expectWorkspaceFiltered();
    expect(db.scopes).toEqual([scope]);
  });
  test("get", async () => {
    await episodes.getEpisode(scope, "00000000-0000-4000-8000-000000000000");
    expectWorkspaceFiltered();
  });
  test("get with a malformed id does not query", async () => {
    const r = await episodes.getEpisode(scope, "not-a-uuid");
    expect(r.status).toBe(404);
    expect(db.calls.length).toBe(0);
  });
  test("search", async () => {
    await episodes.searchEpisodes(scope, "confidential", 10);
    expectWorkspaceFiltered();
  });
});

describe("admin job endpoints are tenant-scoped (regression: cross-tenant job payloads)", () => {
  test("non-admins are rejected before any query", async () => {
    for (const r of [
      await admin.listFailedJobs(scope),
      await admin.listAllJobs(scope, null),
      await admin.requeueJobs(scope, null),
      await admin.jobStats(scope),
    ]) expect(r.status).toBe(403);
    expect(db.calls.length).toBe(0);
  });
  test("listFailedJobs", async () => {
    await admin.listFailedJobs(adminScope, 50, 0);
    expectTenantFiltered();
  });
  test("listAllJobs (rows and summary)", async () => {
    await admin.listAllJobs(adminScope, "failed", 50, 0);
    expect(db.calls.length).toBe(2);
    expectTenantFiltered();
  });
  test("requeueJobs (all and by id)", async () => {
    await admin.requeueJobs(adminScope, null);
    await admin.requeueJobs(adminScope, [1, 2]);
    expectTenantFiltered();
  });
  test("requeueJobs validates ids", async () => {
    expect((await admin.requeueJobs(adminScope, ["1; DROP"])).status).toBe(400);
  });
  test("jobStats", async () => {
    await admin.jobStats(adminScope);
    expectTenantFiltered();
  });
  test("every job query runs inside the caller's RLS scope", async () => {
    await admin.listFailedJobs(adminScope);
    await admin.jobStats(adminScope);
    expect(db.scopes.every((s) => s === adminScope)).toBe(true);
  });
});
