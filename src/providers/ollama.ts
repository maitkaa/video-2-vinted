import { normalizeDraft, type ListingDraft } from "../types/index.js";
import { postJson } from "./http.js";
import { SYSTEM_PROMPT, buildUserPrompt, encodeImages, extractJson, labelCount } from "./prompt.js";
import { ProviderError, type FetchLike, type VisionInput, type VisionProvider } from "./types.js";

export interface OllamaConfig {
  baseUrl?: string;
  model?: string;
  fetchImpl?: FetchLike;
}

interface OllamaChatResponse {
  message?: { content?: string };
  error?: string;
}

/** Local Ollama server (no API key; images stay on your machine). */
export class OllamaProvider implements VisionProvider {
  readonly name = "ollama";
  readonly model: string;
  private readonly baseUrl: string;

  constructor(private readonly cfg: OllamaConfig = {}) {
    this.model = cfg.model || "llama3.2-vision";
    this.baseUrl = (cfg.baseUrl || "http://127.0.0.1:11434").replace(/\/+$/, "");
  }

  async analyze(input: VisionInput): Promise<ListingDraft> {
    const images = await encodeImages(input.images);
    const data = await postJson<OllamaChatResponse>({
      provider: this.name,
      url: `${this.baseUrl}/api/chat`,
      fetchImpl: this.cfg.fetchImpl,
      timeoutMs: 600_000,
      body: {
        model: this.model,
        stream: false,
        format: "json",
        options: { temperature: 0.2 },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildUserPrompt(input.hints, images.length, labelCount(input.images)), images: images.map((i) => i.base64) },
        ],
      },
    });
    if (data.error) throw new ProviderError(this.name, data.error);
    if (!data.message?.content) throw new ProviderError(this.name, "empty response");
    return normalizeDraft(extractJson(data.message.content), input.hints);
  }
}
