// src/http-guard.ts — access checks for the Streamable HTTP transport.
//
//   * Origin: browsers attach an Origin header; a page on another site (or a
//     DNS-rebinding attack against localhost) must not be able to drive the
//     server. Requests carrying an Origin that is not explicitly allowed get
//     403. Non-browser MCP clients send no Origin and are unaffected.
//   * Authentication: every /mcp request needs "Authorization: Bearer <token>".
import { createHash, timingSafeEqual } from "node:crypto";

export interface GuardConfig {
  token: string | null;
  allowedOrigins: string[];
}

export function parseOrigins(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((o) => o.trim().replace(/\/$/, ""))
    .filter(Boolean);
}

function sameSecret(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

/** Returns null when the request may proceed, otherwise the HTTP status and message. */
export function checkAccess(headers: Headers, cfg: GuardConfig): { status: number; error: string } | null {
  const origin = headers.get("origin");
  if (origin !== null && !cfg.allowedOrigins.includes(origin.replace(/\/$/, ""))) {
    return { status: 403, error: "origin not allowed" };
  }
  if (cfg.token) {
    const m = /^Bearer\s+(\S+)$/i.exec((headers.get("authorization") ?? "").trim());
    if (!m || !sameSecret(m[1], cfg.token)) return { status: 401, error: "unauthorized" };
  }
  return null;
}

export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}
