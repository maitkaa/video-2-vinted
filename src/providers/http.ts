import { ProviderError, type FetchLike } from "./types.js";

export interface PostJsonOptions {
  provider: string;
  url: string;
  headers?: Record<string, string>;
  body: unknown;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

/** POST JSON with timeout and readable errors. Never includes request headers (API keys) in errors. */
export async function postJson<T = unknown>({ provider, url, headers = {}, body, fetchImpl = fetch, timeoutMs = 120_000 }: PostJsonOptions): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new ProviderError(provider, `request to ${new URL(url).origin} failed: ${reason}`);
  }
  const text = await res.text();
  if (!res.ok) {
    let detail = text.slice(0, 500);
    try {
      const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      detail = (typeof parsed.error === "string" ? parsed.error : parsed.error?.message) ?? parsed.message ?? detail;
    } catch {
      // keep raw text
    }
    throw new ProviderError(provider, `HTTP ${res.status}: ${detail}`, res.status);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ProviderError(provider, `invalid JSON response: ${text.slice(0, 200)}`, res.status);
  }
}
