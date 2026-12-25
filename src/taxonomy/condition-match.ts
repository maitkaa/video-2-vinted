import type { Condition } from "../types/listing.js";
import { CONDITION_TAXONOMY } from "./conditions.js";
import { findTerm, tokens, type TermHit } from "./text.js";

export interface ConditionMatch {
  condition: Condition;
  method: "label" | "synonym" | "fuzzy";
  /** Matched term (normalized). */
  term: string;
}

const TERMS: Array<{ condition: Condition; term: string[]; kind: "label" | "synonym" }> = [];
for (const [condition, entry] of Object.entries(CONDITION_TAXONOMY) as Array<[Condition, (typeof CONDITION_TAXONOMY)[Condition]]>) {
  for (const label of Object.values(entry.labels)) TERMS.push({ condition, term: tokens(label), kind: "label" });
  for (const syn of entry.synonyms) TERMS.push({ condition, term: tokens(syn), kind: "synonym" });
}

/**
 * Match a free-text condition (any supported language) to a Vinted condition. The longest matching term wins,
 * so "Très bon état" beats "bon état" and "new with tags" beats "new". Returns null if nothing matches.
 */
export function matchConditionText(value: string): ConditionMatch | null {
  const hay = tokens(value);
  if (!hay.length) return null;
  let best: { m: ConditionMatch; score: number } | null = null;
  for (const t of TERMS) {
    const hit: TermHit = findTerm(hay, t.term);
    if (!hit) continue;
    // Longer terms are more specific; exact beats fuzzy; labels beat synonyms on ties.
    const score = t.term.join(" ").length * (hit === "exact" ? 1 : 0.8) + (t.kind === "label" ? 0.5 : 0);
    if (!best || score > best.score) best = { m: { condition: t.condition, method: hit === "fuzzy" ? "fuzzy" : t.kind, term: t.term.join(" ") }, score };
  }
  return best?.m ?? null;
}
