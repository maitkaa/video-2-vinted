import {
  ConditionSchema,
  ListingDraftSchema,
  VINTED_LIMITS,
  type Condition,
  type LabelInfo,
  type ListingDraft,
  type ListingEdits,
  type Price,
  type ProviderHints,
} from "./listing.js";
import { matchConditionText } from "../taxonomy/condition-match.js";

/** Collapse whitespace and clamp to `max` chars, preferring a word boundary. */
export function clampText(value: string, max: number, { singleLine = false } = {}): string {
  let text = singleLine ? value.replace(/\s+/g, " ") : value.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n");
  text = text.trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  // Only back off to a word boundary if it doesn't lose too much text.
  return (lastSpace > max * 0.8 ? cut.slice(0, lastSpace) : cut).trimEnd();
}

export function clampTitle(value: unknown, fallback = "Item"): string {
  const title = clampText(typeof value === "string" ? value : "", VINTED_LIMITS.titleMaxLength, { singleLine: true });
  return title.length > 0 ? title : fallback;
}

export function clampDescription(value: unknown): string {
  return clampText(typeof value === "string" ? value : "", VINTED_LIMITS.descriptionMaxLength);
}

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value.replace(",", ".").replace(/[^\d.-]/g, ""));
    return Number.isFinite(n) && value.trim() !== "" ? n : null;
  }
  return null;
}

/** Round a price to cents and clamp at 0. */
export function roundPrice(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 100) / 100;
}

/**
 * Normalize any price-ish object into a valid `Price`:
 * non-negative, rounded, and ordered `min <= recommended <= max`
 * (unordered model output is sorted; missing values are derived).
 */
export function normalizePrice(raw: unknown, currencyFallback = "EUR"): Price {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const scalar = toNumber(raw);
  let min = toNumber(obj.min ?? obj.low ?? obj.minimum);
  let rec = toNumber(obj.recommended ?? obj.price ?? obj.suggested ?? obj.mid) ?? scalar;
  let max = toNumber(obj.max ?? obj.high ?? obj.maximum);

  const known = [min, rec, max].filter((v): v is number => v !== null);
  if (known.length === 0) {
    min = rec = max = 0;
  } else {
    if (rec === null) rec = known.reduce((a, b) => a + b, 0) / known.length;
    if (min === null) min = Math.min(rec, max ?? rec) * 0.8;
    if (max === null) max = Math.max(rec, min) * 1.25;
  }
  const sorted = [roundPrice(min!), roundPrice(rec!), roundPrice(max!)].sort((a, b) => a - b) as [
    number,
    number,
    number,
  ];
  const cur = typeof obj.currency === "string" ? obj.currency.trim().toUpperCase() : "";
  return {
    min: sorted[0],
    recommended: sorted[1],
    max: sorted[2],
    currency: /^[A-Z]{3}$/.test(cur) ? cur : currencyFallback,
  };
}

const CONDITION_SYNONYMS: Array<[RegExp, Condition]> = [
  [/new.*(with|w\/).*tag|tags? attached|brand new with/i, "new_with_tags"],
  [/new.*(without|no|w\/o).*tag|^new$|brand new|unworn|unused/i, "new_without_tags"],
  [/very\s*good|like new|excellent|mint|barely/i, "very_good"],
  [/satisf|fair|worn|poor|damaged|heavily/i, "satisfactory"],
  [/good/i, "good"],
];

export function normalizeCondition(value: unknown, fallback: Condition = "good"): Condition {
  if (typeof value !== "string") return fallback;
  const key = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  const direct = ConditionSchema.safeParse(key);
  if (direct.success) return direct.data;
  // Localized labels / synonyms from the built-in taxonomy (e.g. "Sehr gut", "Neuf avec étiquette", "Labai geras").
  const localized = matchConditionText(value);
  if (localized) return localized.condition;
  for (const [re, cond] of CONDITION_SYNONYMS) if (re.test(value)) return cond;
  return fallback;
}

