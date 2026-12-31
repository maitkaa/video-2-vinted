import type { Locator, Page } from "playwright-core";
import { DEFAULT_CAPTCHA_SELECTORS } from "../types/pacing.js";

/**
 * Resilient, ordered selector sets for Vinted's upload form.
 *
 * Vinted changes its markup, so every field has several fallbacks tried in a fixed priority order:
 * `data-testid` → ARIA role + accessible name → `<label>` → placeholder → `name` → `id` → visible text.
 * The first candidate that matches wins, and the fill report records which one it was, so a broken selector shows
 * up as "matched by label instead of testid" (or "missing") instead of a silent failure.
 *
 * Labels are matched in all supported listing languages (en, de, fr, lt, et, it, es, pl).
 */

export const SELECTOR_STRATEGIES = ["testid", "role", "label", "placeholder", "name", "id", "text", "css"] as const;
export type SelectorStrategy = (typeof SELECTOR_STRATEGIES)[number];

export interface SelectorCandidate {
  strategy: SelectorStrategy;
  /** Human-readable form, e.g. `data-testid="title--input"` or `label /^(title|titel|…)/i`. */
  description: string;
  locate: (page: Page) => Locator;
}

export const TEXT_FIELDS = ["title", "description", "price"] as const;
export const DROPDOWN_FIELDS = ["category", "brand", "size", "condition"] as const;
export const FORM_FIELDS = ["photos", ...TEXT_FIELDS, ...DROPDOWN_FIELDS] as const;
export type TextField = (typeof TEXT_FIELDS)[number];
export type DropdownField = (typeof DROPDOWN_FIELDS)[number];
export type FormField = (typeof FORM_FIELDS)[number];

/** Field label words in the supported listing languages (matched case-insensitively at the start of the label). */
export const FIELD_LABEL_WORDS: Record<Exclude<FormField, "photos">, readonly string[]> = {
  title: ["title", "titel", "titre", "pavadinimas", "pealkiri", "titolo", "título", "titulo", "tytuł"],
  description: ["describe", "description", "beschreibung", "beschreib", "aprašymas", "aprašyk", "kirjeldus", "descrizione", "descripción", "descripcion", "opis"],
  price: ["price", "preis", "prix", "kaina", "hind", "prezzo", "precio", "cena"],
  brand: ["brand", "marke", "marque", "prekės ženklas", "prekės", "kaubamärk", "bränd", "marca", "marka"],
  category: ["category", "kategorie", "catégorie", "categorie", "kategorija", "kategooria", "categoria", "categoría", "kategoria"],
  size: ["size", "größe", "grösse", "taille", "dydis", "suurus", "taglia", "talla", "rozmiar"],
  condition: ["condition", "zustand", "état", "etat", "būklė", "būsena", "seisukord", "seisund", "condizioni", "estado", "stan"],
};

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `^\s*(word1|word2|…)` — anchored so "Title" doesn't match "Subtitle". */
export function labelPattern(field: Exclude<FormField, "photos">): RegExp {
  return new RegExp(`^\\s*(?:${FIELD_LABEL_WORDS[field].map(escapeRe).join("|")})`, "i");
}

/** Vinted's known data-testids / names per field (the primary selectors; the rest are fallbacks). */
const KNOWN: Record<Exclude<FormField, "photos">, { testid: string; name: string; id: string; idPart: string }> = {
  title: { testid: "title--input", name: "title", id: "title", idPart: "title" },
  description: { testid: "description--input", name: "description", id: "description", idPart: "description" },
  price: { testid: "price-input--input", name: "price", id: "price", idPart: "price" },
  brand: { testid: "brand-select-dropdown-input", name: "brand", id: "brand", idPart: "brand" },
  category: { testid: "catalog-select-dropdown-input", name: "category", id: "category", idPart: "catalog" },
  size: { testid: "size-select-dropdown-input", name: "size", id: "size", idPart: "size" },
  condition: { testid: "condition-select-dropdown-input", name: "status", id: "status", idPart: "condition" },
};

const css = (strategy: SelectorStrategy, selector: string, description = selector): SelectorCandidate => ({
  strategy,
  description,
  locate: (page) => page.locator(selector),
});

