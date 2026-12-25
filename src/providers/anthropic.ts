import { normalizeDraft, type ListingDraft } from "../types/index.js";
import { postJson } from "./http.js";
import { SYSTEM_PROMPT, buildUserPrompt, encodeImages, extractJson, labelCount } from "./prompt.js";
import { ProviderError, type FetchLike, type VisionInput, type VisionProvider } from "./types.js";

export interface AnthropicConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

interface MessagesResponse {
  content?: Array<{ type: string; text?: string }>;
  stop_reason?: string;
}

/** Anthropic Messages API. */
export class AnthropicProvider implements VisionProvider {
  readonly name = "anthropic";
  readonly model: string;
  private readonly baseUrl: string;

  constructor(private readonly cfg: AnthropicConfig) {
    this.model = cfg.model || "claude-3-5-sonnet-latest";
    this.baseUrl = (cfg.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  }

  async analyze(input: VisionInput): Promise<ListingDraft> {
    const images = await encodeImages(input.images);
    const data = await postJson<MessagesResponse>({
      provider: this.name,
      url: `${this.baseUrl}/v1/messages`,
      headers: { "x-api-key": this.cfg.apiKey, "anthropic-version": "2023-06-01" },
      fetchImpl: this.cfg.fetchImpl,
      body: {
        model: this.model,
        max_tokens: 2000,
        system: SYSTEM_PROMPT,
        messages: [
          {
            role: "user",
            content: [
              ...images.map((img) => ({ type: "image", source: { type: "base64", media_type: img.mime, data: img.base64 } })),
              { type: "text", text: buildUserPrompt(input.hints, images.length, labelCount(input.images)) },
            ],
          },
        ],
      },
    });
    const text = (data.content ?? [])
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("\n");
    if (!text) throw new ProviderError(this.name, `empty response (stop_reason: ${data.stop_reason ?? "unknown"})`);
    return normalizeDraft(extractJson(text), input.hints);
  }
}
