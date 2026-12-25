import { AppError } from "../util/errors.js";
import { AnthropicProvider } from "./anthropic.js";
import { GeminiProvider } from "./gemini.js";
import { MockProvider } from "./mock.js";
import { OllamaProvider } from "./ollama.js";
import { OpenAIProvider } from "./openai.js";
import type { FetchLike, VisionProvider } from "./types.js";

export const PROVIDER_NAMES = ["mock", "openai", "anthropic", "gemini", "ollama"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export function isProviderName(name: string): name is ProviderName {
  return (PROVIDER_NAMES as readonly string[]).includes(name);
}

/** Default provider: explicit → VIDEO_2_VINTED_PROVIDER → "mock". */
export function resolveProviderName(name?: string, env: NodeJS.ProcessEnv = process.env): ProviderName {
  const chosen = (name || env.VIDEO_2_VINTED_PROVIDER || "mock").trim().toLowerCase();
  if (!isProviderName(chosen)) throw new AppError(`Unknown provider "${chosen}". Choose one of: ${PROVIDER_NAMES.join(", ")}`);
  return chosen;
}

function requireKey(env: NodeJS.ProcessEnv, key: string, provider: string): string {
  const value = env[key]?.trim();
  if (!value) throw new AppError(`Provider "${provider}" needs ${key} in the environment (BYOK). See .env.example.`, 400, "missing_api_key");
  return value;
}

export interface CreateProviderOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: FetchLike;
  model?: string;
}

/** Build a vision provider from env vars (bring your own key). */
export function createProvider(name?: string, { env = process.env, fetchImpl, model }: CreateProviderOptions = {}): VisionProvider {
  const provider = resolveProviderName(name, env);
  switch (provider) {
    case "mock":
      return new MockProvider();
    case "openai":
      return new OpenAIProvider({
        apiKey: requireKey(env, "OPENAI_API_KEY", provider),
        model: model || env.OPENAI_MODEL,
        baseUrl: env.OPENAI_BASE_URL,
        fetchImpl,
      });
    case "anthropic":
      return new AnthropicProvider({
        apiKey: requireKey(env, "ANTHROPIC_API_KEY", provider),
        model: model || env.ANTHROPIC_MODEL,
        baseUrl: env.ANTHROPIC_BASE_URL,
        fetchImpl,
      });
    case "gemini":
      return new GeminiProvider({
        apiKey: requireKey(env, "GEMINI_API_KEY", provider),
        model: model || env.GEMINI_MODEL,
        baseUrl: env.GEMINI_BASE_URL,
        fetchImpl,
      });
    case "ollama":
      return new OllamaProvider({ baseUrl: env.OLLAMA_BASE_URL, model: model || env.OLLAMA_MODEL, fetchImpl });
  }
}
