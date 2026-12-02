// OpenAI-compatible fetch with automatic fallback to secondary provider.
import { config } from "./config.ts";

const fbKey = process.env.OPENAI_FALLBACK_API_KEY ?? "";
const fbBaseUrl = process.env.OPENAI_FALLBACK_BASE_URL ?? "";

export async function fetchAI(url: string, init: RequestInit): Promise<Response> {
  // Try primary
  try {
    const res = await fetch(url, init);
    if (res.ok) return res;
    if (!fbKey) return res; // no fallback configured
    console.warn(`[fetchAI] primary ${res.status}, trying fallback`);
  } catch (e) {
    if (!fbKey) throw e;
    console.warn(`[fetchAI] primary error: ${(e as Error).message}, trying fallback`);
  }

  // Clone init with fallback auth
  const fbUrl = url.replace(config.openaiBaseUrl, fbBaseUrl);
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${fbKey}`);
  const fbInit: RequestInit = { ...init, headers };

  // Replace model if fallback model is configured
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