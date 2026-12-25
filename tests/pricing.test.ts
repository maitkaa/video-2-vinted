import { describe, expect, it } from "vitest";
import {
  FallbackPriceComps,
  HttpPriceComps,
  OfflinePriceComps,
  createPriceCompsProvider,
  nicePrice,
  offlineSuggestion,
  priceCompsRequest,
  priceCompsStatus,
  type PriceCompsRequest,
} from "../src/pricing/index.js";
import { resolveLocale, type PriceSuggestion } from "../src/types/index.js";
import type { FetchLike } from "../src/providers/index.js";

const SECRET = "sk-price-comps-test-not-real";

const req = (over: Partial<PriceCompsRequest> = {}): PriceCompsRequest => ({
  categoryKey: "women/clothing/dresses",
  category: "Women > Clothing > Dresses",
  brand: "Zara",
  brandTier: "mid",
  condition: "good",
  currency: "EUR",
  ...over,
});

const strip = ({ at: _at, ...rest }: PriceSuggestion) => rest;

/** A fetch that must never be called (proves the offline path never touches the network). */
const forbiddenFetch: FetchLike = async () => {
  throw new Error("network must not be used");
};

describe("offline price comps (bundled reference table)", () => {
  it("is deterministic and ordered", () => {
    const a = offlineSuggestion(req());
    const b = offlineSuggestion(req());
    expect(strip(a)).toEqual(strip(b));
    expect(a).toMatchObject({ min: 6, recommended: 12, max: 25, currency: "EUR", source: "offline", categoryKey: "women/clothing/dresses", fallbackReason: null, comps: null });
    expect(a.min).toBeLessThan(a.recommended);
    expect(a.recommended).toBeLessThan(a.max);
    expect(a.reasoning).toMatch(/not live market data/);
  });

  it("adjusts for condition (monotonic) and brand tier", () => {
    const order = ["new_with_tags", "new_without_tags", "very_good", "good", "satisfactory"] as const;
    const recs = order.map((condition) => offlineSuggestion(req({ condition })).recommended);
    for (let i = 1; i < recs.length; i++) expect(recs[i - 1]!).toBeGreaterThan(recs[i]!);
    const budget = offlineSuggestion(req({ brand: "Primark", brandTier: "budget" })).recommended;
    const premium = offlineSuggestion(req({ brand: "Patagonia", brandTier: "premium" })).recommended;
    const luxury = offlineSuggestion(req({ brand: "Gucci", brandTier: "luxury" })).recommended;
    expect(budget).toBeLessThan(12);
    expect(premium).toBeGreaterThan(12);
    expect(luxury).toBeGreaterThan(premium);
    const r = offlineSuggestion(req({ condition: "very_good", brand: "Patagonia", brandTier: "premium" }));
    expect(r.reasoning).toMatch(/×1\.12/);
    expect(r.reasoning).toMatch(/Patagonia \(premium\)/);
  });

  it("walks up to a parent category, falls back to a generic range, converts currencies", () => {
    const parent = offlineSuggestion(req({ categoryKey: "men/bags/backpacks" }));
    expect(parent.categoryKey).toBe("men/bags");
    expect(parent.reasoning).toMatch(/parent category/);
    const generic = offlineSuggestion(req({ categoryKey: null, category: "Spaceship parts" }));
    expect(generic).toMatchObject({ categoryKey: null, min: 3, recommended: 8, max: 20, confidence: 0.15 });
    expect(generic.reasoning).toMatch(/not mapped/);
    const pln = offlineSuggestion(req({ currency: "PLN" }));
    expect(pln).toMatchObject({ currency: "PLN", recommended: 52 });
    expect(pln.reasoning).toMatch(/fixed reference rate/);
    const unknown = offlineSuggestion(req({ currency: "JPY" }));
    expect(unknown.currency).toBe("EUR");
    expect(unknown.reasoning).toMatch(/No reference rate for JPY/);
  });

  it("rounds to nice listing prices", () => {
    expect(nicePrice(7.26)).toBe(7.5);
    expect(nicePrice(13.4)).toBe(13);
    expect(nicePrice(1234)).toBe(1200);
    expect(nicePrice(0)).toBe(0);
  });

  it("builds requests from a listing via the taxonomy (category key, canonical brand, tier)", () => {
    const loc = resolveLocale({ domain: "vinted.de" }, {}, {});
    const r = priceCompsRequest({ title: "Jeans", category: "Herren > Kleidung > Jeans", brand: "levis", size: "W32", condition: "very_good" }, loc);
    expect(r).toMatchObject({ categoryKey: "men/clothing/jeans", brand: "Levi's", brandTier: "mid", currency: "EUR", language: "de", domain: "https://www.vinted.de" });
  });
});

describe("price comps provider factory", () => {
  it("is offline-only without configuration and never uses the network", async () => {
    const p = createPriceCompsProvider({ env: {}, fetchImpl: forbiddenFetch });
    expect(p).toBeInstanceOf(OfflinePriceComps);
    expect((await p.suggest(req())).source).toBe("offline");
    expect(priceCompsStatus({})).toEqual({ external: false, timeoutMs: 3000 });
    expect(priceCompsStatus({ VIDEO_2_VINTED_PRICE_COMPS_URL: "https://comps.example" }).external).toBe(true);
  });

  it("an invalid URL falls back to offline with a reason", async () => {
    const p = createPriceCompsProvider({ env: { VIDEO_2_VINTED_PRICE_COMPS_URL: "not a url" }, fetchImpl: forbiddenFetch });
    const s = await p.suggest(req());
    expect(s.source).toBe("offline");
    expect(s.fallbackReason).toMatch(/not a valid URL/);
  });
});