/** Ordered selector candidates for one form field (first match wins). */
export function fieldSelectors(field: FormField): SelectorCandidate[] {
  if (field === "photos") {
    return [
      css("testid", '[data-testid*="photo" i] input[type="file"]', 'input[type=file] inside [data-testid*="photo"]'),
      css("css", 'input[type="file"][accept*="image"]'),
      css("css", 'input[type="file"]'),
    ];
  }
  const k = KNOWN[field];
  const re = labelPattern(field);
  const isDropdown = (DROPDOWN_FIELDS as readonly string[]).includes(field);
  const role = isDropdown ? "combobox" : "textbox";
  const tag = field === "description" ? "textarea" : "input";
  const list: SelectorCandidate[] = [
    { strategy: "testid", description: `data-testid="${k.testid}"`, locate: (p) => p.getByTestId(k.testid) },
    { strategy: "role", description: `role=${role} name ${re}`, locate: (p) => p.getByRole(role, { name: re }) },
  ];
  if (field === "price") list.push({ strategy: "role", description: `role=spinbutton name ${re}`, locate: (p) => p.getByRole("spinbutton", { name: re }) });
  list.push(
    { strategy: "label", description: `label ${re}`, locate: (p) => p.getByLabel(re) },
    { strategy: "placeholder", description: `placeholder ${re}`, locate: (p) => p.getByPlaceholder(re) },
    css("name", `${tag}[name="${k.name}"]`),
    css("id", `#${k.id}`),
    css("id", `${tag}[id*="${k.idPart}" i]`),
  );
  // A dropdown trigger can often be opened by clicking its visible caption; text fields can't be typed into that way.
  if (isDropdown) list.push({ strategy: "text", description: `text ${re}`, locate: (p) => p.getByText(re) });
  return list;
}

export const OPTION_SELECTORS = ['[role="option"]', '[data-testid*="dropdown-row"]', "li"] as const;

/** "Save draft" button (draft mode only). Matched buttons are double-checked with `isPublishButtonText`. */
export const SAVE_DRAFT_RE = /(save\s*(as\s*)?draft|entwurf|brouillon|juodrašt|mustand|bozza|borrador|szkic|wersj[aę] robocz)/i;
export const PUBLISH_BUTTON_RE = /^\s*(upload|publish|post|list( it| item)?|hochladen|veröffentlichen|publier|ajouter|įkelti|paskelbti|laadi üles|avalda|carica|pubblica|subir|publicar|dodaj|opublikuj)\s*$/i;

export function saveDraftSelectors(): SelectorCandidate[] {
  return [
    { strategy: "testid", description: 'data-testid="upload-form-save-draft-button"', locate: (p) => p.getByTestId("upload-form-save-draft-button") },
    { strategy: "role", description: `role=button name ${SAVE_DRAFT_RE}`, locate: (p) => p.getByRole("button", { name: SAVE_DRAFT_RE }) },
    { strategy: "text", description: `button text ${SAVE_DRAFT_RE}`, locate: (p) => p.locator("button", { hasText: SAVE_DRAFT_RE }) },
  ];
}

/**
 * The final Upload/Publish button. Only ever clicked after the human explicitly approved that listing (queue UI /
 * terminal `u`) or with the explicit `--auto-submit` CLI flag; matches are double-checked with `isPublishButtonText`.
 */
export function publishButtonSelectors(): SelectorCandidate[] {
  return [
    { strategy: "testid", description: 'data-testid="upload-form-save-button"', locate: (p) => p.getByTestId("upload-form-save-button") },
    { strategy: "role", description: `role=button name ${PUBLISH_BUTTON_RE}`, locate: (p) => p.getByRole("button", { name: PUBLISH_BUTTON_RE }) },
    { strategy: "text", description: `button text ${PUBLISH_BUTTON_RE}`, locate: (p) => p.locator("button", { hasText: PUBLISH_BUTTON_RE }) },
  ];
}

/** True if a button text looks like the final publish/upload button (never clicked without explicit approval). */
export function isPublishButtonText(text: string): boolean {
  return PUBLISH_BUTTON_RE.test(text) && !SAVE_DRAFT_RE.test(text);
}

export const LOGIN_HINTS = ['[data-testid="header--login-button"]', 'a[href*="/member/login"]', 'a[href*="member/signup"]'] as const;

/** Signs of a CAPTCHA / bot check. The tool never tries to solve or bypass these; it stops and asks the human. */
export const CAPTCHA_HINTS = DEFAULT_CAPTCHA_SELECTORS;

export interface ResolvedSelector {
  locator: Locator;
  candidate: SelectorCandidate;
}

/**
 * Resolve the first matching candidate, respecting priority: every poll checks all candidates in order, so a
 * higher-priority selector that appears later still wins over a lower one that matched earlier in the same poll.
 */
export async function resolveSelector(
  page: Page,
  candidates: readonly SelectorCandidate[],
  { timeout = 3000, state = "visible", interval = 200 }: { timeout?: number; state?: "visible" | "attached"; interval?: number } = {},
): Promise<ResolvedSelector | null> {
  const deadline = Date.now() + timeout;
  for (;;) {
    for (const candidate of candidates) {
      const locator = candidate.locate(page).first();
      try {
        const ok = state === "attached" ? (await locator.count()) > 0 : await locator.isVisible();
        if (ok) return { locator, candidate };
      } catch {
        // invalid for this page / detached: try the next candidate
      }
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(interval);
  }
}

/** Short description of what was tried, for "please fill manually" notes. */
export function describeCandidates(candidates: readonly SelectorCandidate[], max = 4): string {
  const shown = candidates.slice(0, max).map((c) => `${c.strategy}: ${c.description}`);
  return candidates.length > max ? `${shown.join("; ")}; +${candidates.length - max} more` : shown.join("; ");
}
