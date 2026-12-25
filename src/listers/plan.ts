import { existsSync } from "node:fs";
import { CONDITION_LABELS, VINTED_LIMITS, type Condition, type Item, type PriceSuggestion, type Session } from "../types/index.js";
import { mapListingTaxonomy, type ListingTaxonomy } from "../taxonomy/map.js";
import type { WorkspaceStore } from "../store/store.js";
import { effectiveListing, listingFrames, photoCap, selectedFrames, sessionLocale } from "../store/operations.js";
import { AppError } from "../util/errors.js";

export interface ListingPlan {
  itemId: string;
  index: number;
  url: string;
  photos: Array<{ file: string; exists: boolean }>;
  fields: {
    title: string;
    description: string;
    price: string;
    currency: string;
    brand: string | null;
    category: string | null;
    size: string | null;
    condition: Condition;
    /** Condition label in English (stable contract of earlier versions). */
    conditionLabel: string;
    /** Condition as labelled in the listing language (what Vinted's dropdown shows; used by the form filler). */
    localizedConditionLabel: string;
    /** Localized taxonomy path if mapped (e.g. "Damen > Kleidung > Kleider"), else the category as written. */
    categoryLabel: string | null;
    /** Canonical brand name if mapped, else the brand as written. */
    brandLabel: string | null;
    /** Localized size label if mapped (e.g. "EU 42", "4 Jahre"), else the size as written. */
    sizeLabel: string | null;
    colors: string[];
    materials: string[];
  };
  /** Listing language (taxonomy labels are in `taxonomy.language`). */
  language: string;
  /** Best-effort mapping onto the built-in taxonomy (internal keys, not Vinted catalog ids). */
  taxonomy: ListingTaxonomy;
  /** Last stored price-comps suggestion (informational; the plan always uses the approved price). */
  priceComps: PriceSuggestion | null;
  /** Steps the human must do (dropdowns that can't be filled reliably, final submit, …). */
  manualSteps: string[];
  warnings: string[];
}

/** Build the structured plan of what would be filled on `<domain>/items/new` for one item. */
export function buildListingPlan(store: WorkspaceStore, session: Session, item: Item, domain: string): ListingPlan {
  const listing = effectiveListing(item);
  if (!listing) throw new AppError(`Item ${item.id} has no listing draft`);
  // Never more than the item's photo cap (and never more than Vinted accepts).
  const cap = Math.min(photoCap(session), VINTED_LIMITS.maxPhotos);
  const photos = listingFrames(item, cap).map((f) => {
    const file = store.framePath(session.id, f.filename);
    return { file, exists: existsSync(file) };
  });
  const warnings: string[] = [];
  const selectedCount = selectedFrames(item).length;
  if (selectedCount > cap) warnings.push(`${selectedCount} photos selected; only the first ${cap} (max photos per item) are used`);
  const missing = photos.filter((p) => !p.exists);
  if (photos.length === 0) warnings.push("No photos selected");
  if (missing.length) warnings.push(`${missing.length} photo file(s) missing: ${missing.map((m) => m.file).join(", ")}`);
  if (listing.proposedPrice.recommended <= 0) warnings.push("Recommended price is 0");
  const locale = sessionLocale(session, { domain });
  const taxonomy = mapListingTaxonomy(listing, locale.taxonomyLanguage);
  const manualSteps = [
    "Check the category (Vinted uses a nested catalog tree; best-effort match only)",
    "Check brand, size and condition dropdowns",
    "Review everything, solve any CAPTCHA, then click Upload yourself",
  ];
  for (const field of taxonomy.review) {
    const m = taxonomy[field];
    manualSteps.unshift(
      m.status === "unmapped"
        ? `${field}: "${m.original}" is not in the built-in taxonomy — pick it manually in Vinted`
        : `${field}: mapped "${m.original}" → "${m.label}" with ${Math.round(m.confidence * 100)}% confidence — double-check it`,
    );
  }
  if (listing.colors.length) manualSteps.unshift(`Optionally pick colours: ${listing.colors.join(", ")}`);
  if (listing.materials.length) manualSteps.unshift(`Optionally pick materials: ${listing.materials.join(", ")}`);
  return {
    itemId: item.id,
    index: item.index,
    url: `${domain}/items/new`,
    photos,
    fields: {
      title: listing.title,
      description: listing.description,
      price: listing.proposedPrice.recommended.toFixed(2),
      currency: listing.proposedPrice.currency,
      brand: listing.brand,
      category: listing.category,
      size: listing.size,
      condition: listing.condition,
      conditionLabel: CONDITION_LABELS[listing.condition],
      localizedConditionLabel: taxonomy.condition.label!,
      categoryLabel: taxonomy.category.label ?? listing.category,
      brandLabel: taxonomy.brand.label ?? listing.brand,
      sizeLabel: taxonomy.size.label ?? listing.size,
      colors: listing.colors,
      materials: listing.materials,
    },
    language: locale.language,
    taxonomy,
    priceComps: item.priceComps ?? null,
    manualSteps,
    warnings,
  };
}
