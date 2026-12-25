import type { Condition, PriceSuggestion } from "../types/listing.js";
import type { BrandTier } from "../taxonomy/brands.js";

/** What a price-comps provider gets to work with (all derived from the effective listing + taxonomy mapping). */
export interface PriceCompsRequest {
  /** Canonical taxonomy category key (null if the category couldn't be mapped). */
  categoryKey: string | null;
  /** Category as written in the listing. */
  category: string | null;
  /** Canonical brand name if mapped, else the brand as written. */
  brand: string | null;
  /** Price tier of a known brand (null = unknown / unbranded). */
  brandTier: BrandTier | null;
  condition: Condition;
  /** ISO 4217 currency to answer in. */
  currency: string;
  language?: string;
  domain?: string;
  title?: string;
}

/** Suggests comparable prices for an item. Implementations must never throw secrets in error messages. */
export interface PriceCompsProvider {
  readonly name: string;
  suggest(request: PriceCompsRequest): Promise<PriceSuggestion>;
}

export class PriceCompsError extends Error {
  constructor(
    readonly provider: string,
    message: string,
  ) {
    super(`[price-comps:${provider}] ${message}`);
    this.name = "PriceCompsError";
  }
}
