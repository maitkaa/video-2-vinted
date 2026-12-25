import type { ListingLanguage } from "../types/locale.js";
import { normalizeText } from "./text.js";

/**
 * Built-in size systems (best-effort, offline). Keys are stable internal ids such as "letter:m",
 * "shoe_eu:42", "jeans:w32-l32" or "kids_age:4y"; they are not Vinted size ids.
 */
export const SIZE_SYSTEMS = ["letter", "one_size", "clothing_eu", "clothing_uk", "jeans", "shoe_eu", "shoe_uk", "shoe_us", "kids_age", "kids_height"] as const;
export type SizeSystem = (typeof SIZE_SYSTEMS)[number];

export const SIZE_SYSTEM_NAMES: Record<SizeSystem, string> = {
  letter: "Clothing (letter)",
  one_size: "One size",
  clothing_eu: "Clothing (EU number)",
  clothing_uk: "Clothing (UK number)",
  jeans: "Jeans (waist/length)",
  shoe_eu: "Shoes (EU)",
  shoe_uk: "Shoes (UK)",
  shoe_us: "Shoes (US)",
  kids_age: "Kids (age)",
  kids_height: "Kids (height cm)",
};

/** Letter sizes in order, with the spellings that map onto them. */
const LETTERS: ReadonlyArray<{ id: string; label: string; aliases: readonly string[] }> = [
  { id: "xxxs", label: "XXXS", aliases: ["xxxs", "3xs"] },
  { id: "xxs", label: "XXS", aliases: ["xxs", "2xs"] },
  { id: "xs", label: "XS", aliases: ["xs", "extra small", "x small"] },
  { id: "s", label: "S", aliases: ["s", "small", "klein", "petit", "piccola", "pequeña", "pequena", "mazas"] },
  { id: "m", label: "M", aliases: ["m", "medium", "mittel", "moyen", "media", "mediana", "vidutinis"] },
  { id: "l", label: "L", aliases: ["l", "large", "groß", "gross", "grand", "grande", "didelis"] },
  { id: "xl", label: "XL", aliases: ["xl", "extra large", "x large"] },
  { id: "xxl", label: "XXL", aliases: ["xxl", "2xl", "xx large"] },
  { id: "xxxl", label: "XXXL", aliases: ["xxxl", "3xl", "xxx large"] },
  { id: "4xl", label: "4XL", aliases: ["4xl", "xxxxl"] },
  { id: "5xl", label: "5XL", aliases: ["5xl", "xxxxxl"] },
];
const LETTER_BY_ALIAS = new Map<string, (typeof LETTERS)[number]>();
for (const l of LETTERS) for (const a of l.aliases) LETTER_BY_ALIAS.set(a, l);

const ONE_SIZE_ALIASES = ["one size", "onesize", "os", "osfa", "one size fits all", "universal", "uni", "taille unique", "tu", "einheitsgroße", "einheitsgrosse", "einheitsgroesse", "einheitsgröße", "taglia unica", "talla unica", "talla única", "rozmiar uniwersalny", "uniwersalny", "vienas dydis", "universalus", "universaalne", "uks suurus", "üks suurus"].map(normalizeText);

const ONE_SIZE_LABELS: Record<ListingLanguage, string> = {
  en: "One size",
  "en-GB": "One size",
  lt: "Vienas dydis",
  et: "Üks suurus",
  de: "Einheitsgröße",
  fr: "Taille unique",
  it: "Taglia unica",
  es: "Talla única",
  pl: "Rozmiar uniwersalny",
};
const YEARS: Record<ListingLanguage, (n: number) => string> = {
  en: (n) => `${n} ${n === 1 ? "year" : "years"}`,
  "en-GB": (n) => `${n} ${n === 1 ? "year" : "years"}`,
  lt: (n) => `${n} m.`,
  et: (n) => `${n} a`,
  de: (n) => `${n} ${n === 1 ? "Jahr" : "Jahre"}`,
  fr: (n) => `${n} ${n === 1 ? "an" : "ans"}`,
  it: (n) => `${n} ${n === 1 ? "anno" : "anni"}`,
  es: (n) => `${n} ${n === 1 ? "año" : "años"}`,
  pl: (n) => `${n} ${n === 1 ? "rok" : n % 10 >= 2 && n % 10 <= 4 && (n < 10 || n > 20) ? "lata" : "lat"}`,
};
const MONTHS: Record<ListingLanguage, string> = { en: "months", "en-GB": "months", lt: "mėn.", et: "kuud", de: "Monate", fr: "mois", it: "mesi", es: "meses", pl: "mies." };

const YEAR_WORDS = "y|yr|yrs|year|years|j|jahr|jahre|an|ans|anno|anni|ano|anos|años|año|rok|lata|lat|metai|metu|metų|a|aastat|aasta";
const MONTH_WORDS = "m|mo|mos|month|months|monate|monat|mois|mesi|mese|meses|mes|mies|miesiecy|miesięcy|men|mėn|kuud|kuu";

