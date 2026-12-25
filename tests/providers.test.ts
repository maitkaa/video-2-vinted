import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  AnthropicProvider,
  GeminiProvider,
  MockProvider,
  OllamaProvider,
  OpenAIProvider,
  ProviderError,
  analyzeSession,
  createProvider,
  extractJson,
  resolveHints,
  resolveProviderName,
  type FetchLike,
} from "../src/providers/index.js";
import { ListingDraftSchema, PriceSchema, VINTED_LIMITS, localeForDomain, mergeListing, normalizeCondition, normalizeDomain, normalizeDraft, normalizePrice } from "../src/types/index.js";
import { WorkspaceStore } from "../src/store/store.js";
import { seedSession, tempDir } from "./helpers/seed.js";
import { writeTestJpg } from "./helpers/synthetic-video.js";

const FAKE_KEY = "test-key-not-real";

let imagePath: string;
beforeAll(async () => {
  const dir = await tempDir("v2v-providers-");
  imagePath = path.join(dir, "img.jpg");
  writeTestJpg(imagePath);
});

describe("ListingDraft schema & code-enforced Vinted constraints", () => {
  const valid = normalizeDraft({ title: "Shirt", description: "Nice", proposedPrice: { min: 5, recommended: 8, max: 10, currency: "EUR" } });

  it("accepts a normalized draft", () => {
    expect(ListingDraftSchema.safeParse(valid).success).toBe(true);
  });

  it("schema rejects unordered or negative prices, bad condition, overlong title", () => {
    expect(PriceSchema.safeParse({ min: 10, recommended: 5, max: 20, currency: "EUR" }).success).toBe(false);
    expect(PriceSchema.safeParse({ min: -1, recommended: 5, max: 20, currency: "EUR" }).success).toBe(false);
    expect(PriceSchema.safeParse({ min: 1, recommended: 5, max: 20, currency: "euro" }).success).toBe(false);
    expect(ListingDraftSchema.safeParse({ ...valid, condition: "mint" }).success).toBe(false);
    expect(ListingDraftSchema.safeParse({ ...valid, title: "x".repeat(101) }).success).toBe(false);
    expect(ListingDraftSchema.safeParse({ ...valid, title: "   " }).success).toBe(false);
    expect(ListingDraftSchema.safeParse({ ...valid, confidence: 1.5 }).success).toBe(false);
  });

  it("auto-orders unordered prices, clamps negatives and rounds to cents", () => {
    expect(normalizePrice({ min: 30, recommended: 10, max: 20, currency: "eur" })).toEqual({ min: 10, recommended: 20, max: 30, currency: "EUR" });
    expect(normalizePrice({ min: -5, recommended: 12.3456, max: 15.999 })).toEqual({ min: 0, recommended: 12.35, max: 16, currency: "EUR" });
    expect(normalizePrice({ recommended: "12,50 €" }, "PLN")).toEqual({ min: 10, recommended: 12.5, max: 15.63, currency: "PLN" });
    expect(normalizePrice(25)).toMatchObject({ recommended: 25 });
    expect(normalizePrice(undefined)).toEqual({ min: 0, recommended: 0, max: 0, currency: "EUR" });
    const p = normalizePrice({ min: 50, max: 10 });
    expect(p.min).toBeLessThanOrEqual(p.recommended);
    expect(p.recommended).toBeLessThanOrEqual(p.max);
  });

  it("clamps title to 100 chars (non-empty) and description to 2000 chars", () => {
    const long = normalizeDraft({ title: "Vintage ".repeat(30), description: "word ".repeat(1000) });
    expect(long.title.length).toBeLessThanOrEqual(VINTED_LIMITS.titleMaxLength);
    expect(long.title.length).toBeGreaterThan(80);
    expect(long.title).not.toMatch(/\s$/);
    expect(long.description.length).toBeLessThanOrEqual(VINTED_LIMITS.descriptionMaxLength);
    expect(normalizeDraft({ title: "  \n " }).title).toBe("Item");
    expect(normalizeDraft({ title: "Multi\nline   title" }).title).toBe("Multi line title");
  });

  it("normalizes condition synonyms, lists, nulls and confidence", () => {
    expect(normalizeCondition("New with tags")).toBe("new_with_tags");
    expect(normalizeCondition("brand new, never worn")).toBe("new_without_tags");
    expect(normalizeCondition("Like new")).toBe("very_good");
    expect(normalizeCondition("fair")).toBe("satisfactory");
    expect(normalizeCondition("good")).toBe("good");
    expect(normalizeCondition(42)).toBe("good");
    const d = normalizeDraft({ title: "x", brand: "N/A", colors: "red, Blue, red", materials: ["cotton", "", 3], confidence: 85 });
    expect(d.brand).toBeNull();
    expect(d.colors).toEqual(["red", "Blue"]);
    expect(d.materials).toEqual(["cotton", "3"]);
    expect(d.confidence).toBe(0.85);
    expect(normalizeDraft({ title: "x", confidence: -3 }).confidence).toBe(0);
  });

  it("mergeListing layers human edits over the AI draft and re-validates", () => {
    const merged = mergeListing(valid, { title: "  Edited  ", proposedPrice: { min: 20, recommended: 5, max: 10, currency: "EUR" } });
    expect(merged.title).toBe("Edited");
    expect(merged.description).toBe("Nice");
    expect(merged.proposedPrice).toEqual({ min: 5, recommended: 10, max: 20, currency: "EUR" });
  });

  it("maps Vinted domains to locale defaults", () => {
    expect(normalizeDomain("vinted.lt")).toBe("https://vinted.lt");
    expect(normalizeDomain(undefined)).toBe("https://www.vinted.com");
    expect(normalizeDomain("https://www.vinted.lt/")).toBe("https://www.vinted.lt");
    expect(localeForDomain("https://www.vinted.lt")).toEqual({ language: "lt", currency: "EUR" });
    expect(localeForDomain("vinted.pl")).toEqual({ language: "pl", currency: "PLN" });
    expect(resolveHints({ domain: "https://www.vinted.fr" })).toMatchObject({ language: "fr", currency: "EUR" });
    expect(resolveHints({ domain: "https://www.vinted.fr", language: "en" }).language).toBe("en");
  });
});

