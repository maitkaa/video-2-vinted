import type { Condition } from "../types/listing.js";
import { DOMAIN_LOCALES_LIST, LANGUAGE_NAMES, LISTING_LANGUAGES, SUPPORTED_DOMAINS, localeForDomain, type ListingLanguage } from "../types/locale.js";
import { BRAND_ENTRIES, type BrandEntry, type BrandTier } from "./brands.js";
import { CATEGORY_ENTRIES, SEGMENTS, categoryLabel, categoryPath, getCategory, leafCategories, type CategoryEntry, type SegmentKey } from "./categories.js";
import { CONDITION_TAXONOMY, conditionLabel } from "./conditions.js";
import { SIZE_SYSTEMS, SIZE_SYSTEM_NAMES, matchSize, sizeLabel, type SizeContext, type SizeSystem } from "./sizes.js";
import { compactText, findTerm, normalizeText, similarity, tokens, type TermHit } from "./text.js";

export type TaxonomyField = "category" | "brand" | "size" | "condition";
export type MatchMethod = "exact" | "label" | "synonym" | "alias" | "partial" | "fuzzy" | "parsed" | "context" | "enum";

/** Result of mapping one free-text listing value onto the built-in taxonomy. */
export interface TaxonomyMatch {
  field: TaxonomyField;
  /** `mapped` = canonical entry found; `unmapped` = kept as typed, check manually; `empty` = no value. */
  status: "mapped" | "unmapped" | "empty";
  /** The value as written in the draft / edits (always kept). */
  original: string | null;
  /** Stable internal key (e.g. "women/clothing/dresses", "brand:levis", "letter:m"); never a Vinted catalog id. */
  key: string | null;
  /** Display label in the taxonomy language (e.g. "Damen > Kleidung > Kleider"). */
  label: string | null;
  /** Category only: localized path segments. */
  path?: string[];
  /** Size only: the size system. */
  system?: SizeSystem;
  /** Brand only: rough price tier used by the offline price helper. */
  tier?: BrandTier;
  /** 0..1 (0 when unmapped). */
  confidence: number;
  method: MatchMethod | null;
  /** Low confidence, ambiguous or unmapped: a human should check this field. */
  needsReview: boolean;
  /** Other plausible entries (ambiguous or unmapped categories). */
  alternatives?: Array<{ key: string; label: string }>;
  note?: string;
}

export interface ListingTaxonomy {
  language: ListingLanguage;
  category: TaxonomyMatch;
  brand: TaxonomyMatch;
  size: TaxonomyMatch;
  condition: TaxonomyMatch;
  /** Fields that need a human look (unmapped / low confidence / ambiguous). */
  review: TaxonomyField[];
}

/** Below this, a match is not trusted at all (kept as unmapped). */
export const MAP_THRESHOLD = 0.5;
/** Below this, a match is used but flagged for review. */
export const REVIEW_THRESHOLD = 0.75;

const empty = (field: TaxonomyField): TaxonomyMatch => ({ field, status: "empty", original: null, key: null, label: null, confidence: 0, method: null, needsReview: false });
const round2 = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------- categories

type Kind = "label" | "synonym";
const SEGMENT_TERMS = new Map<SegmentKey, Array<{ term: string[]; kind: Kind }>>();
for (const [seg, def] of Object.entries(SEGMENTS) as Array<[SegmentKey, (typeof SEGMENTS)[SegmentKey]]>) {
  const seen = new Set<string>();
  const list: Array<{ term: string[]; kind: Kind }> = [];
  const add = (text: string, kind: Kind) => {
    const t = tokens(text);
    const k = t.join(" ");
    if (!k || seen.has(k)) return;
    seen.add(k);
    list.push({ term: t, kind });
  };
  for (const label of Object.values(def.labels)) add(label, "label");
  for (const syn of ("synonyms" in def ? def.synonyms : []) as readonly string[]) add(syn, "synonym");
  add(seg, "synonym");
  SEGMENT_TERMS.set(seg, list);
}

/** Normalized localized full paths ("damen kleidung kleider") → entry key, for exact path matches. */
const EXACT_PATHS = new Map<string, string>();
for (const e of CATEGORY_ENTRIES) {
  for (const lang of LISTING_LANGUAGES) {
    const p = categoryPath(e.key, lang).map(normalizeText).join(" > ");
    if (!EXACT_PATHS.has(p)) EXACT_PATHS.set(p, e.key);
  }
}

