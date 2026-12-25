import type { Condition, PriceSuggestion } from "../types/listing.js";
import type { BrandTier } from "../taxonomy/brands.js";
import { categoryLabel, getCategory } from "../taxonomy/categories.js";
import type { PriceCompsProvider, PriceCompsRequest } from "./types.js";

/**
 * Bundled reference table: rough typical second-hand price ranges in EUR for an item in "good" condition
 * from a mid-market brand, as [min, typical, max].
 *
 * HONESTY NOTE: these are hand-picked ballpark figures for drafting, NOT live market data and not scraped from
 * Vinted. Real prices vary a lot by brand, model, season and country. Always sanity-check before listing.
 */
export const REFERENCE_PRICES_EUR: Readonly<Record<string, readonly [number, number, number]>> = {
  "women/clothing/dresses": [6, 12, 25],
  "women/clothing/tops": [3, 6, 12],
  "women/clothing/jumpers": [5, 10, 20],
  "women/clothing/hoodies": [5, 10, 20],
  "women/clothing/outerwear": [12, 25, 60],
  "women/clothing/jeans": [6, 12, 25],
  "women/clothing/trousers": [5, 10, 20],
  "women/clothing/skirts": [4, 8, 16],
  "women/clothing/shorts": [3, 6, 12],
  "women/clothing/activewear": [5, 10, 20],
  "women/clothing/swimwear": [4, 8, 15],
  "women/clothing": [4, 9, 20],
  "women/shoes/trainers": [12, 25, 50],
  "women/shoes/boots": [15, 30, 60],
  "women/shoes/heels": [8, 15, 30],
  "women/shoes/flats": [6, 12, 22],
  "women/shoes/sandals": [6, 12, 22],
  "women/shoes": [8, 18, 40],
  "women/bags/handbags": [10, 20, 45],
  "women/bags/crossbody": [8, 16, 35],
  "women/bags/backpacks": [8, 15, 30],
  "women/bags": [8, 18, 40],
  "women/accessories/jewellery": [3, 8, 20],
  "women/accessories/scarves": [3, 6, 12],
  "women/accessories/hats": [3, 6, 12],
  "women/accessories/belts": [3, 7, 15],
  "women/accessories/watches": [10, 25, 60],
  "women/accessories": [3, 8, 18],
  "women": [4, 10, 25],
  "men/clothing/tshirts": [3, 7, 14],
  "men/clothing/shirts": [5, 10, 20],
  "men/clothing/jumpers": [6, 12, 25],
  "men/clothing/hoodies": [8, 15, 30],
  "men/clothing/outerwear": [15, 30, 70],
  "men/clothing/jeans": [8, 15, 30],
  "men/clothing/trousers": [6, 12, 22],
  "men/clothing/shorts": [4, 8, 15],
  "men/clothing/suits": [15, 35, 80],
  "men/clothing/activewear": [5, 12, 25],
  "men/clothing/swimwear": [4, 8, 15],
  "men/clothing": [5, 10, 22],
  "men/shoes/trainers": [15, 30, 60],
  "men/shoes/boots": [18, 35, 70],
  "men/shoes/formal": [12, 25, 50],
  "men/shoes/sandals": [6, 12, 22],
  "men/shoes": [12, 25, 50],
  "men/bags": [8, 18, 40],
  "men/accessories/watches": [12, 30, 70],
  "men/accessories": [4, 10, 22],
  "men": [5, 12, 28],
  "kids/girls": [2, 5, 10],
  "kids/boys": [2, 5, 10],
  "kids/baby": [2, 4, 8],
  "kids/shoes": [4, 8, 15],
  "kids/toys": [4, 10, 25],
  "kids": [2, 6, 12],
  "home/kitchen": [3, 8, 20],
  "home/decor": [3, 8, 20],
  "home/textiles": [4, 10, 22],
  "home": [3, 8, 20],
  "entertainment/books": [2, 4, 8],
  "entertainment/games": [8, 18, 40],
  "entertainment": [3, 8, 20],
};
/** Used when the category is unknown. */
export const GENERIC_REFERENCE_EUR: readonly [number, number, number] = [3, 8, 20];

export const CONDITION_FACTORS: Readonly<Record<Condition, number>> = {
  new_with_tags: 1.5,
  new_without_tags: 1.3,
  very_good: 1.12,
  good: 1,
  satisfactory: 0.65,
};