describe("JSON extraction from model output", () => {
  it("handles plain JSON, code fences and surrounding prose", () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Here you go:\n```json\n{"a": {"b": "}"}}\n```\nThanks')).toEqual({ a: { b: "}" } });
    expect(extractJson('Sure! {"title": "x \\" y", "n": [1,2]} hope this helps')).toEqual({ title: 'x " y', n: [1, 2] });
    expect(() => extractJson("no json here")).toThrow(/did not contain/);
  });
});

describe("Mock provider", () => {
  it("is deterministic and returns schema-valid drafts using hints", async () => {
    const p = new MockProvider();
    const input = { images: [{ path: imagePath, sharpness: 900 }], itemIndex: 2, hints: { language: "lt", currency: "EUR" } };
    const a = await p.analyze(input);
    const b = await p.analyze(input);
    expect(a).toEqual(b);
    expect(ListingDraftSchema.parse(a)).toEqual(a);
    expect(a.language).toBe("lt");
    expect(a.proposedPrice.min).toBeLessThanOrEqual(a.proposedPrice.recommended);
    expect(a.proposedPrice.recommended).toBeLessThanOrEqual(a.proposedPrice.max);
    const other = await p.analyze({ ...input, itemIndex: 3 });
    expect(other.title).not.toBe(a.title);
  });
});

