// src/api/documents.ts
import { withScope, type Scope } from "../db.ts";
import { audit } from "../audit.ts";
import { config } from "../config.ts";
import { createHash } from "node:crypto";
import { writeFile, mkdir, readFile, unlink } from "node:fs/promises";
import { join, sep } from "node:path";

async function ensureDir(path: string) {
  await mkdir(path, { recursive: true });
}

/** One path segment from a tenant or workspace id; never "", "." or "..". */
function pathSegment(id: string): string {
  const seg = encodeURIComponent(id);
  if (!seg || seg === "." || seg === "..") throw new Error("invalid id for blob path");
  return seg;
}

/**
 * Blobs live under <BLOBS_DIR>/<tenant>/<workspace>/<sha[0:2]>/<sha>. Content
 * is deduplicated per workspace only (documents are unique on workspace_id +
 * sha256), so deleting a document can never remove another tenant's or
 * workspace's file.
 */
export function workspaceBlobDir(scope: Pick<Scope, "tenantId" | "workspaceId">): string {
  return join(config.blobsDir, pathSegment(scope.tenantId), pathSegment(scope.workspaceId));
}

export function blobPathFor(scope: Pick<Scope, "tenantId" | "workspaceId">, sha: string): string {
  if (!/^[0-9a-f]{64}$/.test(sha)) throw new Error("invalid sha256");
  return join(workspaceBlobDir(scope), sha.slice(0, 2), sha);
}

/** True when a stored blob_path belongs to the caller's workspace directory. */
export function ownsBlobPath(scope: Pick<Scope, "tenantId" | "workspaceId">, blobPath: string): boolean {
  return blobPath.startsWith(workspaceBlobDir(scope) + sep);
}

interface UploadResult {
  status: number;
  body: unknown;
}

/**
 * POST /documents
 * Accepts multipart/form-data with a "file" field or JSON {filename, content_b64}.
 */
export async function uploadDocument(
  scope: Scope,
  filename: string,
  bytes: Uint8Array,
  mimeType: string | null,
  docScope: "private" | "workspace" | "shared" | "public" = "workspace",
  metadata: Record<string, unknown> | undefined = undefined,
): Promise<UploadResult> {
  const sha = createHash("sha256").update(bytes).digest("hex");
  const blobPath = blobPathFor(scope, sha);
  await ensureDir(join(blobPath, ".."));
  await writeFile(blobPath, bytes);

  const result = await withScope(scope, async (tx) => {
    const rows = await tx<Array<{ id: string; created: boolean }>>`
      WITH ins AS (
        INSERT INTO documents (
          tenant_id, workspace_id, uploaded_by, scope,
          filename, mime_type, size_bytes, sha256, blob_path, status, metadata
        ) VALUES (
          ${scope.tenantId}, ${scope.workspaceId}, ${scope.userId}, ${docScope},
          ${filename}, ${mimeType}, ${bytes.length}, ${sha}, ${blobPath}, 'uploaded',
          ${tx.json(JSON.parse(JSON.stringify(metadata ?? {})))}
        )
        ON CONFLICT (workspace_id, sha256) DO UPDATE
          SET filename = EXCLUDED.filename,
              blob_path = EXCLUDED.blob_path,
              metadata = CASE
                WHEN EXCLUDED.metadata = '{}'::jsonb THEN documents.metadata
                ELSE EXCLUDED.metadata
              END
        RETURNING id, (xmax = 0) AS created
      )
      SELECT id::text, created FROM ins
    `;
    const doc = rows[0];

    if (doc.created) {
      // Enqueue the first pipeline job
      await tx`
        INSERT INTO ingestion_jobs (kind, payload)
        VALUES ('extract_text', ${tx.json({ document_id: doc.id })})
      `;
      await audit(tx, scope, "document.upload", "document", doc.id, {
        filename,
        size: bytes.length,
        sha,
      });
    }
    return doc;
  });

  return {
    status: result.created ? 201 : 200,
    body: { id: result.id, sha256: sha, status: "uploaded", created: result.created },
  };
}

