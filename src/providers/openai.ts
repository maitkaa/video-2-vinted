import { normalizeDraft, type ListingDraft } from "../types/index.js";
import { postJson } from "./http.js";
import { SYSTEM_PROMPT, buildUserPrompt, encodeImages, extractJson, labelCount } from "./prompt.js";
import { ProviderError, type FetchLike, type VisionInput, type VisionProvider } from "./types.js";

export interface OpenAIConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

interface ChatCompletion {
  choices?: Array<{ message?: { content?: string | null; refusal?: string | null } }>;
}

/** OpenAI Chat Completions (also works with OpenAI-compatible endpoints via OPENAI_BASE_URL). */
export class OpenAIProvider implements VisionProvider {
  readonly name = "openai";
  readonly model: string;
  private readonly baseUrl: string;

  constructor(private readonly cfg: OpenAIConfig) {
    this.model = cfg.model || "gpt-4o-mini";
    this.baseUrl = (cfg.baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "");
  }

  async analyze(input: VisionInput): Promise<ListingDraft> {
    const images = await encodeImages(input.images);
    const data = await postJson<ChatCompletion>({
      provider: this.name,
      url: `${this.baseUrl}/chat/completions`,
      headers: { authorization: `Bearer ${this.cfg.apiKey}` },
      fetchImpl: this.cfg.fetchImpl,
      body: {
        model: this.model,
        response_format: { type: "json_object" },
        temperature: 0.2,
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          {
            role: "user",
            content: [
              { type: "text", text: buildUserPrompt(input.hints, images.length, labelCount(input.images)) },
              ...images.map((img) => ({ type: "image_url", image_url: { url: `data:${img.mime};base64,${img.base64}`, detail: "auto" } })),
            ],
          },
        ],
      },
    });
    const message = data.choices?.[0]?.message;
    if (message?.refusal) throw new ProviderError(this.name, `model refused: ${message.refusal}`);
    if (!message?.content) throw new ProviderError(this.name, "empty response");
    return normalizeDraft(extractJson(message.content), input.hints);
  }
}
