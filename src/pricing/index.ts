import type { ListingDraft, PriceSuggestion } from "../types/listing.js";
import type { ResolvedLocale } from "../types/locale.js";
import type { FetchLike } from "../providers/types.js";
import { mapListingTaxonomy, type ListingTaxonomy } from "../taxonomy/map.js";
import { errorMessage } from "../util/errors.js";
import { DEFAULT_PRICE_COMPS_TIMEOUT_MS, HttpPriceComps } from "./external.js";
import { OfflinePriceComps, offlineSuggestion } from "./offline.js";
import type { PriceCompsProvider, PriceCompsRequest } from "./types.js";

export * from "./types.js";
export * from "./offline.js";
export * from "./external.js";

/**
 * Tries the external provider and falls back to the offline helper on ANY error (timeout, HTTP error, bad JSON,
 * wrong currency, misconfiguration). The fallback reason is recorded on the suggestion (`fallbackReason`).
 */
export class FallbackPriceComps implements PriceCompsProvider {
  readonly name: string;
  constructor(
    private readonly primary: PriceCompsProvider,
    private readonly fallback: PriceCompsProvider = new OfflinePriceComps(),
  ) {
    this.name = `${primary.name}+${fallback.name}`;
  }

  async suggest(request: PriceCompsRequest): Promise<PriceSuggestion> {
    try {
      return await this.primary.suggest(request);
    } catch (err) {
      const fallback = await this.fallback.suggest(request);
      return { ...fallback, fallbackReason: `${this.primary.name} unavailable: ${errorMessage(err)}`.slice(0, 500) };
    }
  }
}

/** Offline-only provider that reports why the configured external provider couldn't even be created. */
class MisconfiguredPriceComps implements PriceCompsProvider {
  readonly name = "offline";
  constructor(private readonly reason: string) {}
  async suggest(request: PriceCompsRequest): Promise<PriceSuggestion> {
    return { ...offlineSuggestion(request), fallbackReason: this.reason };
  }
}

export interface PriceCompsStatus {
  /** True when VIDEO_2_VINTED_PRICE_COMPS_URL is set. The URL and key themselves are never reported. */
  external: boolean;
  timeoutMs: number;
}

export function priceCompsStatus(env: NodeJS.ProcessEnv = process.env): PriceCompsStatus {
  return { external: !!env.VIDEO_2_VINTED_PRICE_COMPS_URL?.trim(), timeoutMs: Number(env.VIDEO_2_VINTED_PRICE_COMPS_TIMEOUT_MS) || DEFAULT_PRICE_COMPS_TIMEOUT_MS };
}

/**
 * Build the price-comps helper from the environment:
 * - no VIDEO_2_VINTED_PRICE_COMPS_URL → offline reference table only (no network, ever);
 * - URL set → external provider (optional VIDEO_2_VINTED_PRICE_COMPS_KEY, VIDEO_2_VINTED_PRICE_COMPS_TIMEOUT_MS) with offline fallback.
 */
export function createPriceCompsProvider({ env = process.env, fetchImpl }: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {}): PriceCompsProvider {
  const url = env.VIDEO_2_VINTED_PRICE_COMPS_URL?.trim();
  if (!url) return new OfflinePriceComps();
  try {
    const external = new HttpPriceComps({
      url,
      apiKey: env.VIDEO_2_VINTED_PRICE_COMPS_KEY?.trim() || undefined,
      timeoutMs: Number(env.VIDEO_2_VINTED_PRICE_COMPS_TIMEOUT_MS) || undefined,
      fetchImpl,
    });
    return new FallbackPriceComps(external);
  } catch (err) {
    return new MisconfiguredPriceComps(errorMessage(err));
  }
}

/** Build a price-comps request from an effective listing (taxonomy-mapped category / brand). */
export function priceCompsRequest(
  listing: Pick<ListingDraft, "category" | "brand" | "size" | "condition" | "title"> & { currency?: string },
  locale: Pick<ResolvedLocale, "currency" | "language" | "domain" | "taxonomyLanguage">,
  taxonomy: ListingTaxonomy = mapListingTaxonomy(listing, locale.taxonomyLanguage),
): PriceCompsRequest {
  return {
    categoryKey: taxonomy.category.key,
    category: listing.category,
    brand: taxonomy.brand.label ?? listing.brand,
    brandTier: taxonomy.brand.tier ?? null,
    condition: listing.condition,
    currency: (listing.currency ?? locale.currency).toUpperCase(),
    language: locale.language,
    domain: locale.domain,
    title: listing.title,
  };
}
