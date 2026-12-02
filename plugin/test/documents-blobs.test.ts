// Regression: blobs were stored by sha256 alone, so two tenants uploading the
// same bytes shared one file and a hard delete in one tenant removed the
// other tenant's document content.
import { beforeEach, describe, expect, mock, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFakeDb, type Recorded } from "./fake-db.ts";

let stored: { blob_path: string; sha256: string } | null = null;
const db = createFakeDb((call: Recorded) => {
  if (call.text.includes("INSERT INTO documents")) return [{ id: "doc-1", created: true }];
  if (call.text.startsWith("SELECT blob_path, sha256 FROM documents")) return stored ? [stored] : [];
  return [];
});
mock.module("../src/db.ts", () => db);
const docs = await import("../src/api/documents.ts");

const A = { tenantId: "tenant-a", userId: "ua", workspaceId: "ws-a", agentId: "default", isAdmin: false };
const B = { tenantId: "tenant-b", userId: "ub", workspaceId: "ws-b", agentId: "default", isAdmin: false };
const BYTES = new TextEncoder().encode("identical content in two tenants");
const SHA = createHash("sha256").update(BYTES).digest("hex");

function insertedBlobPath(): string {
  const insert = db.calls.filter((c) => c.text.includes("INSERT INTO documents")).at(-1)!;
  return insert.values.find((v) => typeof v === "string" && v.startsWith(process.env.BLOBS_DIR!)) as string;
}

beforeEach(() => {
  db.calls.length = 0;
  stored = null;
});

describe("document blobs are isolated per tenant and workspace", () => {
  test("same bytes in two tenants are stored in two files", async () => {
    await docs.uploadDocument(A, "a.txt", BYTES, "text/plain");
    const pathA = insertedBlobPath();
    await docs.uploadDocument(B, "b.txt", BYTES, "text/plain");
    const pathB = insertedBlobPath();
    expect(pathA).not.toBe(pathB);
    expect(pathA).toContain(join("tenant-a", "ws-a"));
    expect(pathB).toContain(join("tenant-b", "ws-b"));
    expect(existsSync(pathA) && existsSync(pathB)).toBe(true);
  });

  test("hard delete in tenant B leaves tenant A's blob in place", async () => {
    await docs.uploadDocument(A, "a.txt", BYTES, "text/plain");
    const pathA = insertedBlobPath();
    await docs.uploadDocument(B, "b.txt", BYTES, "text/plain");
    const pathB = insertedBlobPath();

    stored = { blob_path: pathB, sha256: SHA };
    const res = await docs.deleteDocument(B, "doc-1", true, "test");
    expect(res.status).toBe(204);
    expect(existsSync(pathB)).toBe(false);
    expect(existsSync(pathA)).toBe(true);
  });

  test("a legacy shared path (sha256 only) is never unlinked", async () => {
    const legacy = join(process.env.BLOBS_DIR!, SHA.slice(0, 2), SHA);
    mkdirSync(join(legacy, ".."), { recursive: true });
    writeFileSync(legacy, BYTES);
    stored = { blob_path: legacy, sha256: SHA };
    await docs.deleteDocument(B, "doc-1", true, null);
    expect(existsSync(legacy)).toBe(true);
  });

  test("document queries filter by the caller's workspace", async () => {
    await docs.getDocument(A, "doc-1");
    await docs.getDocumentBlob(A, "doc-1");
    await docs.listDocumentChunks(A, "doc-1");
    await docs.listDocuments(A, 10, 0);
    await docs.deleteDocument(A, "doc-1", false, null);
    const reads = db.calls.filter((c) => /FROM documents|JOIN documents/.test(c.text));
    expect(reads.length).toBeGreaterThanOrEqual(5);
    for (const c of reads) {
      const m = c.text.match(/workspace_id = \$(\d+)/);
      expect(m).not.toBeNull();
      expect(c.values[Number(m![1]) - 1]).toBe("ws-a");
    }
  });

  test("ids that would escape the blob directory are rejected", () => {
    expect(() => docs.blobPathFor({ tenantId: "..", workspaceId: "ws" }, SHA)).toThrow();
    expect(docs.blobPathFor({ tenantId: "a/b", workspaceId: "ws" }, SHA)).toContain("a%2Fb");
  });
});
