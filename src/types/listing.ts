import { z } from "zod";

/** Vinted's item condition values (stable internal ids; UI labels are localized by Vinted). */
export const VINTED_CONDITIONS = [
  "new_with_tags",
  "new_without_tags",
  "very_good",
  "good",
  "satisfactory",
] as const;

export const ConditionSchema = z.enum(VINTED_CONDITIONS);
export type Condition = z.infer<typeof ConditionSchema>;

export const CONDITION_LABELS: Record<Condition, string> = {
  new_with_tags: "New with tags",
  new_without_tags: "New without tags",
  very_good: "Very good",
  good: "Good",
  satisfactory: "Satisfactory",
};

/** Vinted listing limits enforced in code (not just in prompts). */
export const VINTED_LIMITS = {
  titleMaxLength: 100,
  descriptionMaxLength: 2000,
  maxPhotos: 20,
  maxListItems: 20,
} as const;

export const PriceSchema = z
  .object({
    min: z.number().nonnegative(),
    recommended: z.number().nonnegative(),
    max: z.number().nonnegative(),
    currency: z.string().regex(/^[A-Z]{3}$/, "ISO 4217 currency code, e.g. EUR"),
  })
  .refine((p) => p.min <= p.recommended && p.recommended <= p.max, {
    message: "price must satisfy min <= recommended <= max",
  });
export type Price = z.infer<typeof PriceSchema>;

const stringList = z.array(z.string().min(1).max(80)).max(20);

/** OCR-style findings read from clothing labels / tags / barcodes. Optional for backward compatibility. */
export const LabelInfoSchema = z.object({
  text: z.string().max(500).nullable().default(null),
  brand: z.string().max(80).nullable().default(null),
  size: z.string().max(40).nullable().default(null),
  materials: stringList.default([]),
  barcode: z.string().max(40).nullable().default(null),
});
export type LabelInfo = z.infer<typeof LabelInfoSchema>;

/** Strict, validated Vinted listing draft. Produced by `normalizeDraft()` from any provider output. */
export const ListingDraftSchema = z.object({
  title: z.string().trim().min(1).max(VINTED_LIMITS.titleMaxLength),
  description: z.string().max(VINTED_LIMITS.descriptionMaxLength),
  brand: z.string().max(80).nullable(),
  category: z.string().max(200).nullable(),
  size: z.string().max(40).nullable(),
  condition: ConditionSchema,
  colors: stringList,
  materials: stringList,
  flaws: stringList,
  proposedPrice: PriceSchema,
  priceReasoning: z.string().max(1000),
  confidence: z.number().min(0).max(1),
  language: z.string().min(2).max(10),
  /** What the model read from zoomed label/tag crops (null if none were provided or nothing was readable). */
  labelInfo: LabelInfoSchema.nullable().default(null),
});
export type ListingDraft = z.infer<typeof ListingDraftSchema>;

/** Fields a user may override during review. Every field optional; validated on merge. */
export const ListingEditsSchema = z
  .object({
    title: z.string(),
    description: z.string(),
    brand: z.string().nullable(),
    category: z.string().nullable(),
    size: z.string().nullable(),
    condition: ConditionSchema,
    colors: z.array(z.string()),
    materials: z.array(z.string()),
    flaws: z.array(z.string()),
    proposedPrice: z.object({
      min: z.number(),
      recommended: z.number(),
      max: z.number(),
      currency: z.string(),
    }),
    priceReasoning: z.string(),
    language: z.string(),
  })
  .partial();
export type ListingEdits = z.infer<typeof ListingEditsSchema>;

/** Hints passed to vision providers. */
export const ProviderHintsSchema = z.object({
  language: z.string().min(2).max(10).optional(),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
  domain: z.string().optional(),
  notes: z.string().max(1000).optional(),
});
export type ProviderHints = z.infer<typeof ProviderHintsSchema>;
