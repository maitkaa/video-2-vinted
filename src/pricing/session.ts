import type { Item, PriceSuggestion, Session } from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { applyItemPatch, effectiveListing, findItem, sessionLocale } from "../store/operations.js";
import { AppError } from "../util/errors.js";
import { nowIso } from "../util/misc.js";
import { createPriceCompsProvider, priceCompsRequest } from "./index.js";
import type { PriceCompsProvider } from "./types.js";

export interface ItemPriceSuggestion {
  itemId: string;
  index: number;
  suggestion: PriceSuggestion | null;
  /** Current recommended price of the listing (for comparison). */
  current: { min: number; recommended: number; max: number; currency: string } | null;
  /** True if `apply` set the suggestion as the item's price. */
  applied: boolean;
  /** Why the item got no suggestion / wasn't applied. */
  note?: string;
}

export interface SuggestPricesOptions {
  itemIds?: readonly string[];
  provider?: PriceCompsProvider;
  env?: NodeJS.ProcessEnv;
  /**
   * Also write the suggestion into the item's price — ONLY for items whose price the user has not edited
   * (no `edits.proposedPrice`) and that aren't listed/exported. Applying is a content edit, so an approved item
   * goes back to `pending` (the approval gate is unchanged). Default false: suggestions are only stored.
   */
  apply?: boolean;
}

/** True if a human has set the price in review (such a price is never overwritten automatically). */
export function hasUserPrice(item: Item): boolean {
  return item.edits.proposedPrice !== undefined;
}

/**
 * Compute price-comps suggestions for a session's items and store them on each item (`priceComps`).
 * Storing a suggestion never changes the price or the status.
 */
export async function suggestSessionPrices(store: WorkspaceStore, sessionId: string, opts: SuggestPricesOptions = {}): Promise<{ session: Session; suggestions: ItemPriceSuggestion[] }> {
  const provider = opts.provider ?? createPriceCompsProvider({ env: opts.env });
  const session = await store.get(sessionId);
  const targets = opts.itemIds?.length ? opts.itemIds.map((id) => findItem(session, id)) : session.items;
  const suggestions: ItemPriceSuggestion[] = [];
  for (const item of targets) {
    const listing = effectiveListing(item);
    if (!listing) {
      suggestions.push({ itemId: item.id, index: item.index, suggestion: null, current: null, applied: false, note: "no draft yet (analyze first or fill the form)" });
      continue;
    }
    const locale = sessionLocale(session, { env: opts.env });
    const suggestion = await provider.suggest(priceCompsRequest({ ...listing, currency: listing.proposedPrice.currency }, locale));
    suggestions.push({ itemId: item.id, index: item.index, suggestion, current: listing.proposedPrice, applied: false });
  }
  const final = await store.update(sessionId, (s) => {
    for (const out of suggestions) {
      if (!out.suggestion) continue;
      const it = s.items.find((x) => x.id === out.itemId);
      if (!it) continue;
      it.priceComps = out.suggestion;
      if (!opts.apply) continue;
      if (hasUserPrice(it)) {
        out.note = "price was edited by you; not overwritten";
        continue;
      }
      if (it.status === "listed" || it.status === "exported") {
        out.note = `item is ${it.status}; not changed`;
        continue;
      }
      const { min, recommended, max, currency } = out.suggestion;
      applyItemPatch(s, it.id, { fields: { proposedPrice: { min, recommended, max, currency } } });
      out.applied = true;
    }
    const applied = suggestions.filter((x) => x.applied).length;
    s.logs.push({
      at: nowIso(),
      level: "info",
      event: "price-comps",
      message: `${provider.name}: ${suggestions.filter((x) => x.suggestion).length} suggestion(s)${opts.apply ? `, ${applied} applied` : ""}`,
    });
  });
  return { session: final, suggestions };
}

/** Suggest (and store) a price for one item. Throws 400 if the item has no listing yet. */
export async function suggestItemPrice(store: WorkspaceStore, sessionId: string, itemId: string, opts: Omit<SuggestPricesOptions, "itemIds" | "apply"> = {}) {
  const out = await suggestSessionPrices(store, sessionId, { ...opts, itemIds: [itemId] });
  const one = out.suggestions[0]!;
  if (!one.suggestion) throw new AppError(`Cannot suggest a price for ${itemId}: ${one.note}`, 400, "no_listing");
  return { session: out.session, suggestion: one.suggestion, current: one.current };
}