/** For each segment: the set of departments / groups it appears under (to infer an implied parent). */
const SEGMENT_PARENTS = new Map<SegmentKey, { depth: number; depts: Set<SegmentKey>; groups: Set<SegmentKey> }>();
for (const e of CATEGORY_ENTRIES) {
  const leaf = e.segments[e.depth - 1]!;
  const info = SEGMENT_PARENTS.get(leaf) ?? { depth: e.depth, depts: new Set(), groups: new Set() };
  info.depts.add(e.segments[0]!);
  if (e.depth === 3) info.groups.add(e.segments[1]!);
  SEGMENT_PARENTS.set(leaf, info);
}
const isLeaf = new Set(leafCategories().map((e) => e.key));

interface SegHit {
  hit: Exclude<TermHit, null>;
  kind: Kind;
  length: number;
}

function segmentHits(hay: readonly string[]): Map<SegmentKey, SegHit> {
  const hits = new Map<SegmentKey, SegHit>();
  for (const [seg, terms] of SEGMENT_TERMS) {
    let best: SegHit | null = null;
    for (const t of terms) {
      const hit = findTerm(hay, t.term);
      if (!hit) continue;
      const cand: SegHit = { hit, kind: t.kind, length: t.term.join(" ").length };
      const better = !best || (best.hit === "fuzzy" && hit === "exact") || (best.hit === hit && cand.length > best.length);
      if (better) best = cand;
    }
    if (best) hits.set(seg, best);
  }
  return hits;
}

const hitValue = (h: SegHit | undefined) => (!h ? 0 : h.hit === "exact" ? 1 : 0.8);

interface Scored {
  entry: CategoryEntry;
  score: number;
  used: SegHit[];
}

function scoreEntry(entry: CategoryEntry, hits: Map<SegmentKey, SegHit>): Scored | null {
  if (entry.depth < 2) return null;
  const segs = entry.segments;
  const leaf = segs[segs.length - 1]!;
  const leafHit = hits.get(leaf);
  if (!leafHit) return null;
  const dept = segs[0]!;
  const group = entry.depth === 3 ? segs[1]! : null;
  const parents = SEGMENT_PARENTS.get(leaf)!;
  const used: SegHit[] = [leafHit];
  let score = 0.6 * hitValue(leafHit);
  const deptHit = hits.get(dept);
  if (deptHit) {
    score += 0.25 * hitValue(deptHit);
    used.push(deptHit);
  } else if (parents.depts.size === 1) score += 0.2; // the leaf only exists under this department
  if (group) {
    const groupHit = hits.get(group);
    if (groupHit) {
      score += 0.15 * hitValue(groupHit);
      used.push(groupHit);
    } else if (parents.groups.size === 1) score += 0.1;
  } else {
    score += 0.15 * (deptHit ? 1 : parents.depts.size === 1 ? 0.6 : 0);
  }
  // Department/group-level terms that point elsewhere (e.g. "girls" for a women's dress) count against the entry.
  for (const [seg] of hits) {
    if (segs.includes(seg)) continue;
    const info = SEGMENT_PARENTS.get(seg);
    if (info && info.depth <= 2) score -= 0.15;
  }
  // Non-leaf entries (e.g. "Women > Clothing") are vaguer than a real leaf.
  if (!isLeaf.has(entry.key)) score -= 0.2;
  // Tiny, deterministic preference for longer (more specific) matched terms.
  score += Math.min(10, leafHit.length) / 1000;
  return { entry, score, used };
}

const PATH_SPLIT = /\s*(?:>|›|»|\/|\||\\|→)\s*/;

