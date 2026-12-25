import { z } from "zod";
import { normalizePrice } from "../types/normalize.js";
import type { PriceSuggestion } from "../types/listing.js";
import type { FetchLike } from "../providers/types.js";
import { PriceCompsError, type PriceCompsProvider, type PriceCompsRequest } from "./types.js";

export const DEFAULT_PRICE_COMPS_TIMEOUT_MS = 3000;

export interface HttpPriceCompsConfig {
  /** Endpoint that accepts POST JSON (see README "Price comps → external provider protocol"). */
  url: string;
  /** Optional bearer token, sent as `authorization: Bearer …` (never logged, never put in errors). */
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

const NumberLike = z.union([z.number(), z.string().regex(/^\s*\d+(?:[.,]\d+)?\s*$/)]).transform((v) => (typeof v === "number" ? v : Number(v.replace(",", "."))));

/** Accepted response shape: the fields at the top level, or under `suggestion`. */
const ResponseSchema = z.object({
  min: NumberLike.pipe(z.number().nonnegative()),
  recommended: NumberLike.pipe(z.number().positive()),
  max: NumberLike.pipe(z.number().nonnegative()),
  currency: z.string().regex(/^[A-Za-z]{3}$/).optional(),
  comps: z.number().int().nonnegative().optional(),
  confidence: z.number().min(0).max(1).optional(),
  reasoning: z.string().max(2000).optional(),
  source: z.string().max(60).optional(),
});

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/**
 * Optional external price-comps service (bring your own). Only used when configured; times out quickly
 * (default 3 s). Any failure is thrown as a PriceCompsError so the caller can fall back to the offline helper.
 */
export class HttpPriceComps implements PriceCompsProvider {
  readonly name: string;
  private readonly url: URL;
  private readonly timeoutMs: number;

  constructor(private readonly cfg: HttpPriceCompsConfig) {
    try {
      this.url = new URL(cfg.url);
    } catch {
      throw new PriceCompsError("external", "VIDEO_2_VINTED_PRICE_COMPS_URL is not a valid URL");
    }
    if (this.url.protocol !== "https:" && this.url.protocol !== "http:") throw new PriceCompsError("external", "price comps URL must be http(s)");
    this.name = `external:${this.url.host}`;
    this.timeoutMs = Math.min(15_000, Math.max(250, cfg.timeoutMs ?? DEFAULT_PRICE_COMPS_TIMEOUT_MS));
  }

  async suggest(req: PriceCompsRequest): Promise<PriceSuggestion> {
    const fetchImpl = this.cfg.fetchImpl ?? fetch;
    const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json" };
    if (this.cfg.apiKey) {
      if (this.url.protocol === "http:" && !LOOPBACK.has(this.url.hostname)) {
        throw new PriceCompsError(this.name, "refusing to send the API key over plain http (use https)");
      }
      headers.authorization = `Bearer ${this.cfg.apiKey}`;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new PriceCompsError(this.name, `timed out after ${this.timeoutMs} ms`));
      }, this.timeoutMs);
    });
    try {
      const body = {
        category: req.category,
        categoryKey: req.categoryKey,
        brand: req.brand,
        condition: req.condition,
        currency: req.currency,
        language: req.language ?? null,
        domain: req.domain ?? null,
        title: req.title ?? null,
      };
      const request = fetchImpl(this.url, { method: "POST", headers, body: JSON.stringify(body), signal: controller.signal }).catch((err: unknown) => {
        // Never echo the request (headers carry the key); only say what kind of failure it was.
        const reason = err instanceof Error ? (err.name === "AbortError" ? "aborted" : err.message) : String(err);
        throw new PriceCompsError(this.name, `request to ${this.url.origin} failed: ${reason}`);
      });
      // The loser of a race may still reject later (e.g. after an abort); keep that from becoming unhandled.
      request.catch(() => undefined);
      timeout.catch(() => undefined);
      const res = await Promise.race([request, timeout]);
      const reading = res.text();
      reading.catch(() => undefined);
      const text = await Promise.race([reading, timeout]);
      if (!res.ok) throw new PriceCompsError(this.name, `HTTP ${res.status}`);
      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new PriceCompsError(this.name, "response is not JSON");
      }
      const raw = json && typeof json === "object" && "suggestion" in json ? (json as { suggestion: unknown }).suggestion : json;
      const parsed = ResponseSchema.safeParse(raw);
      if (!parsed.success) throw new PriceCompsError(this.name, "response does not look like { min, recommended, max }");
      const r = parsed.data;
      const currency = (r.currency ?? req.currency).toUpperCase();
      if (currency !== req.currency.toUpperCase()) throw new PriceCompsError(this.name, `answered in ${currency}, expected ${req.currency}`);
      const p = normalizePrice({ min: r.min, recommended: r.recommended, max: r.max, currency }, currency);
      return {
        ...p,
        source: r.source ? `external:${r.source.replace(/[^\w.:-]/g, "").slice(0, 40)}` : this.name,
        reasoning: r.reasoning ?? `${r.comps !== undefined ? `${r.comps} comparable listing(s)` : "Comparable listings"} from ${this.url.host}.`,
        confidence: r.confidence ?? 0.6,
        comps: r.comps ?? null,
        categoryKey: req.categoryKey,
        fallbackReason: null,
        at: new Date().toISOString(),
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
