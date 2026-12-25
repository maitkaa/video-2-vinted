/** Best-effort language/currency defaults for Vinted country domains. */
const DOMAIN_LOCALES: Record<string, { language: string; currency: string }> = {
  "vinted.com": { language: "en", currency: "USD" },
  "vinted.co.uk": { language: "en", currency: "GBP" },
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

export function localeForDomain(domain: string | undefined): { language: string; currency: string } | null {
  if (!domain) return null;
  try {
    const host = new URL(normalizeDomain(domain)).host.replace(/^www\./, "");
    return DOMAIN_LOCALES[host] ?? null;
  } catch {
    return null;
  }
}