/** Map a free-text category (any supported language, path or plain words) onto the built-in category tree. */
export function mapCategory(value: string | null | undefined, language: ListingLanguage = "en"): TaxonomyMatch {
  const original = value?.trim() || null;
  if (!original) return empty("category");
  const parts = original.split(PATH_SPLIT).filter(Boolean);
  const normPath = parts.map(normalizeText).join(" > ");
  const exactKey = EXACT_PATHS.get(normPath);
  if (exactKey && getCategory(exactKey)!.depth >= 2) {
    return { field: "category", status: "mapped", original, key: exactKey, label: categoryLabel(exactKey, language), path: categoryPath(exactKey, language), confidence: 1, method: "exact", needsReview: false };
  }
  const hay = parts.flatMap((p) => tokens(p));
  const hits = segmentHits(hay);
  const scored = CATEGORY_ENTRIES.map((e) => scoreEntry(e, hits))
    .filter((s): s is Scored => !!s)
    .sort((a, b) => b.score - a.score);
  const best = scored[0];
  const alternatives = (from: Scored[]) => from.slice(0, 3).map((s) => ({ key: s.entry.key, label: categoryLabel(s.entry.key, language) }));
  if (!best || best.score < MAP_THRESHOLD) {
    return {
      field: "category",
      status: "unmapped",
      original,
      key: null,
      label: null,
      confidence: 0,
      method: null,
      needsReview: true,
      alternatives: alternatives(scored.filter((s) => s.score > 0.3)),
      note: "No built-in category matched; kept as typed. Pick the category in Vinted's picker.",
    };
  }
  let confidence = Math.min(1, best.score);
  let method: MatchMethod = best.used.some((u) => u.hit === "fuzzy") ? "fuzzy" : best.used.some((u) => u.kind === "synonym") ? "synonym" : "label";
  // A path with parts that match nothing in the entry (e.g. "... > Jeans > Straight") maps to the deepest known level.
  if (parts.length > 1) {
    const entryTerms = best.entry.segments.flatMap((s) => SEGMENT_TERMS.get(s)!);
    const unmatched = parts.filter((p) => !entryTerms.some((t) => findTerm(tokens(p), t.term)));
    if (unmatched.length) {
      confidence *= 0.9;
      method = "partial";
    }
  }
  const rivals = scored.filter((s) => s !== best && best.score - s.score < 0.05 && !best.entry.key.startsWith(`${s.entry.key}/`));
  confidence = round2(confidence);
  const needsReview = confidence < REVIEW_THRESHOLD || rivals.length > 0;
  return {
    field: "category",
    status: "mapped",
    original,
    key: best.entry.key,
    label: categoryLabel(best.entry.key, language),
    path: categoryPath(best.entry.key, language),
    confidence,
    method,
    needsReview,
    ...(rivals.length ? { alternatives: alternatives(rivals), note: "Ambiguous: several categories match equally well (e.g. women's vs men's)." } : {}),
  };
}

// ---------------------------------------------------------------- brands

const brandKey = (b: BrandEntry) => `brand:${compactText(b.name)}`;
const BRAND_NAMES = BRAND_ENTRIES.map((b) => ({
  b,
  names: [b.name, ...(b.aliases ?? [])].map((n, i) => ({ compact: compactText(n), norm: normalizeText(n), alias: i > 0 })),
}));

export function findBrand(name: string): BrandEntry | undefined {
  const c = compactText(name);
  return BRAND_NAMES.find((x) => x.names.some((n) => n.compact === c))?.b;
}

/** Map a free-text brand onto the built-in brand list (exact / alias → prefix → fuzzy); unknown brands are kept as typed. */
export function mapBrand(value: string | null | undefined): TaxonomyMatch {
  const original = value?.trim() || null;
  if (!original) return empty("brand");
  const c = compactText(original);
  const norm = normalizeText(original);
  const mapped = (b: BrandEntry, confidence: number, method: MatchMethod): TaxonomyMatch => ({
    field: "brand",
    status: "mapped",
    original,
    key: brandKey(b),
    label: b.name,
    tier: b.tier,
    confidence: round2(confidence),
    method,
    needsReview: confidence < REVIEW_THRESHOLD,
  });
  for (const { b, names } of BRAND_NAMES) {
    const n = names.find((x) => x.compact === c);
    if (n) return mapped(b, 1, n.alias ? "alias" : "exact");
  }
  // "Nike Air Max 90" → Nike: the longest brand name the text starts with.
  let prefix: { b: BrandEntry; len: number } | null = null;
  for (const { b, names } of BRAND_NAMES) {
    for (const n of names) {
      if (n.compact.length >= 3 && norm.startsWith(`${n.norm} `) && (!prefix || n.norm.length > prefix.len)) prefix = { b, len: n.norm.length };
    }
  }
  if (prefix) return mapped(prefix.b, 0.85, "partial");
  let fuzzy: { b: BrandEntry; sim: number } | null = null;
  if (c.length >= 5) {
    for (const { b, names } of BRAND_NAMES) {
      for (const n of names) {
        if (n.compact.length < 4) continue;
        const sim = similarity(c, n.compact);
        if (sim >= 0.8 && (!fuzzy || sim > fuzzy.sim)) fuzzy = { b, sim };
      }
    }
  }
  if (fuzzy) return mapped(fuzzy.b, fuzzy.sim * 0.9, "fuzzy");
  return {
    field: "brand",
    status: "unmapped",
    original,
    key: null,
    label: null,
    confidence: 0,
    method: null,
    needsReview: true,
    note: "Not in the built-in brand list; kept as typed. Fine if it's correct, but check the spelling in Vinted's brand picker.",
  };
}

