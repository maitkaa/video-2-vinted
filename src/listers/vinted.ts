import { mkdir } from "node:fs/promises";
import type { BrowserContext, Page } from "playwright-core";
import { normalizeDomain, type Item, type ListerResult } from "../types/index.js";
import { assertApproved } from "../store/operations.js";
import { AppError, errorMessage } from "../util/errors.js";
import { nowIso } from "../util/misc.js";
import { defaultProfileDir, detectBrowser } from "./browser.js";
import { buildListingPlan, type ListingPlan } from "./plan.js";
import type { ListContext, ListingAdapter } from "./types.js";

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

/** Resilient selector sets for Vinted's upload form (Vinted changes markup; first match wins). */
export const SELECTORS = {
  photoInput: ['input[type="file"][accept*="image"]', 'input[type="file"]'],
  title: ['[data-testid="title--input"]', 'input[name="title"]', "#title", 'input[id*="title" i]'],
  description: ['[data-testid="description--input"]', 'textarea[name="description"]', "#description", "textarea"],
  price: ['[data-testid="price-input--input"]', 'input[name="price"]', "#price", 'input[id*="price" i]'],
  brand: ['[data-testid="brand-select-dropdown-input"]', 'input[name="brand"]', "#brand", 'input[id*="brand" i]'],
  category: ['[data-testid="catalog-select-dropdown-input"]', 'input[name="category"]', "#category", 'input[id*="catalog" i]'],
  size: ['[data-testid="size-select-dropdown-input"]', 'input[name="size"]', "#size", 'input[id*="size" i]'],
  condition: ['[data-testid="condition-select-dropdown-input"]', 'input[name="status"]', "#status", 'input[id*="condition" i]'],
  option: ['[role="option"]', '[data-testid*="dropdown-row"]', "li"],
  saveDraft: ['[data-testid="upload-form-save-draft-button"]', 'button:has-text("Save draft")', 'button:has-text("draft")'],
  loginHints: ['[data-testid="header--login-button"]', 'a[href*="/member/login"]', 'a[href*="member/signup"]'],
} as const;

async function firstVisible(page: Page, selectors: readonly string[], timeout = 3000, state: "visible" | "attached" = "visible") {
  for (const sel of selectors) {
    const loc = page.locator(sel).first();
    try {
      await loc.waitFor({ state, timeout });
      return loc;
    } catch {
      // try next selector
    }
  }
  return null;
}

async function fillField(page: Page, name: string, selectors: readonly string[], value: string, notes: string[]): Promise<boolean> {
  const loc = await firstVisible(page, selectors);
  if (!loc) {
    notes.push(`Could not find the ${name} field — please fill it manually: ${value.slice(0, 80)}`);
    return false;
  }
  await loc.fill(value);
  return true;
}

/** Best-effort dropdown: open it, type the value if it is searchable, click the first matching option. */
async function pickDropdown(page: Page, name: string, selectors: readonly string[], value: string | null, notes: string[]): Promise<boolean> {
  if (!value) return false;
  const trigger = await firstVisible(page, selectors, 2000);
  if (!trigger) {
    notes.push(`${name}: dropdown not found — pick "${value}" manually`);
    return false;
  }
  try {
    await trigger.click();
    const editable = await trigger.isEditable().catch(() => false);
    const segments = value.split(/\s*[>/›]\s*/).filter(Boolean);
    if (editable && segments.length === 1) await trigger.fill(value).catch(() => undefined);
    for (const segment of segments) {
      let clicked = false;
      for (const sel of SELECTORS.option) {
        const opt = page.locator(sel, { hasText: new RegExp(`^\\s*${segment.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i") }).first();
        if (await opt.isVisible({ timeout: 1500 }).catch(() => false)) {
          await opt.click();
          clicked = true;
          break;
        }
      }
      if (!clicked) {
        notes.push(`${name}: could not auto-select "${segment}" — please pick "${value}" manually`);
        await page.keyboard.press("Escape").catch(() => undefined);
        return false;
      }
    }
    return true;
  } catch (err) {
    notes.push(`${name}: ${errorMessage(err)} — pick "${value}" manually`);
    return false;
  }
}

/** Fill the Vinted upload form for one plan. Never clicks the final Upload/Submit button. */
export async function fillVintedForm(page: Page, plan: ListingPlan): Promise<string[]> {
  const notes: string[] = [];
  await page.goto(plan.url, { waitUntil: "domcontentloaded" });
  if (/member\/(login|signup)|\/signup|\/login/i.test(page.url()) || (await firstVisible(page, SELECTORS.loginHints, 1500))) {
    notes.push("You appear to be logged out. Run `video-2-vinted login` first, or log in in this window now.");
  }
  const input = await firstVisible(page, SELECTORS.photoInput, 10_000, "attached");
  const photos = plan.photos.filter((p) => p.exists).map((p) => p.file);
  if (input && photos.length) {
    await input.setInputFiles(photos);
    await page.waitForTimeout(1500); // let thumbnails start uploading
  } else notes.push(`Could not find the photo upload input — drag these files in manually: ${photos.join(", ")}`);

  await fillField(page, "title", SELECTORS.title, plan.fields.title, notes);
  await fillField(page, "description", SELECTORS.description, plan.fields.description, notes);
  // Taxonomy-mapped, localized labels (fall back to the text as written when unmapped).
  await pickDropdown(page, "Category", SELECTORS.category, plan.fields.categoryLabel ?? plan.fields.category, notes);
  await pickDropdown(page, "Brand", SELECTORS.brand, plan.fields.brandLabel ?? plan.fields.brand, notes);
  await pickDropdown(page, "Size", SELECTORS.size, plan.fields.sizeLabel ?? plan.fields.size, notes);
  await pickDropdown(page, "Condition", SELECTORS.condition, plan.fields.localizedConditionLabel ?? plan.fields.conditionLabel, notes);
  await fillField(page, "price", SELECTORS.price, plan.fields.price, notes);
  return notes;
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
          const notes = await fillVintedForm(page, plan);
          for (const n of notes) ctx.log(`  ⚠ ${n}`);
          if (this.mode === "draft") {
            const btn = await firstVisible(page, SELECTORS.saveDraft, 3000);
            if (btn) {
              await btn.click();
              await page.waitForTimeout(2000);
              results.push(result(plan, true, "draft_saved", "Form filled and saved as draft (not published)", notes));
            } else {
              results.push(result(plan, true, "filled", "Form filled; no Save draft button found — save or discard manually", notes));
            }
            continue;
          }
          ctx.log("  ⏸  Review the form in the browser, fix anything flagged, solve any CAPTCHA, then click Upload yourself.");
          const decision = await confirm(plan, page);
          if (decision === "submitted") results.push(result(plan, true, "submitted_by_user", "Submitted by the user", notes));
          else results.push(result(plan, true, "skipped", decision === "abort" ? "Stopped by user" : "Skipped by user", notes));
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