describe("external price comps provider (mocked fetch)", () => {
  const env = (extra: Record<string, string> = {}) => ({ VIDEO_2_VINTED_PRICE_COMPS_URL: "https://comps.example/api/suggest", VIDEO_2_VINTED_PRICE_COMPS_KEY: SECRET, ...extra });

  it("uses the external answer when it works (bearer key, request body)", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl: FetchLike = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(JSON.stringify({ suggestion: { min: 9, recommended: "14,5", max: 20, currency: "EUR", comps: 37, source: "acme" } }), { status: 200 });
    };
    const s = await createPriceCompsProvider({ env: env(), fetchImpl }).suggest(req());
    expect(s).toMatchObject({ min: 9, recommended: 14.5, max: 20, currency: "EUR", comps: 37, source: "external:acme", fallbackReason: null });
    expect(calls).toHaveLength(1);
    expect((calls[0]!.init!.headers as Record<string, string>).authorization).toBe(`Bearer ${SECRET}`);
    expect(JSON.parse(String(calls[0]!.init!.body))).toMatchObject({ categoryKey: "women/clothing/dresses", brand: "Zara", condition: "good", currency: "EUR" });
  });

  it("falls back to offline on HTTP errors without leaking the key", async () => {
    const fetchImpl: FetchLike = async () => new Response(`upstream says no, key=${SECRET}`, { status: 500 });
    const s = await createPriceCompsProvider({ env: env(), fetchImpl }).suggest(req());
    expect(s.source).toBe("offline");
    expect(s.fallbackReason).toMatch(/HTTP 500/);
    expect(JSON.stringify(s)).not.toContain(SECRET);
    expect(strip({ ...s, fallbackReason: null })).toEqual(strip(offlineSuggestion(req())));
  });

  it("falls back on network errors", async () => {
    const fetchImpl: FetchLike = async () => {
      throw new TypeError("fetch failed");
    };
    const s = await createPriceCompsProvider({ env: env(), fetchImpl }).suggest(req());
    expect(s).toMatchObject({ source: "offline" });
    expect(s.fallbackReason).toMatch(/comps\.example.*fetch failed/);
    expect(s.fallbackReason).not.toContain(SECRET);
  });

  it("times out quickly and falls back (even if fetch ignores the abort signal)", async () => {
    let aborted = false;
    const hanging: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        });
      });
    const t0 = Date.now();
    const s = await createPriceCompsProvider({ env: env({ VIDEO_2_VINTED_PRICE_COMPS_TIMEOUT_MS: "250" }), fetchImpl: hanging }).suggest(req());
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(aborted).toBe(true);
    expect(s.source).toBe("offline");
    expect(s.fallbackReason).toMatch(/timed out after 250 ms/);

    const deaf: FetchLike = () => new Promise(() => undefined); // never settles, ignores the signal
    const t1 = Date.now();
    const s2 = await new FallbackPriceComps(new HttpPriceComps({ url: "https://comps.example", timeoutMs: 250, fetchImpl: deaf })).suggest(req());
    expect(Date.now() - t1).toBeLessThan(2000);
    expect(s2.fallbackReason).toMatch(/timed out/);
  });

  it("falls back on malformed JSON, wrong shape or wrong currency", async () => {
    const answer = (body: string): FetchLike => async () => new Response(body, { status: 200 });
    for (const [body, reason] of [
      ["<html>", /not JSON/],
      [JSON.stringify({ price: 12 }), /does not look like/],
      [JSON.stringify({ min: 1, recommended: 0, max: 2 }), /does not look like/],
      [JSON.stringify({ min: 40, recommended: 50, max: 60, currency: "PLN" }), /answered in PLN, expected EUR/],
    ] as const) {
      const s = await createPriceCompsProvider({ env: env(), fetchImpl: answer(body) }).suggest(req());
      expect(s.source).toBe("offline");
      expect(s.fallbackReason).toMatch(reason);
    }
  });

  it("refuses to send the key over plain http to a non-local host (falls back), but allows localhost", async () => {
    let called = 0;
    const ok: FetchLike = async () => {
      called++;
      return new Response(JSON.stringify({ min: 5, recommended: 7, max: 9 }), { status: 200 });
    };
    const insecure = await createPriceCompsProvider({ env: env({ VIDEO_2_VINTED_PRICE_COMPS_URL: "http://comps.example/x" }), fetchImpl: ok }).suggest(req());
    expect(called).toBe(0);
    expect(insecure.fallbackReason).toMatch(/plain http/);
    const local = await createPriceCompsProvider({ env: env({ VIDEO_2_VINTED_PRICE_COMPS_URL: "http://127.0.0.1:9999/x" }), fetchImpl: ok }).suggest(req());
    expect(called).toBe(1);
    expect(local).toMatchObject({ recommended: 7, source: "external:127.0.0.1:9999" });
  });
});