describe("provider factory (BYOK)", () => {
  it("defaults to mock, honours VIDEO_2_VINTED_PROVIDER, rejects unknown names", () => {
    expect(resolveProviderName(undefined, {})).toBe("mock");
    expect(resolveProviderName(undefined, { VIDEO_2_VINTED_PROVIDER: "Gemini" })).toBe("gemini");
    expect(() => resolveProviderName("gpt5", {})).toThrow(/Unknown provider/);
    expect(createProvider("mock", { env: {} })).toBeInstanceOf(MockProvider);
  });

  it("requires the provider's API key and applies model defaults / env overrides", () => {
    expect(() => createProvider("openai", { env: {} })).toThrow(/OPENAI_API_KEY/);
    expect(() => createProvider("anthropic", { env: {} })).toThrow(/ANTHROPIC_API_KEY/);
    expect(() => createProvider("gemini", { env: {} })).toThrow(/GEMINI_API_KEY/);
    const openai = createProvider("openai", { env: { OPENAI_API_KEY: FAKE_KEY } });
    expect(openai).toBeInstanceOf(OpenAIProvider);
    expect(openai.model).toBe("gpt-4o-mini");
    expect(createProvider("openai", { env: { OPENAI_API_KEY: FAKE_KEY, OPENAI_MODEL: "gpt-x" } }).model).toBe("gpt-x");
    expect(createProvider("anthropic", { env: { ANTHROPIC_API_KEY: FAKE_KEY } }).model).toBe("claude-3-5-sonnet-latest");
    expect(createProvider("gemini", { env: { GEMINI_API_KEY: FAKE_KEY } }).model).toBe("gemini-2.0-flash");
    const ollama = createProvider("ollama", { env: {} });
    expect(ollama).toBeInstanceOf(OllamaProvider);
    expect(ollama.model).toBe("llama3.2-vision");
    expect(createProvider("ollama", { env: {}, model: "llava" }).model).toBe("llava");
  });
});

/** Fake fetch that records the request and replies with a canned body. */
function fakeFetch(reply: unknown, status = 200) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = [];
  const fn: FetchLike = async (url, init) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string>, body: JSON.parse(String(init?.body)) });
    return new Response(typeof reply === "string" ? reply : JSON.stringify(reply), { status, headers: { "content-type": "application/json" } });
  };
  return { fn, calls };
}

const MODEL_JSON = JSON.stringify({
  title: "Levi's 501 jeans",
  description: "Classic jeans",
  brand: "Levi's",
  category: "Men > Jeans",
  size: "W32",
  condition: "very good",
  colors: ["Blue"],
  materials: ["Cotton"],
  flaws: [],
  proposedPrice: { min: 40, recommended: 25, max: 30, currency: "EUR" },
  priceReasoning: "Comparable listings",
  confidence: 0.9,
  language: "en",
});

