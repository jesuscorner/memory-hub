// src/tika.ts — Apache Tika client
import { env } from "./db.ts";

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export async function tikaText(bytes: Uint8Array, mime?: string | null): Promise<string> {
  const r = await fetch(`${env.tikaUrl}/tika`, {
    method: "PUT",
    headers: {
      accept: "text/plain",
      ...(mime ? { "content-type": mime } : {}),
    },
    body: toArrayBuffer(bytes),
    signal: AbortSignal.timeout(120000),
  });
  if (!r.ok) throw new Error(`tika ${r.status}`);
  return await r.text();
}

export async function tikaMeta(
  bytes: Uint8Array,
  mime?: string | null,
): Promise<Record<string, unknown>> {
  const r = await fetch(`${env.tikaUrl}/meta`, {
    method: "PUT",
    headers: {
      accept: "application/json",
      ...(mime ? { "content-type": mime } : {}),
    },
    body: toArrayBuffer(bytes),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) throw new Error(`tika meta ${r.status}`);
  return (await r.json()) as Record<string, unknown>;
}
