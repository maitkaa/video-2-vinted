import { normalizeDraft, type ListingDraft } from "../types/index.js";
import { postJson } from "./http.js";
import { SYSTEM_PROMPT, buildUserPrompt, encodeImages, extractJson, labelCount } from "./prompt.js";
import { ProviderError, type FetchLike, type VisionInput, type VisionProvider } from "./types.js";

export interface GeminiConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  fetchImpl?: FetchLike;
}

interface GenerateContentResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; finishReason?: string }>;
  promptFeedback?: { blockReason?: string };
}

/** Google Gemini generateContent API (key sent in a header, never in the URL). */
export class GeminiProvider implements VisionProvider {
  readonly name = "gemini";
  readonly model: string;
  private readonly baseUrl: string;

  constructor(private readonly cfg: GeminiConfig) {
    this.model = cfg.model || "gemini-2.0-flash";
    this.baseUrl = (cfg.baseUrl || "https://generativelanguage.googleapis.com/v1beta").replace(/\/+$/, "");
  }

  async analyze(input: VisionInput): Promise<ListingDraft> {
    const images = await encodeImages(input.images);
    const data = await postJson<GenerateContentResponse>({
      provider: this.name,
      url: `${this.baseUrl}/models/${encodeURIComponent(this.model)}:generateContent`,
      headers: { "x-goog-api-key": this.cfg.apiKey },
      fetchImpl: this.cfg.fetchImpl,
      body: {
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [
          {
            role: "user",
            parts: [
              ...images.map((img) => ({ inline_data: { mime_type: img.mime, data: img.base64 } })),
              { text: buildUserPrompt(input.hints, images.length, labelCount(input.images)) },
            ],
          },
        ],
        generationConfig: { responseMimeType: "application/json", temperature: 0.2 },
      },
    });
    if (data.promptFeedback?.blockReason) throw new ProviderError(this.name, `blocked: ${data.promptFeedback.blockReason}`);
    const text = (data.candidates?.[0]?.content?.parts ?? []).map((p) => p.text ?? "").join("");
    if (!text) throw new ProviderError(this.name, `empty response (finishReason: ${data.candidates?.[0]?.finishReason ?? "unknown"})`);
    return normalizeDraft(extractJson(text), input.hints);
  }
}