describe("HTTP providers (fetch-level, no real keys)", () => {
  const input = () => ({ images: [{ path: imagePath }], hints: { language: "en", currency: "EUR" } });

  it("OpenAI: sends bearer key + data-URL images, parses JSON content", async () => {
    const { fn, calls } = fakeFetch({ choices: [{ message: { content: "```json\n" + MODEL_JSON + "\n```" } }] });
    const p = new OpenAIProvider({ apiKey: FAKE_KEY, baseUrl: "https://example.test/v1/", fetchImpl: fn });
    const draft = await p.analyze(input());
    expect(calls[0]!.url).toBe("https://example.test/v1/chat/completions");
    expect(calls[0]!.headers.authorization).toBe(`Bearer ${FAKE_KEY}`);
    expect(calls[0]!.body.response_format).toEqual({ type: "json_object" });
    expect(calls[0]!.body.messages[1].content[1].image_url.url).toMatch(/^data:image\/jpeg;base64,/);
    expect(draft.condition).toBe("very_good");
    expect(draft.proposedPrice).toEqual({ min: 25, recommended: 30, max: 40, currency: "EUR" });
  });

  it("Anthropic: sends x-api-key + base64 image blocks", async () => {
    const { fn, calls } = fakeFetch({ content: [{ type: "text", text: MODEL_JSON }], stop_reason: "end_turn" });
    const draft = await new AnthropicProvider({ apiKey: FAKE_KEY, fetchImpl: fn }).analyze(input());
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.headers["x-api-key"]).toBe(FAKE_KEY);
    expect(calls[0]!.headers["anthropic-version"]).toBe("2023-06-01");
    expect(calls[0]!.body.messages[0].content[0]).toMatchObject({ type: "image", source: { type: "base64", media_type: "image/jpeg" } });
    expect(draft.title).toBe("Levi's 501 jeans");
  });

  it("Gemini: key in header (never in URL), inline_data images, JSON mime type", async () => {
    const { fn, calls } = fakeFetch({ candidates: [{ content: { parts: [{ text: MODEL_JSON }] } }] });
    const draft = await new GeminiProvider({ apiKey: FAKE_KEY, fetchImpl: fn }).analyze(input());
    expect(calls[0]!.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent");
    expect(calls[0]!.url).not.toContain(FAKE_KEY);
    expect(calls[0]!.headers["x-goog-api-key"]).toBe(FAKE_KEY);
    expect(calls[0]!.body.contents[0].parts[0].inline_data.mime_type).toBe("image/jpeg");
    expect(calls[0]!.body.generationConfig.responseMimeType).toBe("application/json");
    expect(draft.brand).toBe("Levi's");
  });

  it("Ollama: posts to /api/chat with base64 images and format=json", async () => {
    const { fn, calls } = fakeFetch({ message: { content: MODEL_JSON } });
    const draft = await new OllamaProvider({ baseUrl: "http://127.0.0.1:11434/", fetchImpl: fn }).analyze(input());
    expect(calls[0]!.url).toBe("http://127.0.0.1:11434/api/chat");
    expect(calls[0]!.body).toMatchObject({ model: "llama3.2-vision", stream: false, format: "json" });
    expect(calls[0]!.body.messages[1].images[0]).toMatch(/^[A-Za-z0-9+/]+=*$/);
    expect(draft.size).toBe("W32");
  });

  it("surfaces HTTP errors as ProviderError without leaking the key", async () => {
    const { fn } = fakeFetch({ error: { message: "Incorrect API key provided" } }, 401);
    const err = await new OpenAIProvider({ apiKey: FAKE_KEY, fetchImpl: fn }).analyze(input()).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.status).toBe(401);
    expect(err.message).toMatch(/HTTP 401: Incorrect API key/);
    expect(err.message).not.toContain(FAKE_KEY);
  });

  it("rejects non-JSON model output", async () => {
    const { fn } = fakeFetch({ choices: [{ message: { content: "I cannot help with that." } }] });
    await expect(new OpenAIProvider({ apiKey: FAKE_KEY, fetchImpl: fn }).analyze(input())).rejects.toThrow(/JSON/);
  });
});

describe("analyzeSession", () => {
  it("fills drafts for pending items, records failures, and re-pends re-analyzed approved items", async () => {
    const store = new WorkspaceStore(await tempDir("v2v-analyze-"));
    const s = await seedSession(store);
    await store.update(s.id, (x) => {
      x.items[2]!.frames.forEach((f) => (f.selected = false));
    });
    const out = await analyzeSession(store, s.id, new MockProvider());
    expect(out.analyzed).toEqual(["it-0", "it-1"]);
    expect(out.failed).toEqual([{ itemId: "it-2", error: "no selected frames" }]);
    expect(out.session.items[0]!.draft).not.toBeNull();
    expect(out.session.items[0]!.aiProvider).toBe("mock:mock-vision-1");
    expect(out.session.items[2]!.error).toMatch(/No selected frames/);

    await store.update(s.id, (x) => void (x.items[0]!.status = "approved"));
    const again = await analyzeSession(store, s.id, new MockProvider(), { scope: "unanalyzed" });
    expect(again.analyzed).toEqual([]);
    const all = await analyzeSession(store, s.id, new MockProvider(), { scope: "all", itemIds: ["it-0"] });
    expect(all.analyzed).toEqual(["it-0"]);
    expect(all.session.items[0]!.status).toBe("pending");
  });
});
