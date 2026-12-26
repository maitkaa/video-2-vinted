import { mkdir } from "node:fs/promises";
import type { BrowserContext, Page } from "playwright-core";
import { normalizeDomain, type FieldFill, type Item, type ListerResult } from "../types/index.js";
import { assertApproved } from "../store/operations.js";
import { AppError, errorMessage } from "../util/errors.js";
import { nowIso } from "../util/misc.js";
import { defaultProfileDir, detectBrowser } from "./browser.js";
import { buildListingPlan, type ListingPlan } from "./plan.js";
import type { ListContext, ListingAdapter } from "./types.js";
import {
  CAPTCHA_HINTS,
  FORM_FIELDS,
  LOGIN_HINTS,
  OPTION_SELECTORS,
  describeCandidates,
  fieldSelectors,
  isPublishButtonText,
  resolveSelector,
  saveDraftSelectors,
  type DropdownField,
  type TextField,
} from "./selectors.js";

export const VINTED_LIST_MODES = ["dry-run", "assisted", "draft"] as const;
export type VintedListMode = (typeof VINTED_LIST_MODES)[number];

/** What the human did after reviewing a filled form. */
export type ConfirmDecision = "submitted" | "skip" | "abort";
export type ConfirmFn = (plan: ListingPlan, page: Page) => Promise<ConfirmDecision>;

export interface VintedListerOptions {
  mode?: VintedListMode;
  domain?: string;
  profileDir?: string;
  executablePath?: string;
  /** Called in assisted mode after the form is filled; must resolve once the human is done. */
  confirm?: ConfirmFn;
  /** Override browser launching (tests / custom setups). */
  launch?: (opts: { profileDir: string; executablePath: string }) => Promise<BrowserContext>;
}

/** Outcome of filling one Vinted form: per-field report plus human-readable notes for manual completion. */
export interface FillReport {
  fields: FieldFill[];
  notes: string[];
  /** A CAPTCHA / bot check was showing: nothing was filled (the tool never bypasses these). */
  captcha: boolean;
  loggedOut: boolean;
}

const short = (v: string) => (v.length > 80 ? `${v.slice(0, 77)}…` : v);

async function fillText(page: Page, field: TextField, value: string, report: FillReport): Promise<void> {
  const candidates = fieldSelectors(field);
  const hit = await resolveSelector(page, candidates);
  if (!hit) {
    report.fields.push({ field, status: "missing", strategy: null, selector: null, value, note: `not found (tried ${describeCandidates(candidates)})` });
    report.notes.push(`${field}: field not found — please fill it manually: ${short(value)}`);
    return;
  }
  try {
    await hit.locator.fill(value);
    report.fields.push({ field, status: "filled", strategy: hit.candidate.strategy, selector: hit.candidate.description, value, note: null });
    if (hit.candidate.strategy !== "testid") report.notes.push(`${field}: filled via fallback selector (${hit.candidate.strategy}) — double-check it`);
  } catch (err) {
    report.fields.push({ field, status: "failed", strategy: hit.candidate.strategy, selector: hit.candidate.description, value, note: errorMessage(err) });
    report.notes.push(`${field}: could not type into the field (${errorMessage(err)}) — please fill it manually: ${short(value)}`);
  }
}

