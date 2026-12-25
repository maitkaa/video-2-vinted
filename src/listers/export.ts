import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { CONDITION_LABELS, type Item, type ListerResult } from "../types/index.js";
import { assertApproved, effectiveListing, listingFrames, photoCap, selectedFrames } from "../store/operations.js";
import { errorMessage } from "../util/errors.js";
import { nowIso, slugify } from "../util/misc.js";
import type { ListContext, ListingAdapter } from "./types.js";

export interface ExportAdapterOptions {
  /** Root export directory (default: ./exports). Items go to <outDir>/<sessionId>/<NN>-<slug>/ */
  outDir?: string;
}

/** Exports approved items as folders with numbered photos, listing.md and listing.json. */
export class ExportAdapter implements ListingAdapter {
  readonly name = "export";
  readonly mode = "export";
  readonly outDir: string;

  constructor(opts: ExportAdapterOptions = {}) {
    this.outDir = path.resolve(opts.outDir || process.env.VIDEO_2_VINTED_EXPORT_DIR || "exports");
  }

  async listItems(ctx: ListContext, items: readonly Item[]): Promise<ListerResult[]> {
    assertApproved(items); // hard gate
    const results: ListerResult[] = [];
    for (const item of items) {
      try {
        results.push(await this.exportItem(ctx, item));
      } catch (err) {
        results.push({ itemId: item.id, adapter: this.name, mode: this.mode, ok: false, status: "failed", message: errorMessage(err), notes: [], at: nowIso() });
      }
    }
    return results;
  }

  private async exportItem(ctx: ListContext, item: Item): Promise<ListerResult> {
    const listing = effectiveListing(item);
    if (!listing) throw new Error("item has no listing draft");
    const dir = path.join(this.outDir, ctx.session.id, `${String(item.index + 1).padStart(2, "0")}-${slugify(listing.title)}`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    // Never more than the item's photo cap (old sessions may still hold more selections).
    const cap = photoCap(ctx.session);
    const frames = listingFrames(item, cap);
    const overCap = selectedFrames(item).length - frames.length;
    const photos: string[] = [];
    for (const [i, frame] of frames.entries()) {
      const name = `${String(i + 1).padStart(2, "0")}.jpg`;
      await copyFile(ctx.store.framePath(ctx.session.id, frame.filename), path.join(dir, name));
      photos.push(name);
    }
    const p = listing.proposedPrice;
    const md = [
      `# ${listing.title}`,
      "",
      "## Title",
      "",
      listing.title,
      "",
      "## Description",
      "",
      listing.description,
      "",
      "## Details",
      "",
      `- **Price:** ${p.recommended.toFixed(2)} ${p.currency} (range ${p.min.toFixed(2)}–${p.max.toFixed(2)})`,
      `- **Brand:** ${listing.brand ?? "—"}`,
      `- **Category:** ${listing.category ?? "—"}`,
      `- **Size:** ${listing.size ?? "—"}`,
      `- **Condition:** ${CONDITION_LABELS[listing.condition]}`,
      `- **Colours:** ${listing.colors.join(", ") || "—"}`,
      `- **Materials:** ${listing.materials.join(", ") || "—"}`,
      `- **Flaws:** ${listing.flaws.join("; ") || "none noted"}`,
      "",
      `_Price reasoning:_ ${listing.priceReasoning || "—"}`,
      "",
      "## Photos",
      "",
      ...photos.map((ph) => `- ${ph}`),
      "",
    ].join("\n");
    const json = {
      sessionId: ctx.session.id,
      itemId: item.id,
      index: item.index,
      exportedAt: nowIso(),
      source: { video: ctx.session.video.originalName, startSec: item.startSec, endSec: item.endSec },
      aiProvider: item.aiProvider,
      listing,
      photos: frames.map((f, i) => ({ file: photos[i], timestampSec: f.timestampSec, sharpness: f.sharpness })),
    };
    await writeFile(path.join(dir, "listing.md"), md, "utf8");
    await writeFile(path.join(dir, "listing.json"), JSON.stringify(json, null, 2) + "\n", "utf8");
    ctx.log(`Exported item ${item.index + 1} → ${dir}`);
    return { itemId: item.id, adapter: this.name, mode: this.mode, ok: true, status: "exported", message: `Exported ${photos.length} photo(s)`, notes: overCap > 0 ? [`${overCap} selected photo(s) over the max of ${cap} per item were not exported`] : [], outputDir: dir, at: nowIso() };
  }
}