export const BRAND_TIER_FACTORS: Readonly<Record<BrandTier, number>> = { budget: 0.7, mid: 1, premium: 1.6, luxury: 4 };
/** No brand at all (unbranded / unknown): slightly below a mid-market brand. */
export const NO_BRAND_FACTOR = 0.9;

/** Fixed, rough reference exchange rates (1 EUR = x). Not live rates; only used to express the EUR table locally. */
export const REFERENCE_RATES: Readonly<Record<string, number>> = { EUR: 1, GBP: 0.85, USD: 1.08, PLN: 4.3, CZK: 25, HUF: 395, RON: 5, SEK: 11.3, DKK: 7.46 };

/** Round to a "nice" listing price: 0.5 steps below 10, whole units below 100, then 2 significant digits. */
export function nicePrice(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value < 10) return Math.max(0.5, Math.round(value * 2) / 2);
  const step = value < 100 ? 1 : 10 ** (Math.floor(Math.log10(value)) - 1);
  return Math.round(value / step) * step;
}

function referenceFor(categoryKey: string | null): { key: string | null; range: readonly [number, number, number]; exact: boolean } {
  let key = categoryKey;
  let exact = true;
  while (key) {
    const range = REFERENCE_PRICES_EUR[key];
    if (range) return { key, range, exact };
    exact = false;
    key = key.includes("/") ? key.slice(0, key.lastIndexOf("/")) : null;
  }
  return { key: null, range: GENERIC_REFERENCE_EUR, exact: false };
}

const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2));

/** Deterministic offline estimate from the bundled reference table. Never needs the network; never throws. */
export function offlineSuggestion(req: PriceCompsRequest, at = new Date().toISOString()): PriceSuggestion {
  const ref = referenceFor(req.categoryKey);
  const conditionFactor = CONDITION_FACTORS[req.condition] ?? 1;
  const brandFactor = req.brandTier ? BRAND_TIER_FACTORS[req.brandTier] : req.brand ? 1 : NO_BRAND_FACTOR;
  const wanted = req.currency.toUpperCase();
  const rate = REFERENCE_RATES[wanted];
  const currency = rate ? wanted : "EUR";
  const k = conditionFactor * brandFactor * (rate ?? 1);
  let [min, recommended, max] = ref.range.map((v) => nicePrice(v * k)) as [number, number, number];
  if (recommended <= min) recommended = nicePrice(min * 1.25);
  if (max <= recommended) max = nicePrice(recommended * 1.5);

  const where = ref.key ? categoryLabel(ref.key, "en") : "an item of unknown category";
  const lines = [
    `Offline reference table (rough guidance, not live market data): typical second-hand price for ${where} in good condition ≈ ${ref.range[0]}–${ref.range[2]} EUR (typically ${ref.range[1]}).`,
  ];
  if (!ref.exact && req.categoryKey && ref.key) lines.push(`No figure for ${categoryLabel(req.categoryKey, "en") || req.categoryKey}; used the parent category.`);
  if (!req.categoryKey) lines.push(`Category ${req.category ? `"${req.category}" ` : ""}not mapped; used a generic range.`);
  if (conditionFactor !== 1) lines.push(`Condition ${req.condition.replace(/_/g, " ")}: ×${conditionFactor}.`);
  if (req.brandTier) lines.push(`Brand ${req.brand} (${req.brandTier}): ×${BRAND_TIER_FACTORS[req.brandTier]}.`);
  else if (req.brand) lines.push(`Brand ${req.brand} is not in the built-in list: no brand adjustment.`);
  else lines.push(`No brand: ×${NO_BRAND_FACTOR}.`);
  if (rate && currency !== "EUR") lines.push(`Converted at a fixed reference rate (1 EUR ≈ ${fmt(rate)} ${currency}).`);
  if (!rate) lines.push(`No reference rate for ${wanted}; prices are in EUR.`);
  const confidence = ref.key && getCategory(ref.key) ? (ref.exact ? 0.35 : 0.25) : 0.15;
  return {
    min,
    recommended,
    max,
    currency,
    source: "offline",
    reasoning: lines.join(" "),
    confidence,
    comps: null,
    categoryKey: ref.key,
    fallbackReason: null,
    at,
  };
}

/** The always-available built-in price-comps helper. */
export class OfflinePriceComps implements PriceCompsProvider {
  readonly name = "offline";
  async suggest(request: PriceCompsRequest): Promise<PriceSuggestion> {
    return offlineSuggestion(request);
  }
}
