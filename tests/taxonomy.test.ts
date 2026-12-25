import { describe, expect, it } from "vitest";
import {
  BRAND_ENTRIES,
  CATEGORY_ENTRIES,
  SEGMENTS,
  categoryLabel,
  mapBrand,
  mapCategory,
  mapCondition,
  mapListingTaxonomy,
  mapSize,
  matchConditionText,
  taxonomyCatalog,
} from "../src/taxonomy/index.js";
import {
  LISTING_LANGUAGES,
  ListingLanguageSchema,
  ProviderHintsSchema,
  SUPPORTED_DOMAINS,
  VINTED_CONDITIONS,
  canonicalDomain,
  localeForDomain,
  normalizeCondition,
  normalizeListingLanguage,
  resolveLocale,
  taxonomyLanguage,
} from "../src/types/index.js";

describe("domain → language / currency defaults", () => {
  it("covers every supported domain with its language and currency", () => {
    const expected: Record<string, { language: string; currency: string }> = {
      "https://www.vinted.lt": { language: "lt", currency: "EUR" },
      "https://www.vinted.ee": { language: "et", currency: "EUR" },
      "https://www.vinted.de": { language: "de", currency: "EUR" },
      "https://www.vinted.fr": { language: "fr", currency: "EUR" },
      "https://www.vinted.co.uk": { language: "en-GB", currency: "GBP" },
      "https://www.vinted.it": { language: "it", currency: "EUR" },
      "https://www.vinted.es": { language: "es", currency: "EUR" },
      "https://www.vinted.pl": { language: "pl", currency: "PLN" },
      "https://www.vinted.com": { language: "en", currency: "USD" },
    };
    expect([...SUPPORTED_DOMAINS].sort()).toEqual(Object.keys(expected).sort());
    for (const [domain, loc] of Object.entries(expected)) {
      expect(localeForDomain(domain)).toEqual(loc);
      // every supported domain's language has built-in taxonomy labels
      expect(normalizeListingLanguage(loc.language)).toBe(loc.language);
      expect(resolveLocale({ domain }, {}, {})).toMatchObject({ domain, ...loc, taxonomyLanguage: loc.language });
    }
    expect(localeForDomain("vinted.ee")).toEqual({ language: "et", currency: "EUR" });
    expect(canonicalDomain("vinted.ee")).toBe("https://www.vinted.ee");
    expect(canonicalDomain("https://www.vinted.co.uk/")).toBe("https://www.vinted.co.uk");
    expect(canonicalDomain("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
  });

  it("resolves locale with precedence hints → session → domain → env → vinted.com", () => {
    expect(resolveLocale({}, {}, {})).toMatchObject({ domain: "https://www.vinted.com", language: "en", currency: "USD" });
    expect(resolveLocale({}, {}, { VINTED_DOMAIN: "vinted.pl" })).toMatchObject({ domain: "https://www.vinted.pl", language: "pl", currency: "PLN" });
    const session = { domain: "https://www.vinted.de", language: "fr" };
    expect(resolveLocale({}, session, { VINTED_DOMAIN: "vinted.pl" })).toMatchObject({ domain: "https://www.vinted.de", language: "fr", currency: "EUR" });
    expect(resolveLocale({ language: "lt", currency: "gbp" }, session, {})).toMatchObject({ domain: "https://www.vinted.de", language: "lt", currency: "GBP" });
    // A domain outside the supported set keeps its language for the AI text; labels fall back to English.
    expect(resolveLocale({ domain: "vinted.nl" }, {}, {})).toMatchObject({ language: "nl", taxonomyLanguage: "en" });
    // Garbage domains fall back to the default instead of throwing.
    expect(resolveLocale({ domain: "http://" }, {}, {}).domain).toBe("https://www.vinted.com");
  });
});

describe("listing language selector validation", () => {
  it("canonicalizes supported languages and rejects others", () => {
    expect(normalizeListingLanguage("EN-gb")).toBe("en-GB");
    expect(normalizeListingLanguage("en_GB")).toBe("en-GB");
    expect(normalizeListingLanguage("en-UK")).toBe("en-GB");
    expect(normalizeListingLanguage("de-DE")).toBe("de");
    expect(normalizeListingLanguage(" ET ")).toBe("et");
    for (const bad of ["nl", "ee", "english", "", "x", 42, null]) expect(normalizeListingLanguage(bad)).toBeNull();
    expect(ListingLanguageSchema.parse("PL")).toBe("pl");
    expect(ListingLanguageSchema.safeParse("nl").success).toBe(false);
    expect(ProviderHintsSchema.safeParse({ language: "klingon" }).success).toBe(false);
    expect(ProviderHintsSchema.parse({ language: "fr-FR" }).language).toBe("fr");
    expect(taxonomyLanguage("sv")).toBe("en");
    expect(LISTING_LANGUAGES).toHaveLength(9);
  });
});

describe("built-in taxonomy data", () => {
  it("has unique internal slug keys (no made-up numeric catalog ids) and labels in every language", () => {
    const keys = CATEGORY_ENTRIES.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.every((k) => /^[a-z]+(\/[a-z]+)*$/.test(k))).toBe(true);
    for (const [seg, def] of Object.entries(SEGMENTS)) {
      for (const lang of ["lt", "et", "de", "fr", "it", "es", "pl"] as const) {
        expect((def.labels as Record<string, string>)[lang], `${seg}.${lang}`).toBeTruthy();
      }
    }
    expect(new Set(BRAND_ENTRIES.map((b) => b.name)).size).toBe(BRAND_ENTRIES.length);
    const cat = taxonomyCatalog("de");
    expect(cat.conditions.map((c) => c.key)).toEqual([...VINTED_CONDITIONS]);
    expect(cat.domains).toHaveLength(9);
    expect(cat.note).toMatch(/not official Vinted catalog ids/);
  });
});

describe("category mapping", () => {
  it("maps exact paths in every supported language to the same canonical key", () => {
    const paths = [
      "Women > Clothing > Dresses",
      "Moterims > Drabužiai > Suknelės",
      "Naised > Riided > Kleidid",
      "Damen > Kleidung > Kleider",
      "Femmes > Vêtements > Robes",
      "Donna > Abbigliamento > Abiti",
      "Mujer > Ropa > Vestidos",
      "Kobiety > Ubrania > Sukienki",
      "women / clothing / dresses",
    ];
    for (const p of paths) {
      const m = mapCategory(p, "de");
      expect(m, p).toMatchObject({ status: "mapped", key: "women/clothing/dresses", method: "exact", confidence: 1, needsReview: false, original: p });
      expect(m.label).toBe("Damen > Kleidung > Kleider");
    }
  });

  it("returns localized labels per language, with UK wording on en-GB", () => {
    expect(categoryLabel("men/shoes/trainers", "en")).toBe("Men > Shoes > Sneakers");
    expect(categoryLabel("men/shoes/trainers", "en-GB")).toBe("Men > Shoes > Trainers");
    expect(categoryLabel("men/shoes/trainers", "fr")).toBe("Hommes > Chaussures > Baskets");
    expect(categoryLabel("men/shoes/trainers", "lt")).toBe("Vyrams > Avalynė > Sportbačiai");
    expect(mapCategory("Men > Shoes > Trainers", "pl").path).toEqual(["Mężczyźni", "Obuwie", "Sneakersy"]);
  });

  it("maps synonyms and free text in any language", () => {
    expect(mapCategory("Robe midi", "fr")).toMatchObject({ key: "women/clothing/dresses", method: "synonym", status: "mapped" });
    expect(mapCategory("Herren Kapuzenpullover")).toMatchObject({ key: "men/clothing/hoodies", needsReview: false });
    expect(mapCategory("girls dress").key).toBe("kids/girls");
    expect(mapCategory("men's dress shoes").key).toBe("men/shoes/formal");
    expect(mapCategory("Kids > Toys > Building toys").key).toBe("kids/toys");
    expect(mapCategory("Women > Bags > Crossbody bags").key).toBe("women/bags/crossbody");
  });

  it("tolerates typos (fuzzy) and deeper unknown path levels (partial)", () => {
    expect(mapCategory("Womens Dreses")).toMatchObject({ key: "women/clothing/dresses" }); // plural stemming
    expect(mapCategory("Sneekers")).toMatchObject({ status: "mapped", method: "fuzzy", needsReview: true });
    expect(mapCategory("Herren Kapuzenpulover")).toMatchObject({ key: "men/clothing/hoodies", method: "fuzzy" });
    const partial = mapCategory("Men > Clothing > Jeans > Straight");
    expect(partial).toMatchObject({ key: "men/clothing/jeans", method: "partial", confidence: 0.9 });
  });

  it("flags ambiguous matches for review and lists alternatives", () => {
    const m = mapCategory("Trainers");
    expect(m.status).toBe("mapped");
    expect(m.needsReview).toBe(true);
    expect(m.alternatives?.map((a) => a.key)).toContain("men/shoes/trainers");
    expect(mapCategory("Men > Shoes > Trainers").needsReview).toBe(false);
  });

  it("keeps the original text when nothing matches (unmapped) and handles empty values", () => {
    const m = mapCategory("Spaceship parts");
    expect(m).toMatchObject({ status: "unmapped", original: "Spaceship parts", key: null, label: null, confidence: 0, needsReview: true });
    expect(mapCategory(null)).toMatchObject({ status: "empty", needsReview: false });
    expect(mapCategory("   ").status).toBe("empty");
  });

  it("is deterministic", () => {
    const inputs = ["Trainers", "Robe midi", "Men > Clothing > Outerwear > Fleece jackets", "Spaceship parts"];
    expect(inputs.map((i) => mapCategory(i, "it"))).toEqual(inputs.map((i) => mapCategory(i, "it")));
  });
});

describe("brand mapping", () => {
  it("maps exact names, aliases, prefixes and typos; keeps unknown brands as typed", () => {
    expect(mapBrand("Levi's")).toMatchObject({ status: "mapped", key: "brand:levis", label: "Levi's", method: "exact", confidence: 1 });
    expect(mapBrand("levis")).toMatchObject({ label: "Levi's" });
    expect(mapBrand("H & M")).toMatchObject({ label: "H&M", tier: "budget" });
    expect(mapBrand("tnf")).toMatchObject({ label: "The North Face", method: "alias" });
    expect(mapBrand("Nike Air Max 90")).toMatchObject({ label: "Nike", method: "partial" });
    expect(mapBrand("Patagnia")).toMatchObject({ label: "Patagonia", method: "fuzzy" });
    expect(mapBrand("Nikee")).toMatchObject({ label: "Nike", method: "fuzzy", needsReview: true });
    expect(mapBrand("Some Indie Label")).toMatchObject({ status: "unmapped", original: "Some Indie Label", label: null, needsReview: true });
    expect(mapBrand(null).status).toBe("empty");
  });
});

describe("size mapping", () => {
  it("recognises letter, jeans, shoe, kids and one-size systems with localized labels", () => {
    expect(mapSize("M")).toMatchObject({ status: "mapped", key: "letter:m", label: "M", system: "letter", method: "exact" });
    expect(mapSize("medium")).toMatchObject({ key: "letter:m", method: "synonym" });
    expect(mapSize("W32 L32", "en", "men/clothing/jeans")).toMatchObject({ key: "jeans:w32-l32", label: "W32 L32" });
    expect(mapSize("42", "de", "men/shoes/trainers")).toMatchObject({ key: "shoe_eu:42", label: "EU 42", system: "shoe_eu", method: "context" });
    expect(mapSize("42", "de", "women/clothing/dresses")).toMatchObject({ key: "clothing_eu:42", system: "clothing_eu" });
    expect(mapSize("42").needsReview).toBe(true); // bare number without a category is ambiguous
    expect(mapSize("UK 8", "en-GB", "women/shoes/boots")).toMatchObject({ key: "shoe_uk:8", label: "UK 8" });
    expect(mapSize("US 9.5")).toMatchObject({ key: "shoe_us:9.5" });
    expect(mapSize("IT 42")).toMatchObject({ key: "clothing_eu:38" });
    expect(mapSize("4 years", "de", "kids/girls")).toMatchObject({ key: "kids_age:4y", label: "4 Jahre" });
    expect(mapSize("4 ans", "pl")).toMatchObject({ key: "kids_age:4y", label: "4 lata" });
    expect(mapSize("6-9 months", "fr")).toMatchObject({ key: "kids_age:6-9m", label: "6-9 mois" });
    expect(mapSize("116", "en", "kids/boys")).toMatchObject({ key: "kids_height:116", label: "116 cm" });
    expect(mapSize("one size", "it")).toMatchObject({ key: "one_size", label: "Taglia unica" });
    expect(mapSize("Taille unique", "lt")).toMatchObject({ key: "one_size", label: "Vienas dydis" });
    expect(mapSize("S/M")).toMatchObject({ status: "unmapped", original: "S/M", needsReview: true });
  });
});

describe("condition mapping", () => {
  it("parses localized condition text deterministically (longest term wins)", () => {
    const cases: Array<[string, string]> = [
      ["Sehr gut", "very_good"],
      ["Neuf avec étiquette", "new_with_tags"],
      ["Neu ohne Etikett", "new_without_tags"],
      ["Labai geras", "very_good"],
      ["Bon état", "good"],
      ["Très bon état", "very_good"],
      ["Nowy bez metki", "new_without_tags"],
      ["Väga hea", "very_good"],
      ["Discrete condizioni", "satisfactory"],
      ["Muy bueno", "very_good"],
      // existing English behaviour still holds
      ["New with tags", "new_with_tags"],
      ["brand new, never worn", "new_without_tags"],
      ["Like new", "very_good"],
      ["fair", "satisfactory"],
    ];
    for (const [text, cond] of cases) expect(normalizeCondition(text), text).toBe(cond);
    expect(matchConditionText("gibberish")).toBeNull();
  });

  it("labels the five conditions per domain language", () => {
    expect(mapCondition("very_good", "de")).toMatchObject({ status: "mapped", key: "very_good", label: "Sehr gut", method: "enum", confidence: 1 });
    expect(mapCondition("new_with_tags", "lt").label).toBe("Naujas su etiketėmis");
    expect(mapCondition("good", "fr").label).toBe("Bon état");
    expect(mapCondition("satisfactory", "pl").label).toBe("Zadowalający");
    expect(mapCondition("new_without_tags", "en-GB").label).toBe("New without tags");
  });
});

describe("whole-listing mapping", () => {
  it("maps all fields, uses the category for size context and lists fields needing review", () => {
    const t = mapListingTaxonomy({ category: "Men > Shoes > Trainers", brand: "Nike", size: "42", condition: "good" }, "es");
    expect(t.language).toBe("es");
    expect(t.category).toMatchObject({ key: "men/shoes/trainers", label: "Hombre > Zapatos > Zapatillas" });
    expect(t.size).toMatchObject({ key: "shoe_eu:42", label: "EU 42" });
    expect(t.condition.label).toBe("Bueno");
    expect(t.review).toEqual([]);
    const messy = mapListingTaxonomy({ category: "Spaceship parts", brand: "Indie", size: null, condition: "good" }, "en");
    expect(messy.review).toEqual(["category", "brand"]);
  });
});
