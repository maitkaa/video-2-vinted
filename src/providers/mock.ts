import { createHash } from "node:crypto";
import { normalizeDraft, type ListingDraft } from "../types/index.js";
import type { VisionInput, VisionProvider } from "./types.js";

const CATALOG = [
  { title: "Levi's 501 straight jeans – mid blue", brand: "Levi's", category: "Men > Clothing > Jeans > Straight", size: "W32 L32", colors: ["Blue"], materials: ["Cotton"], base: 28 },
  { title: "Zara oversized knit jumper – cream", brand: "Zara", category: "Women > Clothing > Jumpers & sweaters", size: "M", colors: ["Cream"], materials: ["Acrylic", "Wool"], base: 14 },
  { title: "Nike Air Max 90 trainers – white/grey", brand: "Nike", category: "Men > Shoes > Trainers", size: "42", colors: ["White", "Grey"], materials: ["Leather", "Mesh"], base: 45 },
  { title: "H&M floral midi dress", brand: "H&M", category: "Women > Clothing > Dresses > Midi dresses", size: "S", colors: ["Green", "Pink"], materials: ["Viscose"], base: 12 },
  { title: "Leather crossbody bag – black", brand: null, category: "Women > Bags > Crossbody bags", size: null, colors: ["Black"], materials: ["Leather"], base: 22 },
  { title: "Patagonia Better Sweater fleece jacket", brand: "Patagonia", category: "Men > Clothing > Outerwear > Fleece jackets", size: "L", colors: ["Grey"], materials: ["Polyester"], base: 55 },
  { title: "Kids' LEGO Classic brick box 10696", brand: "LEGO", category: "Kids > Toys > Building toys", size: null, colors: ["Multicolour"], materials: ["Plastic"], base: 18 },
  { title: "Adidas Originals trefoil hoodie – navy", brand: "Adidas", category: "Men > Clothing > Hoodies & sweatshirts", size: "M", colors: ["Navy"], materials: ["Cotton", "Polyester"], base: 20 },
] as const;

const CONDITIONS = ["very_good", "good", "new_without_tags", "very_good", "good", "new_with_tags", "satisfactory"] as const;

/**
 * Deterministic offline provider for demos, tests and CI.
 * Picks a realistic catalog entry from the item index (or a hash of the item key) and
 * derives confidence from the frames' sharpness. Output still goes through `normalizeDraft`.
 */
export class MockProvider implements VisionProvider {
  readonly name = "mock";
  readonly model = "mock-vision-1";

  async analyze(input: VisionInput): Promise<ListingDraft> {
    const seed =
      input.itemIndex ??
      parseInt(createHash("sha1").update(input.itemKey ?? input.images.map((i) => i.path).join("|")).digest("hex").slice(0, 8), 16);
    const entry = CATALOG[seed % CATALOG.length]!;
    const condition = CONDITIONS[seed % CONDITIONS.length]!;
    const photos = input.images.filter((i) => i.role !== "label");
    const labels = input.images.length - photos.length;
    const sharp = photos.map((i) => i.sharpness ?? 0);
    const meanSharp = sharp.length ? sharp.reduce((a, b) => a + b, 0) / sharp.length : 0;
    const confidence = Math.min(0.95, 0.45 + Math.log10(1 + meanSharp) / 10 + Math.min(photos.length, 5) * 0.03 + (labels ? 0.05 : 0));
    const factor = condition.startsWith("new") ? 1.4 : condition === "satisfactory" ? 0.6 : 1;
    const rec = entry.base * factor;
    const currency = input.hints?.currency ?? "EUR";
    const flaws = condition === "satisfactory" ? ["Visible signs of wear"] : [];
    return normalizeDraft(
      {
        title: entry.title,
        description:
          `${entry.title}.\n\n` +
          `Condition: ${condition.replace(/_/g, " ")}. ${flaws.length ? flaws.join(". ") + "." : "No visible flaws."}\n` +
          `${entry.size ? `Size: ${entry.size}. ` : ""}Colour: ${entry.colors.join(", ")}. Material: ${entry.materials.join(", ")}.\n\n` +
          `Photographed from ${photos.length} angle(s). Smoke-free home, fast shipping.`,
        brand: entry.brand,
        category: entry.category,
        size: entry.size,
        condition,
        colors: [...entry.colors],
        materials: [...entry.materials],
        flaws,
        proposedPrice: { min: rec * 0.75, recommended: rec, max: rec * 1.3, currency },
        priceReasoning: `Mock estimate: typical resale value for ${entry.brand ?? "unbranded"} items in ${condition.replace(/_/g, " ")} condition.`,
        confidence,
        language: input.hints?.language ?? "en",
        // Deterministic stand-in for OCR: only "reads" labels when label crops were provided.
        labelInfo: labels
          ? {
              text: [entry.brand, entry.size ? `Size ${entry.size}` : null, entry.materials.map((m) => `100% ${m}`)[0]].filter(Boolean).join(" · "),
              brand: entry.brand,
              size: entry.size,
              materials: [...entry.materials],
              barcode: null,
            }
          : null,
      },
      input.hints,
    );
  }
}
