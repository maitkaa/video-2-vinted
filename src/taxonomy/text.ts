/** Text normalization + fuzzy helpers for deterministic taxonomy matching (no locale-dependent APIs). */

/** Lowercase, strip diacritics (incl. ł/ø/ß), turn "&" into "and", punctuation into spaces, collapse whitespace. */
export function normalizeText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/ł/g, "l")
    .replace(/ø/g, "o")
    .replace(/ß/g, "ss")
    .replace(/æ/g, "ae")
    .replace(/œ/g, "oe")
    .replace(/&/g, " and ")
    .replace(/['’`´]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Like `normalizeText` but without spaces ("Levi's" → "levis", "H & M" → "handm"). */
export function compactText(value: string): string {
  return normalizeText(value).replace(/\s+/g, "");
}

/** Very light, language-agnostic stemmer: drops common plural endings so "dresses" ≈ "dress", "jeansy" ≈ "jeans". */
export function stem(token: string): string {
  if (token.length <= 3) return token;
  if (token.length > 4 && token.endsWith("es")) return token.slice(0, -2);
  if (token.endsWith("s")) return token.slice(0, -1);
  return token;
}

export function tokens(value: string): string[] {
  const n = normalizeText(value);
  return n ? n.split(" ") : [];
}

/** Levenshtein distance (iterative, two rows). */
export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length]!;
}

/** Similarity in 0..1 (1 = identical). */
export function similarity(a: string, b: string): number {
  const len = Math.max(a.length, b.length);
  return len === 0 ? 1 : 1 - levenshtein(a, b) / len;
}

/** Minimum similarity for a fuzzy token hit; short tokens must match exactly. */
export const FUZZY_MIN_SIMILARITY = 0.8;
export const FUZZY_MIN_LENGTH = 5;

export type TermHit = "exact" | "fuzzy" | null;

/**
 * Does `term` (one or more words) occur in `haystack` (token list)? Tokens are compared stemmed;
 * a fuzzy hit allows small typos in tokens of at least FUZZY_MIN_LENGTH characters.
 */
export function findTerm(haystack: readonly string[], term: readonly string[]): TermHit {
  if (term.length === 0 || term.length > haystack.length) return null;
  let best: TermHit = null;
  for (let i = 0; i + term.length <= haystack.length; i++) {
    let exact = true;
    let ok = true;
    for (let j = 0; j < term.length; j++) {
      const h = stem(haystack[i + j]!);
      const t = stem(term[j]!);
      if (h === t) continue;
      exact = false;
      if (t.length >= FUZZY_MIN_LENGTH && h.length >= FUZZY_MIN_LENGTH - 1 && similarity(h, t) >= FUZZY_MIN_SIMILARITY) continue;
      ok = false;
      break;
    }
    if (ok && exact) return "exact";
    if (ok) best = "fuzzy";
  }
  return best;
}
