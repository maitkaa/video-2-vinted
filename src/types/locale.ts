/**
 * Listing languages with built-in taxonomy labels (category / condition / size names) and validated as an explicit
 * choice (CLI `--language`, API `hints.language` / session `locale.language`, UI selector).
 */
export const LISTING_LANGUAGES = ["en", "en-GB", "lt", "et", "de", "fr", "it", "es", "pl"] as const;
export type ListingLanguage = (typeof LISTING_LANGUAGES)[number];

export const LANGUAGE_NAMES: Record<ListingLanguage, string> = {
  en: "English (US)",
  "en-GB": "English (UK)",
  lt: "Lithuanian",
  et: "Estonian",
  de: "German",
  fr: "French",
  it: "Italian",
  es: "Spanish",
  pl: "Polish",
};

/**
 * Canonicalize a listing language ("EN-gb", "en_GB", "de-DE" → "en-GB", "de"); null if unsupported.
 * Regional variants other than en-GB collapse to their base language.
 */
export function normalizeListingLanguage(value: unknown): ListingLanguage | null {
  if (typeof value !== "string") return null;
  const raw = value.trim().replace("_", "-");
  const [base = "", region = ""] = raw.toLowerCase().split("-");
  if (base === "en" && region === "gb") return "en-GB";
  if (base === "en" && region === "uk") return "en-GB";
  return (LISTING_LANGUAGES as readonly string[]).includes(base) ? (base as ListingLanguage) : null;
}

/** Language used for taxonomy labels: the listing language if supported, else English. */
export function taxonomyLanguage(language: string | undefined | null): ListingLanguage {
  return normalizeListingLanguage(language) ?? "en";
}

/** The Vinted domains with first-class support (built-in taxonomy labels in their language). */
export const SUPPORTED_DOMAINS = [
  "https://www.vinted.lt",
  "https://www.vinted.ee",
  "https://www.vinted.de",
  "https://www.vinted.fr",
  "https://www.vinted.co.uk",
  "https://www.vinted.it",
  "https://www.vinted.es",
  "https://www.vinted.pl",
  "https://www.vinted.com",
] as const;

/** Best-effort language/currency defaults for Vinted country domains. */
const DOMAIN_LOCALES: Record<string, { language: string; currency: string }> = {
  "vinted.com": { language: "en", currency: "USD" },
  "vinted.co.uk": { language: "en-GB", currency: "GBP" },
  "vinted.ie": { language: "en", currency: "EUR" },
  "vinted.fr": { language: "fr", currency: "EUR" },
  "vinted.be": { language: "fr", currency: "EUR" },
  "vinted.lu": { language: "fr", currency: "EUR" },
  "vinted.de": { language: "de", currency: "EUR" },
  "vinted.at": { language: "de", currency: "EUR" },
  "vinted.nl": { language: "nl", currency: "EUR" },
  "vinted.es": { language: "es", currency: "EUR" },
  "vinted.it": { language: "it", currency: "EUR" },
  "vinted.pt": { language: "pt", currency: "EUR" },
  "vinted.pl": { language: "pl", currency: "PLN" },
  "vinted.cz": { language: "cs", currency: "CZK" },
  "vinted.sk": { language: "sk", currency: "EUR" },
  "vinted.hu": { language: "hu", currency: "HUF" },
  "vinted.ro": { language: "ro", currency: "RON" },
  "vinted.lt": { language: "lt", currency: "EUR" },
  "vinted.lv": { language: "lv", currency: "EUR" },
  "vinted.ee": { language: "et", currency: "EUR" },
  "vinted.fi": { language: "fi", currency: "EUR" },
  "vinted.se": { language: "sv", currency: "SEK" },
  "vinted.dk": { language: "da", currency: "DKK" },
  "vinted.gr": { language: "el", currency: "EUR" },
  "vinted.hr": { language: "hr", currency: "EUR" },
  "vinted.si": { language: "sl", currency: "EUR" },
};

export const DEFAULT_VINTED_DOMAIN = "https://www.vinted.com";

/** Normalize a domain like "vinted.lt" or "https://www.vinted.lt/" to "https://www.vinted.lt". */
export function normalizeDomain(domain: string | undefined): string {
  const raw = (domain ?? "").trim() || DEFAULT_VINTED_DOMAIN;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const url = new URL(withScheme);
  return `${url.protocol}//${url.host}`;
}

/**
 * Like `normalizeDomain`, but bare Vinted hosts get their canonical "www." form ("vinted.pl" → "https://www.vinted.pl"),
 * so stored session domains compare equal to SUPPORTED_DOMAINS.
 */
export function canonicalDomain(domain: string | undefined): string {
  const d = normalizeDomain(domain);
  return d.replace(/^(https?:\/\/)(vinted\.[a-z.]+)$/i, "$1www.$2");
}

export function localeForDomain(domain: string | undefined): { language: string; currency: string } | null {
  if (!domain) return null;
  try {
    const host = new URL(normalizeDomain(domain)).host.replace(/^www\./, "");
    return DOMAIN_LOCALES[host] ?? null;
  } catch {
    return null;
  }
}

/** Explicit per-session locale choices (all optional; anything missing falls back to the domain / env defaults). */
export interface SessionLocale {
  domain?: string;
  language?: string;
  currency?: string;
}

export interface ResolvedLocale {
  domain: string;
  /** Listing language for title/description (explicit choice, else the domain's language, else "en"). */
  language: string;
  currency: string;
  /** Language used for taxonomy labels (`language` if supported, else "en"). */
  taxonomyLanguage: ListingLanguage;
}

/**
 * Resolve the effective locale. Precedence: explicit request hints → the session's stored choices →
 * the domain's defaults (domain: hints → session → $VINTED_DOMAIN → vinted.com).
 */
type Env = Record<string, string | undefined>;
const processEnv = (): Env => (globalThis as { process?: { env: Env } }).process?.env ?? {};

export function resolveLocale(hints: SessionLocale = {}, session: SessionLocale = {}, env: Env = processEnv()): ResolvedLocale {
  let domain: string;
  try {
    domain = canonicalDomain(hints.domain || session.domain || env.VINTED_DOMAIN);
  } catch {
    domain = DEFAULT_VINTED_DOMAIN;
  }
  const defaults = localeForDomain(domain);
  const language = hints.language || session.language || defaults?.language || "en";
  return {
    domain,
    language,
    currency: (hints.currency || session.currency || defaults?.currency || "EUR").toUpperCase(),
    taxonomyLanguage: taxonomyLanguage(language),
  };
}

/** Every known Vinted domain with its default language / currency. */
export const DOMAIN_LOCALES_LIST: ReadonlyArray<{ domain: string; language: string; currency: string }> = Object.entries(DOMAIN_LOCALES).map(([host, l]) => ({
  domain: `https://www.${host}`,
  ...l,
}));
