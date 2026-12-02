import { describe, expect, test } from "bun:test";
import { checkAccess, isLoopback, parseOrigins } from "../src/http-guard.ts";

const cfg = { token: "s3cret-token-value", allowedOrigins: ["http://localhost:6274"] };
const h = (o: Record<string, string>) => new Headers(o);

describe("MCP HTTP guard", () => {
  test("rejects a missing or wrong bearer token", () => {
    expect(checkAccess(h({}), cfg)?.status).toBe(401);
    expect(checkAccess(h({ authorization: "Bearer nope" }), cfg)?.status).toBe(401);
    expect(checkAccess(h({ authorization: "Basic s3cret-token-value" }), cfg)?.status).toBe(401);
  });
  test("accepts the right token without an Origin (non-browser client)", () => {
    expect(checkAccess(h({ authorization: "Bearer s3cret-token-value" }), cfg)).toBeNull();
  });
  test("rejects a foreign Origin even with a valid token", () => {
    expect(checkAccess(h({ authorization: "Bearer s3cret-token-value", origin: "https://evil.example" }), cfg)?.status).toBe(403);
  });
  test("accepts an allowlisted Origin", () => {
    expect(checkAccess(h({ authorization: "Bearer s3cret-token-value", origin: "http://localhost:6274" }), cfg)).toBeNull();
  });
  test("an empty allowlist rejects every Origin", () => {
    expect(checkAccess(h({ authorization: "Bearer s3cret-token-value", origin: "http://localhost:6274" }), { ...cfg, allowedOrigins: [] })?.status).toBe(403);
  });
  test("helpers", () => {
    expect(parseOrigins(" http://a.test/, http://b.test ,")).toEqual(["http://a.test", "http://b.test"]);
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("0.0.0.0")).toBe(false);
  });
});