// ---------------------------------------------------------------- sizes

export function sizeContextFor(categoryKey: string | null | undefined): SizeContext {
  if (!categoryKey) return null;
  if (categoryKey.startsWith("kids/shoes")) return "kids_shoes";
  if (categoryKey.startsWith("kids/")) return "kids";
  if (categoryKey.includes("/shoes")) return "shoes";
  if (categoryKey.includes("/clothing")) return "clothing";
  return null;
}

/** Map a free-text size onto a built-in size system; the category (if mapped) disambiguates bare numbers. */
export function mapSize(value: string | null | undefined, language: ListingLanguage = "en", categoryKey?: string | null): TaxonomyMatch {
  const original = value?.trim() || null;
  if (!original) return empty("size");
  const m = matchSize(original, sizeContextFor(categoryKey));
  if (!m) {
    return {
      field: "size",
      status: "unmapped",
      original,
      key: null,
      label: null,
      confidence: 0,
      method: null,
      needsReview: true,
      note: "Size format not recognised; kept as typed. Pick the size in Vinted's size picker.",
    };
  }
  return {
    field: "size",
    status: "mapped",
    original,
    key: m.key,
    label: sizeLabel(m, language),
    system: m.system,
    confidence: round2(m.confidence),
    method: m.method,
    needsReview: m.confidence < REVIEW_THRESHOLD,
    ...(m.method === "context" ? { note: `Interpreted as ${SIZE_SYSTEM_NAMES[m.system]} from the category.` } : {}),
  };
}

// ---------------------------------------------------------------- conditions

export function mapCondition(condition: Condition | null | undefined, language: ListingLanguage = "en"): TaxonomyMatch {
  if (!condition) return empty("condition");
  return { field: "condition", status: "mapped", original: condition, key: condition, label: conditionLabel(condition, language), confidence: 1, method: "enum", needsReview: false };
}

// ---------------------------------------------------------------- whole listing

export interface TaxonomyInput {
  category: string | null;
  brand: string | null;
  size: string | null;
  condition: Condition;
}

/** Map a listing's category / brand / size / condition onto the built-in taxonomy, labelled in `language`. */
export function mapListingTaxonomy(listing: TaxonomyInput, language: ListingLanguage = "en"): ListingTaxonomy {
  const category = mapCategory(listing.category, language);
  const brand = mapBrand(listing.brand);
  const size = mapSize(listing.size, language, category.key);
  const condition = mapCondition(listing.condition, language);
  const review = [category, brand, size, condition].filter((m) => m.status !== "empty" && m.needsReview).map((m) => m.field);
  return { language, category, brand, size, condition, review };
}

/** Everything a UI needs to offer pickers: supported languages / domains, localized categories and conditions. */
export function taxonomyCatalog(language: ListingLanguage = "en") {
  return {
    language,
    languages: LISTING_LANGUAGES.map((code) => ({ code, name: LANGUAGE_NAMES[code] })),
    domains: SUPPORTED_DOMAINS.map((domain) => ({ domain, ...localeForDomain(domain)! })),
    otherDomains: DOMAIN_LOCALES_LIST.filter((d) => !(SUPPORTED_DOMAINS as readonly string[]).includes(d.domain)),
    categories: CATEGORY_ENTRIES.map((e) => ({ key: e.key, label: categoryLabel(e.key, language), path: categoryPath(e.key, language), depth: e.depth, leaf: isLeaf.has(e.key) })),
    conditions: (Object.keys(CONDITION_TAXONOMY) as Condition[]).map((key) => ({ key, label: conditionLabel(key, language) })),
    sizeSystems: SIZE_SYSTEMS.map((key) => ({ key, name: SIZE_SYSTEM_NAMES[key] })),
    brands: BRAND_ENTRIES.map((b) => b.name),
    note: "Best-effort built-in taxonomy for drafting; keys are internal slugs, not official Vinted catalog ids.",
  };
}
export type TaxonomyCatalog = ReturnType<typeof taxonomyCatalog>;
