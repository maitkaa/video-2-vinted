import { z } from "zod";
import { ProviderHintsSchema, canonicalDomain, mergeListing, resolveLocale, type Item, type ProviderHints, type Session, type SessionLocale } from "../types/index.js";
import { createPriceCompsProvider, priceCompsRequest, type PriceCompsProvider } from "../pricing/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { listingFrames, orderedFrames, photoCap } from "../store/operations.js";
import { errorMessage } from "../util/errors.js";
import { mapLimit, nowIso } from "../util/misc.js";
import type { VisionProvider } from "./types.js";

export const AnalyzeScopeSchema = z.enum(["unanalyzed", "pending", "all"]);
export type AnalyzeScope = z.infer<typeof AnalyzeScopeSchema>;

export const AnalyzeRequestSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  scope: AnalyzeScopeSchema.default("pending"),
  itemIds: z.array(z.string()).optional(),
  hints: ProviderHintsSchema.default({}),
  concurrency: z.number().int().min(1).max(8).default(2),
  /** Also compute a price-comps suggestion for every analyzed item (stored as `priceComps`; the price is NOT changed). */
  comps: z.boolean().default(false),
});
export type AnalyzeRequest = z.input<typeof AnalyzeRequestSchema>;

export interface AnalyzeOutcome {
  session: Session;
  analyzed: string[];
  failed: Array<{ itemId: string; error: string }>;
  skipped: string[];
}

/**
 * Fill domain/language/currency: explicit hints → the session's stored locale → the domain's defaults
 * ($VINTED_DOMAIN, else vinted.com).
 */
export function resolveHints(hints: ProviderHints = {}, sessionLocale?: SessionLocale, env: NodeJS.ProcessEnv = process.env): ProviderHints {
  const locale = resolveLocale(hints, sessionLocale, env);
  return { ...hints, domain: locale.domain, language: locale.language, currency: locale.currency };
}

/** The locale fields a request chose explicitly (persisted on the session so later views/exports use them). */
export function explicitLocale(hints: ProviderHints = {}): SessionLocale {
  const out: SessionLocale = {};
  if (hints.domain) out.domain = canonicalDomain(hints.domain);
  if (hints.language) out.language = hints.language;
  if (hints.currency) out.currency = hints.currency.toUpperCase();
  return out;
}

/** Merge explicit locale choices into a session (in place). Returns true if anything changed. */
export function applySessionLocale(session: Session, locale: SessionLocale): boolean {
  const next = { ...session.locale, ...locale };
  if (Object.keys(next).length === 0) return false;
  const changed = JSON.stringify(next) !== JSON.stringify(session.locale ?? {});
  session.locale = next as Session["locale"];
  return changed;
}

export interface AnalyzeOptions {
  /** Price-comps helper used when `comps` is requested (default: from the environment, offline fallback). */
  priceComps?: PriceCompsProvider;
}

function inScope(item: Item, scope: AnalyzeScope): boolean {
  if (item.status === "listed" || item.status === "exported") return false;
  if (scope === "unanalyzed") return item.status === "pending" && !item.draft;
  if (scope === "pending") return item.status === "pending";
  return true;
}

/**
 * Run a vision provider over a session's items. Provider calls happen outside the store lock;
 * each result is written back as it arrives. Analyzing an approved item (scope "all") sends it back
 * to `pending` so a human re-reviews the new draft.
 */
export async function analyzeSession(
  store: WorkspaceStore,
  sessionId: string,
  provider: VisionProvider,
  request: AnalyzeRequest = {},
  onProgress?: (msg: string) => void,
  opts: AnalyzeOptions = {},
): Promise<AnalyzeOutcome> {
  const req = AnalyzeRequestSchema.parse(request);
  const session = await store.get(sessionId);
  const chosen = explicitLocale(req.hints);
  const hints = resolveHints(req.hints, session.locale);
  const locale = resolveLocale(hints);
  const comps = req.comps ? (opts.priceComps ?? createPriceCompsProvider()) : null;
  const wanted = req.itemIds?.length ? new Set(req.itemIds) : null;
  const targets = session.items.filter((i) => (wanted ? wanted.has(i.id) && i.status !== "listed" && i.status !== "exported" : inScope(i, req.scope)));
  const skipped = session.items.filter((i) => !targets.includes(i)).map((i) => i.id);
  const analyzed: string[] = [];
  const failed: AnalyzeOutcome["failed"] = [];

  await mapLimit(targets, req.concurrency, async (item) => {
    // The listing photos (never more than the photo cap) ...
    const frames = listingFrames(item, photoCap(session)).filter((f) => f.role !== "label");
    // Label/tag crops always go along as OCR aids (after the photos), selected as listing photos or not.
    const labels = orderedFrames(item).filter((f) => f.role === "label");
    let update: (it: Item) => void;
    if (frames.length === 0) {
      failed.push({ itemId: item.id, error: "no selected frames" });
      update = (it) => void (it.error = "No selected frames to analyze");
    } else {
      try {
        const draft = await provider.analyze({
          images: [...frames, ...labels].map((f) => ({
            path: store.framePath(sessionId, f.filename),
            timestampSec: f.timestampSec,
            sharpness: f.sharpness,
            role: f.role,
          })),
          hints,
          itemKey: item.id,
          itemIndex: item.index,
        });
        analyzed.push(item.id);
        let suggestion: Item["priceComps"] = undefined;
        if (comps) {
          // A price-comps failure never fails the analysis (the built-in helpers don't throw anyway).
          try {
            const listing = mergeListing(draft, item.edits, { currency: locale.currency });
            suggestion = await comps.suggest(priceCompsRequest({ ...listing, currency: listing.proposedPrice.currency }, locale));
          } catch (err) {
            onProgress?.(`Item ${item.index + 1}: price comps failed: ${errorMessage(err)}`);
          }
        }
        update = (it) => {
          if (suggestion) it.priceComps = suggestion;
          it.draft = draft;
          it.aiProvider = `${provider.name}:${provider.model}`;
          it.analyzedAt = nowIso();
          it.error = null;
          if (it.status === "approved" || it.status === "rejected") it.status = "pending";
        };
        onProgress?.(`Analyzed item ${item.index + 1}: ${draft.title}`);
      } catch (err) {
        const msg = errorMessage(err);
        failed.push({ itemId: item.id, error: msg });
        update = (it) => void (it.error = msg);
        onProgress?.(`Item ${item.index + 1} failed: ${msg}`);
      }
    }
    await store.update(sessionId, (s) => {
      const it = s.items.find((x) => x.id === item.id);
      if (!it) return;
      update(it);
      it.updatedAt = nowIso();
    });
  });

  const final = await store.update(sessionId, (s) => {
    applySessionLocale(s, chosen);
    s.logs.push({
      at: nowIso(),
      level: failed.length ? "warn" : "info",
      event: "analyze",
      message: `${provider.name}:${provider.model} analyzed ${analyzed.length} item(s), ${failed.length} failed, ${skipped.length} skipped`,
    });
  });
  return { session: final, analyzed, failed, skipped };
}
