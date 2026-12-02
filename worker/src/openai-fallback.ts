// OpenAI-compatible fetch with automatic fallback to secondary provider.
import { env } from "./db.ts";

const fbKey = process.env.OPENAI_FALLBACK_API_KEY ?? "";
const fbBaseUrl = (process.env.OPENAI_FALLBACK_BASE_URL ?? "").replace(/\/$/, "");

export async function fetchAI(url: string, init: RequestInit): Promise<Response> {
  try {
    const res = await fetch(url, init);
    if (res.ok) return res;
    if (!fbKey || !fbBaseUrl) return res;
    console.warn(`[fetchAI] primary ${res.status}, trying fallback`);
  } catch (e) {
    if (!fbKey || !fbBaseUrl) throw e;
    console.warn(`[fetchAI] primary error: ${(e as Error).message}, trying fallback`);
  }

  let fbUrl = url;
  try {
    const u = new URL(url);
    fbUrl = `${fbBaseUrl}${u.pathname}${u.search}`;
  } catch {
    fbUrl = `${fbBaseUrl}/chat/completions`;
  }

  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${fbKey}`);
  const fbInit: RequestInit = { ...init, headers };

  if (init.body) {
    try {
      const body = JSON.parse(init.body as string);
      const fbModel = process.env.LLM_FALLBACK_MODEL;
      if (fbModel && body.model) body.model = fbModel;
      fbInit.body = JSON.stringify(body);
    } catch {}
  }

  return fetch(fbUrl, fbInit);
}
