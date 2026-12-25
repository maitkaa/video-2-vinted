import { readFile } from "node:fs/promises";
import { LANGUAGE_NAMES, VINTED_CONDITIONS, VINTED_LIMITS, normalizeListingLanguage, type ProviderHints } from "../types/index.js";
import { categoryLabel, leafCategories } from "../taxonomy/categories.js";

/** Canonical English leaf paths offered to the model so its category maps cleanly onto the built-in taxonomy. */
const CATEGORY_HINT = leafCategories()
  .map((e) => categoryLabel(e.key, "en"))
  .join("; ");
import type { VisionImage } from "./types.js";

export const SYSTEM_PROMPT =
  "You are an expert second-hand fashion and goods reseller who writes accurate, honest Vinted listings from photos. " +
  "You never invent brands, sizes or materials you cannot see; use null when unsure. You reply with JSON only.";

/** Number of zoomed label/tag crops among the images (they are always sent last). */
export function labelCount(images: readonly VisionImage[]): number {
  return images.filter((i) => i.role === "label").length;
}

function langName(language: string): string {
  const lang = normalizeListingLanguage(language);
  return lang ? ` (${LANGUAGE_NAMES[lang]})` : "";
}

export function buildUserPrompt(hints: ProviderHints = {}, imageCount = 1, labelImages = 0): string {
  const language = hints.language ?? "en";
  const currency = hints.currency ?? "EUR";
  const photos = Math.max(0, imageCount - labelImages);
  return [
    `These ${photos} photo(s) show ONE item placed on a table, to be sold on Vinted${hints.domain ? ` (${hints.domain})` : ""}.`,
    labelImages > 0
      ? `The last ${labelImages} image(s) are ZOOMED CROPS of labels, tags or barcodes found on the same item (they are not listing photos). ` +
        "Read them carefully: take brand, size and material composition from them when legible (they beat guesses from the photos). " +
        "Copy the legible label text verbatim into labelInfo.text; never invent text you cannot read."
      : "",
    `Write the listing in language "${language}"${langName(language)}: title, description, colours, materials and flaws in that language. Prices in ${currency}, realistic for the second-hand market.`,
    "Read visible labels/tags for brand, size and materials. Note any visible flaws honestly.",
    hints.notes ? `Seller notes: ${hints.notes}` : "",
    "Return ONLY a JSON object with exactly these keys:",
    "{",
    `  "title": string (max ${VINTED_LIMITS.titleMaxLength} chars, e.g. "Brand – item type – colour – size"),`,
    `  "description": string (max ${VINTED_LIMITS.descriptionMaxLength} chars, friendly, factual, mention measurements if visible),`,
    '  "brand": string | null,',
    '  "category": string | null (Vinted-style path in English, e.g. "Women > Clothing > Dresses"; prefer one of: ' + CATEGORY_HINT + "),",
    '  "size": string | null,',
    `  "condition": one of ${VINTED_CONDITIONS.map((c) => `"${c}"`).join(" | ")},`,
    '  "colors": string[],',
    '  "materials": string[],',
    '  "flaws": string[],',
    `  "proposedPrice": { "min": number, "recommended": number, "max": number, "currency": "${currency}" },`,
    '  "priceReasoning": string,',
    '  "confidence": number between 0 and 1,',
    `  "language": "${language}"${labelImages > 0 ? "," : ""}`,
    labelImages > 0
      ? '  "labelInfo": { "text": string | null, "brand": string | null, "size": string | null, "materials": string[], "barcode": string | null } | null'
      : "",
    "}",
  ]
    .filter(Boolean)
    .join("\n");
}

export interface EncodedImage {
  mime: string;
  base64: string;
}

export async function encodeImages(images: readonly VisionImage[]): Promise<EncodedImage[]> {
  return Promise.all(
    images.map(async (img) => ({
      mime: /\.png$/i.test(img.path) ? "image/png" : "image/jpeg",
      base64: (await readFile(img.path)).toString("base64"),
    })),
  );
}

/**
 * Extract the first JSON object from model text output.
 * Handles ```json fences, leading prose and trailing commentary.
 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // fall through
  }
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim());
    } catch {
      // fall through
    }
  }
  const start = trimmed.indexOf("{");
  if (start >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === "\\") escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === "{") depth++;
      else if (ch === "}" && --depth === 0) {
        return JSON.parse(trimmed.slice(start, i + 1));
      }
    }
  }
  throw new Error(`Model output did not contain a JSON object: ${trimmed.slice(0, 200)}`);
}
