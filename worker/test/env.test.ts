// docker compose passes unset `${VAR:-}` variables as empty strings. A `??`
// chain stops at "", which made the worker ignore OPENAI_BASE_URL for chat
// generation and send every request to api.openai.com.
import { afterEach, describe, expect, test } from "bun:test";
import { firstEnv } from "../src/db.ts";

const saved = { ...process.env };
afterEach(() => { process.env = { ...saved }; });

describe("firstEnv", () => {
  test("skips empty and blank values", () => {
    process.env.MH_TEST_A = "";
    process.env.MH_TEST_B = "   ";
    process.env.MH_TEST_C = "http://proxy:1/v1";
    expect(firstEnv("MH_TEST_A", "MH_TEST_B", "MH_TEST_C")).toBe("http://proxy:1/v1");
  });
  test("returns empty when nothing is set", () => {
    delete process.env.MH_TEST_A;
    expect(firstEnv("MH_TEST_A")).toBe("");
  });
});
