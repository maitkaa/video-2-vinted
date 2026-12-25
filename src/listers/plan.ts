import { existsSync } from "node:fs";
import { CONDITION_LABELS, VINTED_LIMITS, type Condition, type Item, type Session } from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { effectiveListing, listingFrames, photoCap, selectedFrames } from "../store/operations.js";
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
    conditionLabel: string;
    colors: string[];
    materials: string[];
  };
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
  const manualSteps = [
    "Check the category (Vinted uses a nested catalog tree; best-effort match only)",
    "Check brand, size and condition dropdowns",
    "Review everything, solve any CAPTCHA, then click Upload yourself",
  ];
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
      colors: listing.colors,
      materials: listing.materials,
    },
    manualSteps,
    warnings,
  };
}