export interface SizeMatch {
  system: SizeSystem;
  key: string;
  /** Canonical value used to build localized labels (e.g. "M", "42", "W32 L32", "4"). */
  value: string;
  method: "exact" | "synonym" | "parsed" | "context";
  confidence: number;
}

/** Category context that disambiguates bare numbers ("42" = shoe size under Shoes, EU clothing size otherwise). */
export type SizeContext = "shoes" | "clothing" | "kids" | "kids_shoes" | null;

const num = (s: string) => Number(s.replace(",", "."));
const fmt = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const isHalfStep = (n: number) => Number.isInteger(n * 2);

/** Map a free-text size onto a built-in size system. Returns null when nothing is recognised. */
export function matchSize(value: string, context: SizeContext = null): SizeMatch | null {
  const raw = value.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase().replace(/\s+/g, " ");
  const norm = normalizeText(raw);

  if (ONE_SIZE_ALIASES.includes(norm)) return { system: "one_size", key: "one_size", value: "one size", method: norm === "one size" ? "exact" : "synonym", confidence: 0.95 };

  // Jeans: W32 L34, 32/34, W32
  let m = /^w\s*(\d{2})(?:\s*[/x×-]?\s*l\s*(\d{2}))?$/i.exec(lower.replace(/\s*\/\s*/, " "));
  if (!m && (context === "clothing" || context === null)) m = /^(\d{2})\s*[/x×]\s*(\d{2})$/.exec(lower);
  if (m) {
    const w = Number(m[1]);
    const l = m[2] ? Number(m[2]) : null;
    if (w >= 22 && w <= 48 && (l === null || (l >= 26 && l <= 38))) {
      const v = l ? `W${w} L${l}` : `W${w}`;
      return { system: "jeans", key: `jeans:w${w}${l ? `-l${l}` : ""}`, value: v, method: "parsed", confidence: /^w/i.test(lower) ? 0.95 : 0.75 };
    }
  }

  // Letter sizes, optionally with a number ("M / 38", "Size M", "taille M")
  const letterText = norm.replace(/^(size|grosse|groesse|taille|taglia|talla|rozmiar|dydis|suurus)\s+/, "");
  const letterFirst = letterText.split(/\s+/)[0] ?? "";
  const letter = LETTER_BY_ALIAS.get(letterText) ?? (letterText.split(" ").length > 1 && /\d/.test(letterText) ? LETTER_BY_ALIAS.get(letterFirst) : undefined);
  if (letter) {
    const exact = letter.label.toLowerCase() === letterText || letter.label.toLowerCase() === letterFirst;
    return { system: "letter", key: `letter:${letter.id}`, value: letter.label, method: exact ? "exact" : "synonym", confidence: exact ? 1 : 0.9 };
  }

  // Kids age: "4 years", "4y", "4-5 years", "6-9 months", "18 m", "4 ans"
  m = new RegExp(`^(\\d{1,2})(?:\\s*[-–/]\\s*(\\d{1,2}))?\\s*(${MONTH_WORDS})\\.?$`, "i").exec(lower.normalize("NFC"));
  if (m) {
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : null;
    if (a <= 36 && (b === null || (b > a && b <= 36))) {
      const v = b ? `${a}-${b}` : `${a}`;
      return { system: "kids_age", key: `kids_age:${v}m`, value: `${v}m`, method: "parsed", confidence: 0.9 };
    }
  }
  m = new RegExp(`^(\\d{1,2})(?:\\s*[-–/]\\s*(\\d{1,2}))?\\s*(${YEAR_WORDS})\\.?$`, "i").exec(lower.normalize("NFC"));
  if (m) {
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : null;
    if (a >= 1 && a <= 16 && (b === null || (b > a && b <= 18))) {
      const v = b ? `${a}-${b}` : `${a}`;
      return { system: "kids_age", key: `kids_age:${v}y`, value: `${v}y`, method: "parsed", confidence: 0.9 };
    }
  }

  // Kids height: "116 cm", "110/116", "EU 116" (in a kids context)
  m = /^(?:eu\s*)?(\d{2,3})(?:\s*\/\s*(\d{2,3}))?\s*(cm)?$/i.exec(lower);
  if (m) {
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : null;
    const plausible = a >= 44 && a <= 176 && (b === null || (b > a && b - a <= 12));
    if (plausible && (m[3] || b !== null || (context === "kids" && a >= 50))) {
      const v = b ? `${a}/${b}` : `${a}`;
      return { system: "kids_height", key: `kids_height:${v}`, value: v, method: m[3] ? "parsed" : "context", confidence: m[3] || b ? 0.9 : 0.75 };
    }
  }

  // Explicit systems: "EU 42", "UK 8", "US 9.5", "42 EU", "FR 38", "IT 42"
  const pre = /^(eu|uk|us|fr|it|de)\s*(\d{1,2}(?:[.,]5)?)$/i.exec(lower);
  const post = /^(\d{1,2}(?:[.,]5)?)\s*(eu|uk|us|fr|it|de)$/i.exec(lower);
  const explicit = pre ? { sys: pre[1]!.toLowerCase(), n: num(pre[2]!) } : post ? { sys: post[2]!.toLowerCase(), n: num(post[1]!) } : null;
  if (explicit) {
    const { sys, n } = explicit;
    const shoeish = context === "shoes" || context === "kids_shoes";
    if (sys === "uk") {
      const even = Number.isInteger(n) && n % 2 === 0;
      if (shoeish && n >= 1 && n <= 15 && isHalfStep(n)) return { system: "shoe_uk", key: `shoe_uk:${fmt(n)}`, value: fmt(n), method: "parsed", confidence: 0.9 };
      if (even && n >= 4 && n <= 30 && (context === "clothing" || n >= 16)) return { system: "clothing_uk", key: `clothing_uk:${n}`, value: String(n), method: "parsed", confidence: 0.9 };
      if (even && n >= 4 && n <= 14 && !shoeish) return { system: "clothing_uk", key: `clothing_uk:${n}`, value: String(n), method: "context", confidence: 0.55 };
      if (n >= 1 && n <= 15 && isHalfStep(n)) return { system: "shoe_uk", key: `shoe_uk:${fmt(n)}`, value: fmt(n), method: "context", confidence: 0.7 };
    }
    if (sys === "us" && n >= 1 && n <= 16 && isHalfStep(n)) return { system: "shoe_us", key: `shoe_us:${fmt(n)}`, value: fmt(n), method: "parsed", confidence: shoeish ? 0.9 : 0.7 };
    if (sys === "eu" || sys === "fr" || sys === "de" || sys === "it") {
      if (shoeish && n >= 15 && n <= 50 && isHalfStep(n)) return { system: "shoe_eu", key: `shoe_eu:${fmt(n)}`, value: fmt(n), method: "parsed", confidence: 0.95 };
      // Italian clothing sizes run 4 above the French/German ones (IT 42 = EU 38).
      if (sys === "it" && Number.isInteger(n) && n >= 36 && n <= 60 && n % 2 === 0) return { system: "clothing_eu", key: `clothing_eu:${n - 4}`, value: String(n - 4), method: "parsed", confidence: 0.75 };
      if (Number.isInteger(n) && n >= 30 && n <= 60 && n % 2 === 0) return { system: "clothing_eu", key: `clothing_eu:${n}`, value: String(n), method: "parsed", confidence: context === "clothing" ? 0.95 : 0.75 };
      if (n >= 15 && n <= 50 && isHalfStep(n)) return { system: "shoe_eu", key: `shoe_eu:${fmt(n)}`, value: fmt(n), method: "parsed", confidence: 0.8 };
    }
  }

  // Bare numbers: decided by the category context
  m = /^(\d{1,2}(?:[.,]5)?)$/.exec(lower);
  if (m) {
    const n = num(m[1]!);
    if ((context === "shoes" || context === "kids_shoes") && n >= 15 && n <= 50) return { system: "shoe_eu", key: `shoe_eu:${fmt(n)}`, value: fmt(n), method: "context", confidence: 0.85 };
    if (context === "clothing" && Number.isInteger(n) && n >= 30 && n <= 60 && n % 2 === 0) return { system: "clothing_eu", key: `clothing_eu:${n}`, value: String(n), method: "context", confidence: 0.8 };
    if (context === "clothing" && Number.isInteger(n) && n >= 4 && n <= 28 && n % 2 === 0) return { system: "clothing_uk", key: `clothing_uk:${n}`, value: String(n), method: "context", confidence: 0.6 };
    if (context === null && Number.isInteger(n) && n >= 32 && n <= 56 && n % 2 === 0) return { system: "clothing_eu", key: `clothing_eu:${n}`, value: String(n), method: "context", confidence: 0.55 };
    if (context === null && n >= 35 && n <= 48) return { system: "shoe_eu", key: `shoe_eu:${fmt(n)}`, value: fmt(n), method: "context", confidence: 0.55 };
  }
  return null;
}

/** Localized display label for a size match. */
export function sizeLabel(match: Pick<SizeMatch, "system" | "value">, language: ListingLanguage): string {
  switch (match.system) {
    case "letter":
      return match.value;
    case "one_size":
      return ONE_SIZE_LABELS[language];
    case "jeans":
      return match.value;
    case "clothing_eu":
      return `EU ${match.value}`;
    case "clothing_uk":
      return `UK ${match.value}`;
    case "shoe_eu":
      return `EU ${match.value}`;
    case "shoe_uk":
      return `UK ${match.value}`;
    case "shoe_us":
      return `US ${match.value}`;
    case "kids_height":
      return `${match.value} cm`;
    case "kids_age": {
      const months = match.value.endsWith("m");
      const v = match.value.slice(0, -1);
      if (months) return `${v} ${MONTHS[language]}`;
      const [a, b] = v.split("-").map(Number);
      return b ? `${a}-${YEARS[language](b)}` : YEARS[language](a!);
    }
  }
}