export async function getDocument(scope: Scope, id: string) {
  const row = await withScope(scope, async (tx) => {
    const rows = await tx`
      SELECT id::text, filename, mime_type, size_bytes, sha256, status,
             doc_class, language, summary_short, summary_medium, summary_long,
             error, created_at, updated_at, scope::text,
             (SELECT count(*) FROM document_chunks WHERE document_id = documents.id) AS chunk_count
      FROM documents
      WHERE id = ${id} AND workspace_id = ${scope.workspaceId} AND deleted_at IS NULL
    `;
    return rows[0] ?? null;
  });
  if (!row) return { status: 404, body: { error: "not found" } };
  return { status: 200, body: row };
}

export async function getDocumentBlob(scope: Scope, id: string) {
  const row = await withScope(scope, async (tx) => {
    const rows = await tx<Array<{ blob_path: string; mime_type: string | null; filename: string }>>`
      SELECT blob_path, mime_type, filename FROM documents
      WHERE id = ${id} AND workspace_id = ${scope.workspaceId} AND deleted_at IS NULL
    `;
    return rows[0] ?? null;
  });
  if (!row) return null;
  const data = await readFile(row.blob_path);
  return { data, mimeType: row.mime_type ?? "application/octet-stream", filename: row.filename };
}

export async function listDocumentChunks(scope: Scope, id: string) {
  const rows = await withScope(scope, async (tx) => {
    return await tx`
      SELECT c.id::text, c.chunk_index, c.content, c.token_count, c.section_path, c.page_number
      FROM document_chunks c
      JOIN documents d ON d.id = c.document_id
      WHERE c.document_id = ${id} AND d.workspace_id = ${scope.workspaceId} AND d.deleted_at IS NULL
      ORDER BY c.chunk_index
    `;
  });
  return { status: 200, body: { chunks: rows } };
}

export async function deleteDocument(
  scope: Scope,
  id: string,
  hard: boolean,
  reason: string | null,
) {
  const blobPath = await withScope(scope, async (tx) => {
    const rows = await tx<Array<{ blob_path: string; sha256: string }>>`
      SELECT blob_path, sha256 FROM documents
      WHERE id = ${id} AND workspace_id = ${scope.workspaceId}
    `;
    if (rows.length === 0) return null;
    if (hard) {
      // Explicitly delete derived memories (CASCADE would remove them anyway)
      await tx`
        DELETE FROM memories WHERE id IN (
          SELECT memory_id FROM document_facts WHERE document_id = ${id}
        )
      `;
      await tx`DELETE FROM documents WHERE id = ${id} AND workspace_id = ${scope.workspaceId}`;
      await audit(tx, scope, "document.delete_hard", "document", id, {
        reason,
        sha256: rows[0].sha256,
      });
      return rows[0].blob_path;
    } else {
      await tx`UPDATE documents SET deleted_at = now() WHERE id = ${id} AND workspace_id = ${scope.workspaceId}`;
      await audit(tx, scope, "document.delete_soft", "document", id, { reason });
      return null;
    }
  });
  // Only files inside the caller's workspace directory are removed. A legacy
  // path (blobs stored by sha256 alone, shared across workspaces) is left in
  // place: under RLS the API cannot see whether another tenant references it.
  if (blobPath && !ownsBlobPath(scope, blobPath)) {
    console.warn(`[doc] kept legacy shared blob for deleted document ${id}`);
  } else if (blobPath) {
    try {
      await unlink(blobPath);
    } catch (e) {
      console.warn(`[doc] could not unlink blob: ${(e as Error).message}`);
    }
  }
  return { status: 204, body: null };
}

export async function listDocuments(scope: Scope, limit: number, offset: number) {
  const rows = await withScope(scope, async (tx) => {
    return await tx`
      SELECT id::text, filename, mime_type, size_bytes, sha256, status,
             doc_class, language, scope::text, created_at
      FROM documents WHERE workspace_id = ${scope.workspaceId} AND deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `;
  });
  return { status: 200, body: { documents: rows, limit, offset } };
}