/** Best-effort dropdown: open it, type the value if it is searchable, click the matching option(s). */
async function pickDropdown(page: Page, field: DropdownField, value: string | null, report: FillReport): Promise<void> {
  if (!value) {
    report.fields.push({ field, status: "skipped", strategy: null, selector: null, value: null, note: "no value in the listing" });
    return;
  }
  const candidates = fieldSelectors(field);
  const hit = await resolveSelector(page, candidates, { timeout: 2000 });
  if (!hit) {
    report.fields.push({ field, status: "missing", strategy: null, selector: null, value, note: `dropdown not found (tried ${describeCandidates(candidates)})` });
    report.notes.push(`${field}: dropdown not found — pick "${value}" manually`);
    return;
  }
  const base = { field, strategy: hit.candidate.strategy, selector: hit.candidate.description, value };
  try {
    await hit.locator.click();
    const editable = await hit.locator.isEditable().catch(() => false);
    const segments = value.split(/\s*[>/›]\s*/).filter(Boolean);
    if (editable && segments.length === 1) await hit.locator.fill(value).catch(() => undefined);
    for (const segment of segments) {
      // Poll all option selectors (options often render asynchronously); unicode-aware "word end" for ė, é, ł, …
      const text = new RegExp(`^\\s*${segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu");
      const opt = await resolveSelector(
        page,
        OPTION_SELECTORS.map((sel) => ({ strategy: "css" as const, description: sel, locate: (p: Page) => p.locator(sel, { hasText: text }) })),
        { timeout: 1500, interval: 100 },
      );
      if (opt) await opt.locator.click();
      const clicked = !!opt;
      if (!clicked) {
        report.fields.push({ ...base, status: "failed", note: `option "${segment}" not found` });
        report.notes.push(`${field}: could not auto-select "${segment}" — please pick "${value}" manually`);
        await page.keyboard.press("Escape").catch(() => undefined);
        return;
      }
    }
    report.fields.push({ ...base, status: "selected", note: null });
  } catch (err) {
    report.fields.push({ ...base, status: "failed", note: errorMessage(err) });
    report.notes.push(`${field}: ${errorMessage(err)} — pick "${value}" manually`);
  }
}

async function anyVisible(page: Page, selectors: readonly string[]): Promise<boolean> {
  for (const sel of selectors) if (await page.locator(sel).first().isVisible().catch(() => false)) return true;
  return false;
}

/**
 * Fill the listing form on the page that is already open (Vinted, or a local mock form in tests / previews).
 * Never clicks the final Upload/publish button, and never touches a CAPTCHA: if one is showing, nothing is filled
 * and the human is asked to take over.
 */
export async function fillListingForm(page: Page, plan: ListingPlan): Promise<FillReport> {
  const report: FillReport = { fields: [], notes: [], captcha: false, loggedOut: false };
  if (/member\/(login|signup)|\/signup|\/login/i.test(page.url()) || (await anyVisible(page, LOGIN_HINTS))) {
    report.loggedOut = true;
    report.notes.push("You appear to be logged out. Run `video-2-vinted login` first, or log in in this window now.");
  }
  if (await anyVisible(page, CAPTCHA_HINTS)) {
    report.captcha = true;
    report.notes.push("A CAPTCHA / bot check is showing. video-2-vinted never solves or bypasses these: solve it yourself, then fill the form by hand (nothing was filled).");
    for (const field of FORM_FIELDS) report.fields.push({ field, status: "skipped", strategy: null, selector: null, value: null, note: "CAPTCHA showing" });
    return report;
  }

  const photos = plan.photos.filter((p) => p.exists).map((p) => p.file);
  const photoCandidates = fieldSelectors("photos");
  const input = await resolveSelector(page, photoCandidates, { timeout: 10_000, state: "attached" });
  if (input && photos.length) {
    await input.locator.setInputFiles(photos);
    report.fields.push({ field: "photos", status: "filled", strategy: input.candidate.strategy, selector: input.candidate.description, value: `${photos.length} file(s)`, note: null });
    await page.waitForTimeout(1500); // let thumbnails start uploading
  } else {
    report.fields.push({ field: "photos", status: "missing", strategy: null, selector: null, value: `${photos.length} file(s)`, note: input ? "no photo files" : `upload input not found (tried ${describeCandidates(photoCandidates)})` });
    report.notes.push(`photos: could not find the photo upload input — drag these files in manually: ${photos.join(", ")}`);
  }

  await fillText(page, "title", plan.fields.title, report);
  await fillText(page, "description", plan.fields.description, report);
  // Taxonomy-mapped, localized labels (fall back to the text as written when unmapped).
  await pickDropdown(page, "category", plan.fields.categoryLabel ?? plan.fields.category, report);
  await pickDropdown(page, "brand", plan.fields.brandLabel ?? plan.fields.brand, report);
  await pickDropdown(page, "size", plan.fields.sizeLabel ?? plan.fields.size, report);
  await pickDropdown(page, "condition", plan.fields.localizedConditionLabel ?? plan.fields.conditionLabel, report);
  await fillText(page, "price", plan.fields.price, report);

  const missing = report.fields.filter((f) => f.status === "missing" || f.status === "failed").map((f) => f.field);
  if (missing.length) report.notes.push(`Complete by hand: ${missing.join(", ")}. Then review everything and click Upload yourself.`);
  return report;
}

/** Open `<domain>/items/new` and fill the Vinted upload form for one plan. Never clicks the final Upload/Submit button. */
export async function fillVintedForm(page: Page, plan: ListingPlan): Promise<FillReport> {
  await page.goto(plan.url, { waitUntil: "domcontentloaded" });
  return fillListingForm(page, plan);
}

/** Click "Save draft" (draft mode). Refuses anything that looks like the publish button. */
async function clickSaveDraft(page: Page): Promise<{ clicked: boolean; note: string | null }> {
  const hit = await resolveSelector(page, saveDraftSelectors(), { timeout: 3000 });
  if (!hit) return { clicked: false, note: null };
  const text = ((await hit.locator.innerText().catch(() => "")) || (await hit.locator.getAttribute("aria-label").catch(() => "")) || "").trim();
  if (isPublishButtonText(text)) return { clicked: false, note: `Refused to click "${text}": it looks like the publish button` };
  await hit.locator.click();
  return { clicked: true, note: hit.candidate.strategy === "testid" ? null : `Save draft matched via fallback selector (${hit.candidate.strategy})` };
}

/** Wait until the human submits (page leaves /items/new) or closes the tab (skip). */
export function waitForPageOutcome(timeoutMs = 30 * 60_000): ConfirmFn {
  return (_plan, page) =>
    new Promise<ConfirmDecision>((resolve) => {
      const done = (d: ConfirmDecision) => {
        clearInterval(timer);
        clearTimeout(timeout);
        resolve(d);
      };
      page.once("close", () => done("skip"));
      const timer = setInterval(() => {
        if (page.isClosed()) return done("skip");
        if (!/\/items\/new/.test(page.url())) done("submitted");
      }, 1000);
      const timeout = setTimeout(() => done("skip"), timeoutMs);
    });
}

export async function launchPersistentBrowser(opts: { profileDir?: string; executablePath?: string; headless?: boolean } = {}): Promise<BrowserContext> {
  const executablePath = opts.executablePath || detectBrowser();
  if (!executablePath) {
    throw new AppError("No Chrome/Chromium found. Install Chrome or set BROWSER_EXECUTABLE_PATH.", 500, "missing_dependency");
  }
  const profileDir = opts.profileDir || defaultProfileDir();
  await mkdir(profileDir, { recursive: true });
  const { chromium } = await import("playwright-core");
  return chromium.launchPersistentContext(profileDir, {
    executablePath,
    headless: opts.headless ?? false,
    viewport: null,
    args: ["--no-first-run", "--no-default-browser-check"],
  });
}

/**
 * Vinted lister (human-in-the-loop by design).
 *  - dry-run:  validates approved items + photo files and returns the fill plan; no browser.
 *  - assisted: fills the form in a visible browser and PAUSES before submit; the human clicks Upload.
 *  - draft:    fills the form and clicks "Save draft" if present; never publishes.
 */
export class VintedPlaywrightLister implements ListingAdapter {
  readonly name = "vinted-playwright";
  readonly mode: VintedListMode;
  readonly domain: string;

  constructor(private readonly opts: VintedListerOptions = {}) {
    this.mode = opts.mode ?? "assisted";
    if (!VINTED_LIST_MODES.includes(this.mode)) throw new AppError(`Unknown list mode: ${this.mode}`);
    this.domain = normalizeDomain(opts.domain ?? process.env.VINTED_DOMAIN);
  }

  async listItems(ctx: ListContext, items: readonly Item[]): Promise<ListerResult[]> {
    assertApproved(items); // hard gate — never touch unapproved items
    const plans = items.map((item) => buildListingPlan(ctx.store, ctx.session, item, this.domain));
    const result = (plan: ListingPlan, ok: boolean, status: ListerResult["status"], message: string, notes: string[] = []): ListerResult => ({
      itemId: plan.itemId,
      adapter: this.name,
      mode: this.mode,
      ok,
      status,
      message,
      notes: [...plan.warnings, ...notes],
      plan,
      at: nowIso(),
    });

    if (this.mode === "dry-run") {
      return plans.map((plan) => {
        const valid = plan.photos.length > 0 && plan.photos.every((p) => p.exists) && plan.fields.title.length > 0;
        return result(plan, valid, valid ? "planned" : "failed", valid ? `Would fill ${plan.url} with ${plan.photos.length} photo(s)` : "Plan has problems (see notes)", plan.manualSteps);
      });
    }

    const profileDir = this.opts.profileDir || defaultProfileDir();
    const executablePath = this.opts.executablePath || detectBrowser() || "";
    const context = this.opts.launch
      ? await this.opts.launch({ profileDir, executablePath })
      : await launchPersistentBrowser({ profileDir, executablePath });
    const confirm = this.opts.confirm ?? waitForPageOutcome();
    const results: ListerResult[] = [];
    try {
      for (const [i, plan] of plans.entries()) {
        if (plan.photos.some((p) => !p.exists) || plan.photos.length === 0) {
          results.push(result(plan, false, "failed", "Missing photo files; skipped"));
          continue;
        }
        const page = context.pages()[0] && i === 0 ? context.pages()[0]! : await context.newPage();
        try {
          ctx.log(`[${i + 1}/${plans.length}] Filling "${plan.fields.title}"…`);
          const report = await fillVintedForm(page, plan);
          const notes = report.notes;
          for (const n of notes) ctx.log(`  ⚠ ${n}`);
          const withFields = (r: ListerResult): ListerResult => ({ ...r, fields: report.fields });
          if (this.mode === "draft") {
            const draft = report.captcha ? { clicked: false, note: null } : await clickSaveDraft(page);
            if (draft.clicked) {
              await page.waitForTimeout(2000);
              results.push(withFields(result(plan, true, "draft_saved", "Form filled and saved as draft (not published)", [...notes, ...(draft.note ? [draft.note] : [])])));
            } else {
              results.push(withFields(result(plan, true, "filled", "Form filled; no Save draft button found — save or discard manually", [...notes, ...(draft.note ? [draft.note] : [])])));
            }
            continue;
          }
          ctx.log("  ⏸  Review the form in the browser, fix anything flagged, solve any CAPTCHA, then click Upload yourself.");
          const decision = await confirm(plan, page);
          if (decision === "submitted") results.push(withFields(result(plan, true, "submitted_by_user", "Submitted by the user", notes)));
          else results.push(withFields(result(plan, true, "skipped", decision === "abort" ? "Stopped by user" : "Skipped by user", notes)));
          if (decision === "abort") break;
        } catch (err) {
          results.push(result(plan, false, "failed", errorMessage(err)));
        }
      }
    } finally {
      await context.close().catch(() => undefined);
    }
    return results;
  }
}

/** Open a visible persistent browser at the Vinted domain so the user can log in once (Google/Apple/2FA all work). */
export async function loginInteractive(opts: {
  domain?: string;
  profileDir?: string;
  executablePath?: string;
  waitForUser: (context: BrowserContext) => Promise<void>;
}): Promise<{ profileDir: string; domain: string }> {
  const domain = normalizeDomain(opts.domain ?? process.env.VINTED_DOMAIN);
  const profileDir = opts.profileDir || defaultProfileDir();
  const context = await launchPersistentBrowser({ profileDir, executablePath: opts.executablePath });
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(domain, { waitUntil: "domcontentloaded" }).catch(() => undefined);
    await opts.waitForUser(context);
  } finally {
    await context.close().catch(() => undefined);
  }
  return { profileDir, domain };
}