export function normalizeList(value: unknown, maxItems = 20): string[] {
  const arr = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,;\n]/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const v of arr) {
    if (typeof v !== "string" && typeof v !== "number") continue;
    const s = clampText(String(v), 80, { singleLine: true });
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function nullableText(value: unknown, max: number): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const s = clampText(String(value), max, { singleLine: true });
  if (!s || /^(n\/?a|none|null|unknown|-|no brand|unbranded)$/i.test(s)) return null;
  return s;
}

function clamp01(value: unknown, fallback = 0.5): number {
  const n = toNumber(value);
  if (n === null) return fallback;
  // Accept percentages (e.g. 85) as well as fractions.
  const f = n > 1 && n <= 100 ? n / 100 : n;
  return Math.min(1, Math.max(0, f));
}

/** Normalize label/tag OCR findings; returns null when nothing useful was read. */
export function normalizeLabelInfo(raw: unknown): LabelInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const text = typeof obj.text === "string" ? clampText(obj.text, 500) || null : null;
  const barcodeRaw = typeof obj.barcode === "string" || typeof obj.barcode === "number" ? String(obj.barcode).replace(/[^\dA-Za-z-]/g, "") : "";
  const info: LabelInfo = {
    text,
    brand: nullableText(obj.brand, 80),
    size: nullableText(obj.size, 40),
    materials: normalizeList(obj.materials ?? obj.material ?? obj.composition),
    barcode: barcodeRaw ? barcodeRaw.slice(0, 40) : null,
  };
  return info.text || info.brand || info.size || info.materials.length || info.barcode ? info : null;
}

/**
 * Turn arbitrary (possibly messy) provider JSON into a strict, validated `ListingDraft`.
 * Enforces Vinted constraints in code: title/description length, condition enum,
 * non-negative rounded & ordered prices, and confidence bounds.
 */
export function normalizeDraft(raw: unknown, hints: ProviderHints = {}): ListingDraft {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const currency = hints.currency ?? "EUR";
  const priceRaw = obj.proposedPrice ?? obj.price ?? obj.proposed_price ?? obj.pricing;
  const draft: ListingDraft = {
    title: clampTitle(obj.title),
    description: clampDescription(obj.description),
    brand: nullableText(obj.brand, 80),
    category: nullableText(obj.category, 200),
    size: nullableText(obj.size, 40),
    condition: normalizeCondition(obj.condition),
    colors: normalizeList(obj.colors ?? obj.colours ?? obj.color),
    materials: normalizeList(obj.materials ?? obj.material),
    flaws: normalizeList(obj.flaws ?? obj.defects),
    proposedPrice: normalizePrice(priceRaw, currency),
    priceReasoning: clampText(String(obj.priceReasoning ?? obj.price_reasoning ?? ""), 1000),
    confidence: clamp01(obj.confidence),
    language:
      typeof obj.language === "string" && /^[a-z]{2}(-[A-Za-z]{2})?$/.test(obj.language.trim())
        ? obj.language.trim()
        : (hints.language ?? "en"),
    labelInfo: normalizeLabelInfo(obj.labelInfo ?? obj.label_info ?? obj.label),
  };
  return ListingDraftSchema.parse(draft);
}

export const EMPTY_DRAFT_INPUT = {
  title: "",
  description: "",
  condition: "good",
  confidence: 0,
} as const;

/** Effective listing = AI draft with human edits layered on top, re-normalized. */
export function mergeListing(draft: ListingDraft | null, edits: ListingEdits, hints: ProviderHints = {}): ListingDraft {
  const base: Record<string, unknown> = draft ? { ...draft } : { ...EMPTY_DRAFT_INPUT };
  const merged = { ...base, ...edits };
  const currency = edits.proposedPrice?.currency ?? draft?.proposedPrice.currency ?? hints.currency;
  return normalizeDraft(merged, { ...hints, ...(currency ? { currency } : {}) });
}
