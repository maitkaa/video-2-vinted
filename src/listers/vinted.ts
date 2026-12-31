import { mkdir } from "node:fs/promises";
import type { BrowserContext, Page } from "playwright-core";
import { normalizeDomain, type FieldFill, type Item, type ListerResult, type PacingConfig } from "../types/index.js";
import { assertApproved } from "../store/operations.js";
import { AppError, errorMessage } from "../util/errors.js";
import { nowIso, shortId } from "../util/misc.js";
import { defaultProfileDir, detectBrowser } from "./browser.js";
import { buildListingPlan, type ListingPlan } from "./plan.js";
import type { ListContext, ListingAdapter } from "./types.js";
import {
  CAPTCHA_HINTS,
  FORM_FIELDS,
  LOGIN_HINTS,
  OPTION_SELECTORS,
  PUBLISH_BUTTON_RE,
  describeCandidates,
  fieldSelectors,
  isPublishButtonText,
  publishButtonSelectors,
  resolveSelector,
  saveDraftSelectors,
  type DropdownField,
  type FormField,
  type TextField,
} from "./selectors.js";
import { ListingRunController, type ListingDecision } from "./controller.js";
import { PacingLedger, PacingScheduler, RunStoppedError, abortableSleep, loadPacingConfig, stopReasonOf, systemClock, type PacingClock } from "./pacing.js";
import { ListingQueue, acquireListingLock } from "./queue.js";
import {
  PublishClickWatch,
  ResponseMonitor,
  anyMatchVisible,
  detectListingSuccess,
  probePage,
  type ChallengeSignal,
  type PageProbe,
} from "./detection.js";

export const VINTED_LIST_MODES = ["dry-run", "assisted", "draft"] as const;
export type VintedListMode = (typeof VINTED_LIST_MODES)[number];

/** What the human did after reviewing a filled form (legacy custom-confirm hook). */
export type ConfirmDecision = "submitted" | "skip" | "abort";
export type ConfirmFn = (plan: ListingPlan, page: Page) => Promise<ConfirmDecision>;

export interface VintedListerOptions {
  mode?: VintedListMode;
  domain?: string;
  profileDir?: string;
  executablePath?: string;
  /**
   * Custom confirmation hook (tests / custom setups), called in assisted mode after the form is filled. "submitted"
   * is still verified (success URL / confirmation) before the item is marked listed. Default: the run controller
   * (terminal prompt in the CLI, queue UI in the review server) raced against watching the page.
   */
  confirm?: ConfirmFn;
  /** Override browser launching (tests / custom setups). */
  launch?: (opts: { profileDir: string; executablePath: string }) => Promise<BrowserContext>;
  /** Full pacing config (default: built-in defaults ← <dataDir>/pacing.json ← `pacingOverrides`). */
  pacing?: PacingConfig;
  /** Partial overrides layered over <dataDir>/pacing.json (e.g. CLI flags). */
  pacingOverrides?: unknown;
  /** Live status / stop / hand-offs (created internally if omitted). */
  controller?: ListingRunController;
  /** Pacing clock (tests). Polling of the page always uses real time. */
  clock?: PacingClock;
  /**
   * Assisted mode only: click Upload without per-listing confirmation. OFF by default and only reachable through the
   * explicit `--auto-submit` CLI flag. Still paced (delays, caps, backoff) and still stops for every handover.
   */
  autoSubmit?: boolean;
}

/** Outcome of filling one Vinted form: per-field report plus human-readable notes for manual completion. */
export interface FillReport {
  fields: FieldFill[];
  notes: string[];
  /** A CAPTCHA / bot check was showing: nothing was filled (the tool never bypasses these). */
  captcha: boolean;
  loggedOut: boolean;
}

/** Optional hooks into the form filler (pacing between steps, detection checks). */
export interface FillHooks {
  /** Awaited before each form step (photos, title, …) with the report so far. May throw to abort filling. */
  beforeStep?: (field: FormField, progress: FillReport) => Promise<void>;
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
  for (const sel of selectors) if (await anyMatchVisible(page, sel)) return true;
  return false;
}

/**
 * Fill the listing form on the page that is already open (Vinted, or a local mock form in tests / previews).
 * Never clicks the final Upload/publish button, and never touches a CAPTCHA: if one is showing, nothing is filled
 * and the human is asked to take over.
 */
export async function fillListingForm(page: Page, plan: ListingPlan, hooks: FillHooks = {}): Promise<FillReport> {
  const report: FillReport = { fields: [], notes: [], captcha: false, loggedOut: false };
  const step = async (field: FormField) => {
    if (hooks.beforeStep) await hooks.beforeStep(field, report);
  };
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

  await step("photos");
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

  await step("title");
  await fillText(page, "title", plan.fields.title, report);
  await step("description");
  await fillText(page, "description", plan.fields.description, report);
  // Taxonomy-mapped, localized labels (fall back to the text as written when unmapped).
  await step("category");
  await pickDropdown(page, "category", plan.fields.categoryLabel ?? plan.fields.category, report);
  await step("brand");
  await pickDropdown(page, "brand", plan.fields.brandLabel ?? plan.fields.brand, report);
  await step("size");
  await pickDropdown(page, "size", plan.fields.sizeLabel ?? plan.fields.size, report);
  await step("condition");
  await pickDropdown(page, "condition", plan.fields.localizedConditionLabel ?? plan.fields.conditionLabel, report);
  await step("price");
  await fillText(page, "price", plan.fields.price, report);

  const missing = report.fields.filter((f) => f.status === "missing" || f.status === "failed").map((f) => f.field);
  if (missing.length) report.notes.push(`Complete by hand: ${missing.join(", ")}. Then review everything and click Upload yourself.`);
  return report;
}

/** Open `<domain>/items/new` and fill the Vinted upload form for one plan. Never clicks the final Upload/Submit button. */
export async function fillVintedForm(page: Page, plan: ListingPlan, hooks: FillHooks = {}): Promise<FillReport> {
  await page.goto(plan.url, { waitUntil: "domcontentloaded" });
  return fillListingForm(page, plan, hooks);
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

/** Wait until the human submits (page leaves /items/new) or closes the tab (skip). Kept for custom setups. */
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

/** A first-party error / rate-limit signal: the item fails and the run backs off. */
export class BackoffSignalError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs = 0,
  ) {
    super(message);
    this.name = "BackoffSignalError";
  }
}

/** The form was lost (handover redirect, reload): reopen and refill it before anything is submitted. */
class RefillNeededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefillNeededError";
  }
}

type ItemFailure = { reason: string; retryAfterMs: number };
type ItemOutcome = { result: ListerResult; listed: boolean; touched: boolean; stopped: boolean; failure: ItemFailure | null };

/** Real-time polling interval while watching the page (independent of the pacing clock). */
const POLL_MS = 500;
/** Fill attempts per listing (the first one plus refills after a lost form / CAPTCHA). */
const MAX_FILL_ATTEMPTS = 3;

/** The page still shows the listing form (`/items/new`). */
const onForm = (page: Page) => !page.isClosed() && /\/items\/new\b/i.test(page.url());
const sameUrl = (a: string, b: string) => a.replace(/[?#].*$/, "").replace(/\/+$/, "") === b.replace(/[?#].*$/, "").replace(/\/+$/, "");

/**
 * Vinted lister (human-in-the-loop by design).
 *  - dry-run:  validates approved items + photo files and returns the fill plan; no browser.
 *  - assisted: fills the form in a visible browser and PAUSES before submit; the human clicks Upload (or approves
 *              the click in the queue UI). `autoSubmit` (explicit CLI flag only) clicks Upload itself.
 *  - draft:    fills the form and clicks "Save draft" if present; never publishes.
 * Browser modes are paced (step delays, listing gaps, caps, backoff), hand over to the human on any CAPTCHA /
 * verification / login page, and keep a persistent queue so an interruption never double-lists.
 */
export class VintedPlaywrightLister implements ListingAdapter {
  readonly name = "vinted-playwright";
  readonly mode: VintedListMode;
  readonly domain: string;
  readonly controller: ListingRunController;

  constructor(private readonly opts: VintedListerOptions = {}) {
    this.mode = opts.mode ?? "assisted";
    if (!VINTED_LIST_MODES.includes(this.mode)) throw new AppError(`Unknown list mode: ${this.mode}`);
    if (opts.autoSubmit && this.mode !== "assisted") throw new AppError("Auto-submit only works with --mode assisted");
    this.domain = normalizeDomain(opts.domain ?? process.env.VINTED_DOMAIN);
    this.controller = opts.controller ?? new ListingRunController({}, opts.clock ?? systemClock);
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

    const { store, session } = ctx;
    const controller = this.controller;
    const clock = this.opts.clock ?? controller.clock ?? systemClock;
    const log = (m: string) => {
      ctx.log(m);
      controller.log(m);
    };
    const config = this.opts.pacing ?? (await loadPacingConfig(store.dataDir, this.opts.pacingOverrides));
    const autoSubmit = this.mode === "assisted" && !!this.opts.autoSubmit;
    const usesQueue = this.mode === "assisted";
    controller.update({
      runId: controller.status().runId ?? shortId("run-"),
      sessionId: session.id,
      mode: this.mode,
      autoSubmit,
      sessionCap: config.sessionCap,
      dailyCap: config.dailyCap,
      maxConsecutiveFailures: config.backoff.maxConsecutiveFailures,
      state: "starting",
      message: "Starting the listing run…",
    });

    const lock = await acquireListingLock(store.dataDir, session.id);
    const results: ListerResult[] = [];
    let context: BrowserContext | null = null;
    let finalState: "done" | "stopped" = "done";
    let finalMessage = "";
    try {
      const queue = await ListingQueue.load(store, session.id);
      for (const id of await queue.recover()) log(`  ⚠ ${id}: a previous run was interrupted mid-listing → marked "uncertain" (resolve it in the queue; it is never re-listed automatically)`);
      const scheduler = new PacingScheduler(config, new PacingLedger(store.dataDir), clock, controller);
      const markSessionListed = (itemId: string) =>
        store.update(session.id, (s) => {
          const it = s.items.find((i) => i.id === itemId);
          if (it && it.status === "approved") {
            it.status = "listed";
            it.updatedAt = nowIso();
          }
        });

      const initialCap = await scheduler.capReason();
      if (initialCap) {
        controller.stop(initialCap);
        log(`⛔ ${initialCap}`);
        return plans.map((p) => result(p, true, "skipped", `Not processed: ${initialCap}`));
      }

      let browserIndex = 0;
      for (const [i, plan] of plans.entries()) {
        if (controller.stopped) {
          results.push(result(plan, true, "skipped", `Not processed: ${stopReasonOf(controller.signal)}`));
          continue;
        }
        const entry = queue.get(plan.itemId);
        if (entry?.state === "listed") {
          await markSessionListed(plan.itemId);
          results.push(result(plan, true, "skipped", "Already listed according to the listing queue (not listed again)"));
          continue;
        }
        if (entry?.state === "uncertain") {
          results.push(result(plan, false, "uncertain", "Outcome of an earlier attempt is uncertain: check Vinted, then mark it listed / not listed in the queue", entry.note ? [entry.note] : []));
          continue;
        }
        if (plan.photos.some((p) => !p.exists) || plan.photos.length === 0) {
          results.push(result(plan, false, "failed", "Missing photo files; skipped"));
          continue;
        }

        const capReason = await scheduler.beforeListing().catch((err: unknown) => {
          if (err instanceof RunStoppedError) return null;
          throw err;
        });
        if (capReason) {
          controller.stop(capReason);
          log(`⛔ ${capReason}`);
          results.push(result(plan, true, "skipped", `Not processed: ${capReason}`));
          continue;
        }
        if (controller.stopped) {
          results.push(result(plan, true, "skipped", `Not processed: ${stopReasonOf(controller.signal)}`));
          continue;
        }

        if (!context) {
          const profileDir = this.opts.profileDir || defaultProfileDir();
          const executablePath = this.opts.executablePath || detectBrowser() || "";
          context = this.opts.launch ? await this.opts.launch({ profileDir, executablePath }) : await launchPersistentBrowser({ profileDir, executablePath });
        }
        const page = browserIndex === 0 && context.pages()[0] ? context.pages()[0]! : await context.newPage();
        browserIndex++;
        const outcome = await this.processItem({ plan, page, index: i, total: plans.length, queue, scheduler, controller, config, autoSubmit, usesQueue, log, result });
        results.push(outcome.result);
        if (outcome.listed) await markSessionListed(plan.itemId);
        if (outcome.touched) await scheduler.markListingEnded();
        if (outcome.failure) {
          const f = await scheduler.recordFailure(outcome.failure.reason, outcome.failure.retryAfterMs);
          if (f.retryAfterExceeded) {
            const until = new Date(clock.now() + f.backoffMs).toLocaleString();
            const msg = `Vinted asked to wait ${Math.ceil(f.backoffMs / 1000)} s (${outcome.failure.reason}), longer than the maximum backoff of ${config.backoff.maxSec} s. Stopped; the wait is saved and the next run will not start listing before ${until}.`;
            controller.stop(msg);
            log(`⛔ ${msg}`);
          } else if (f.stop) {
            const msg = `Stopped after ${f.consecutiveFailures} consecutive failures (last: ${outcome.failure.reason}). Vinted may be rate limiting or having problems: wait a while before trying again. The queue is saved; run again to resume.`;
            controller.stop(msg);
            log(`⛔ ${msg}`);
          } else {
            log(`  ↻ Backing off ~${Math.round(f.backoffMs / 1000)} s before the next listing (failure ${f.consecutiveFailures}/${config.backoff.maxConsecutiveFailures})`);
          }
        } else if (!outcome.stopped) {
          scheduler.recordOk();
        }
      }
      if (controller.stopped) {
        finalState = "stopped";
        finalMessage = stopReasonOf(controller.signal);
      } else {
        finalMessage = `Done: ${results.filter((r) => r.status === "submitted_by_user" || r.status === "submitted_auto" || r.status === "draft_saved").length} listed / saved in this run`;
      }
    } finally {
      if (context) await context.close().catch(() => undefined);
      await lock.release();
      controller.finish(controller.stopped ? "stopped" : finalState, finalMessage || (controller.stopped ? stopReasonOf(controller.signal) : "Done"));
    }
    return results;
  }

  /** One listing: open, fill (paced), hand over when needed, confirm / submit, verify. Never throws for item errors. */
  private async processItem(args: {
    plan: ListingPlan;
    page: Page;
    index: number;
    total: number;
    queue: ListingQueue;
    scheduler: PacingScheduler;
    controller: ListingRunController;
    config: PacingConfig;
    autoSubmit: boolean;
    usesQueue: boolean;
    log: (m: string) => void;
    result: (plan: ListingPlan, ok: boolean, status: ListerResult["status"], message: string, notes?: string[]) => ListerResult;
  }): Promise<ItemOutcome> {
    const { plan, page, queue, scheduler, controller, config, autoSubmit, usesQueue, log, result } = args;
    const det = config.detection;
    const id = plan.itemId;
    const userTexts = [plan.fields.title, plan.fields.description];
    const handoverMs = config.handoverTimeoutMin * 60_000;
    const setQ = async (...a: Parameters<ListingQueue["set"]>) => (usesQueue ? queue.set(...a) : undefined);
    let submitIntent = false;
    let formFilled = false;
    let report: FillReport | null = null;
    let handovers = 0;
    /** Rate-limit text seen outside guard() (while waiting for the human / verifying), not yet counted. */
    let seenRateLimitText: string | null = null;
    const withFields = (r: ListerResult): ListerResult => (report ? { ...r, fields: report.fields } : r);
    const monitor = new ResponseMonitor(page, det, plan.url);
    // Installed before the form opens: clicks are remembered across navigations and after the tab closes.
    const clicks = await PublishClickWatch.install(page, PUBLISH_BUTTON_RE);
    const observe = (probe: PageProbe) => {
      if (probe.rateLimitText) seenRateLimitText ??= probe.rateLimitText;
    };
    const discardSignals = () => {
      monitor.take();
      seenRateLimitText = null;
    };
    /** Error / rate-limit signals not yet turned into a failure (manual Upload, verification, success page, …). */
    const pendingFailure = (): ItemFailure | null => {
      const sigs = monitor.take();
      if (sigs.length) {
        const s = sigs.find((x) => x.kind === "rate-limit") ?? sigs[0]!;
        return { reason: `HTTP ${s.status} from ${s.url.slice(0, 120)}`, retryAfterMs: Math.max(...sigs.map((x) => x.retryAfterMs)) };
      }
      if (seenRateLimitText) {
        const t = seenRateLimitText;
        seenRateLimitText = null;
        return { reason: `rate-limit message on the page: "${t}"`, retryAfterMs: 0 };
      }
      return null;
    };
    /** The browser still shows this listing's form. */
    const onPlanForm = () => onForm(page) || (!page.isClosed() && sameUrl(page.url(), plan.url));
    /** On the form, and the text fields filled so far still hold text (a reload / redirect empties them). */
    const formIntact = async (r: FillReport | null): Promise<boolean> => {
      if (!onPlanForm()) return false;
      for (const f of r?.fields ?? []) {
        if (f.status !== "filled" || (f.field !== "title" && f.field !== "description")) continue;
        const hit = await resolveSelector(page, fieldSelectors(f.field), { timeout: 1000 });
        const value = hit ? await hit.locator.inputValue().catch(() => null) : null;
        if (!value?.trim()) return false;
      }
      return true;
    };

    /** Pause for the human while a challenge is showing; re-check after each confirmation. */
    const handoverUntilClear = async (first: ChallengeSignal) => {
      let ch: ChallengeSignal | null = first;
      while (ch) {
        handovers++;
        log(`  ⏸  ${ch.kind === "login" ? "Login" : ch.kind === "verification" ? "Verification / 2FA" : "CAPTCHA / bot check"} detected (${ch.evidence}). Handle it in the browser window, then confirm to continue.`);
        await controller.handover({ kind: ch.kind, evidence: ch.evidence, itemId: id }, handoverMs);
        ch = (await probePage(page, det, userTexts)).challenge;
      }
      discardSignals(); // responses during the handover (e.g. the challenge's own 403s) are not failures
      controller.update({ state: "running", message: `Continuing "${plan.fields.title}"` });
    };
    /** Detection checkpoint: hand over on challenges, throw BackoffSignalError on rate-limit / error signals. */
    const guard = async () => {
      controller.check();
      const probe = await probePage(page, det, userTexts);
      if (probe.challenge) return handoverUntilClear(probe.challenge);
      const f = pendingFailure();
      if (f) throw new BackoffSignalError(f.reason, f.retryAfterMs);
      if (probe.rateLimitText) throw new BackoffSignalError(`rate-limit message on the page: "${probe.rateLimitText}"`);
    };
    /** Open the form (again, e.g. after a login handover redirected elsewhere). */
    const openForm = async () => {
      for (let attempt = 0; attempt < 3; attempt++) {
        controller.check();
        await page.goto(plan.url, { waitUntil: "domcontentloaded" });
        await guard();
        if (onPlanForm()) return;
        log(`  ↪ The browser ended up on ${page.url()} — opening the listing form again`);
      }
      throw new Error(`could not open the listing form (the browser stays on ${page.url()})`);
    };
    const hooks: FillHooks = {
      beforeStep: async (field, progress) => {
        await scheduler.step(`before ${field}`);
        const before = handovers;
        await guard();
        if (!onPlanForm()) throw new RefillNeededError(`The browser left the listing form while filling (now at ${page.isClosed() ? "a closed tab" : page.url()})`);
        if (handovers !== before && !(await formIntact(progress))) throw new RefillNeededError("The form lost its contents during the handover");
      },
    };
    /** Fill the open form; after a handover that lost the form (or a CAPTCHA on it), reopen and refill from scratch. */
    const fillForm = async (): Promise<FillReport> => {
      for (let attempt = 1; ; attempt++) {
        try {
          const r = await fillListingForm(page, plan, hooks);
          if (!r.captcha || attempt >= MAX_FILL_ATTEMPTS) return r;
          // A CAPTCHA appeared between the checkpoint and the filler's own check: hand over, then fill again.
          await handoverUntilClear({ kind: "captcha", evidence: "CAPTCHA element on the form" });
        } catch (err) {
          if (!(err instanceof RefillNeededError) || attempt >= MAX_FILL_ATTEMPTS) throw err;
          log(`  ↪ ${err.message} — opening the listing form again and refilling`);
        }
        if (await clicks.clicked()) throw new Error("Upload was clicked while the form was being filled");
        await openForm();
      }
    };
    /** Wait for the success signal after an Upload click, handing over on challenges. */
    const verifySubmitted = async (): Promise<string | null> => {
      let deadline = Date.now() + config.submitVerifySec * 1000;
      while (Date.now() < deadline) {
        controller.check();
        const ok = await detectListingSuccess(page, plan.url, det);
        if (ok) return ok;
        if (page.isClosed()) return null;
        const probe = await probePage(page, det, userTexts);
        if (probe.challenge) {
          await handoverUntilClear(probe.challenge);
          deadline = Date.now() + config.submitVerifySec * 1000;
          continue;
        }
        observe(probe);
        if (probe.rateLimitText) return null;
        await abortableSleep(POLL_MS, controller.signal);
      }
      return null;
    };
    const finishListed = async (how: "user" | "tool", proof: string): Promise<ItemOutcome> => {
      await setQ(id, "listed", { listedAt: nowIso(), listedUrl: proof, note: how === "user" ? "Uploaded by the user (verified)" : "Uploaded after explicit approval (verified)" });
      await scheduler.recordListing();
      log(`  ✔ Listed (${proof})`);
      return {
        result: withFields(result(plan, true, how === "user" ? "submitted_by_user" : "submitted_auto", how === "user" ? "Submitted by the user (verified)" : autoSubmit ? "Submitted automatically (--auto-submit, verified)" : "Submitted after your approval (verified)", [...(report?.notes ?? []), `Verified: ${proof}`])),
        listed: true,
        touched: true,
        stopped: false,
        failure: null,
      };
    };
    const finishUncertain = async (why: string, extra: { failure?: ItemFailure | null; stopped?: boolean } = {}): Promise<ItemOutcome> => {
      await setQ(id, "uncertain", { note: why });
      await scheduler.recordListing(); // may exist on Vinted: count it toward the caps
      log(`  ⚠ ${id}: outcome uncertain — ${why}`);
      return { result: withFields(result(plan, false, "uncertain", why, report?.notes ?? [])), listed: false, touched: true, stopped: !!extra.stopped, failure: extra.failure ?? null };
    };
    /** Safe end state for an item that did not reach a verified outcome. */
    const settleUnverified = async (reason: string, opts: { failure?: ItemFailure | null; stopped?: boolean; skipped?: boolean } = {}): Promise<ItemOutcome> => {
      const proof = await detectListingSuccess(page, plan.url, det).catch(() => null);
      if (proof) return finishListed(submitIntent ? "tool" : "user", proof);
      const clicked = submitIntent || (await clicks.clicked());
      // After filling, a page that left the form — or a closed tab — may mean Upload was clicked: never re-list it.
      const closedAfterFill = formFilled && page.isClosed();
      const leftForm = formFilled && !page.isClosed() && !onPlanForm();
      if (clicked || closedAfterFill || leftForm) {
        const how = submitIntent
          ? "Upload was clicked by the tool"
          : clicked
            ? "Upload was clicked in the browser"
            : closedAfterFill
              ? "the browser tab was closed after the form was filled"
              : `the browser left the listing form (${page.url()})`;
        return finishUncertain(`${reason}. ${how[0]!.toUpperCase()}${how.slice(1)} but no success signal was seen: check your Vinted listings, then mark it listed / not listed.`, opts);
      }
      if (opts.skipped) {
        await setQ(id, "skipped", { note: reason });
        return { result: withFields(result(plan, true, "skipped", reason, report?.notes ?? [])), listed: false, touched: true, stopped: !!opts.stopped, failure: opts.failure ?? null };
      }
      if (opts.stopped) {
        await setQ(id, "pending", { note: `Run stopped before submitting: ${reason}` });
        return { result: withFields(result(plan, true, "skipped", `Not submitted: ${reason}`, report?.notes ?? [])), listed: false, touched: true, stopped: true, failure: opts.failure ?? null };
      }
      await setQ(id, "failed", { note: reason });
      return { result: withFields(result(plan, false, "failed", reason, report?.notes ?? [])), listed: false, touched: true, stopped: false, failure: opts.failure ?? { reason, retryAfterMs: 0 } };
    };
    /** The browser left the form after filling (not a challenge): verify, otherwise uncertain. */
    const settleLeft = async (): Promise<ItemOutcome> => {
      const ok = await verifySubmitted();
      if (ok) return finishListed(submitIntent ? "tool" : "user", ok);
      return finishUncertain(`The browser left the listing form (now at ${page.isClosed() ? "a closed tab" : page.url()}) without a recognised success signal: Upload may have been clicked. Check your Vinted listings, then mark it listed / not listed.`);
    };

    const run = async (): Promise<ItemOutcome> => {
      await setQ(id, "filling", { attempts: (queue.get(id)?.attempts ?? 0) + 1, note: null, submitIntentAt: null });
      controller.update({ state: "running", currentItemId: id, currentItemTitle: plan.fields.title, message: `[${args.index + 1}/${args.total}] Filling "${plan.fields.title}"` });
      log(`[${args.index + 1}/${args.total}] Filling "${plan.fields.title}"…`);
      await openForm();
      report = await fillForm();
      await guard();
      for (const n of report.notes) log(`  ⚠ ${n}`);

      if (this.mode === "draft") {
        await scheduler.step("before Save draft");
        await guard();
        if (!onPlanForm()) throw new Error(`the browser left the listing form before Save draft (now at ${page.url()})`);
        const draft = report.captcha ? { clicked: false, note: null } : await clickSaveDraft(page);
        const notes = [...report.notes, ...(draft.note ? [draft.note] : [])];
        if (!draft.clicked) return { result: withFields(result(plan, true, "filled", "Form filled; no Save draft button found — save or discard manually", notes)), listed: false, touched: true, stopped: false, failure: null };
        await page.waitForTimeout(2000);
        await guard();
        await scheduler.recordListing();
        return { result: withFields(result(plan, true, "draft_saved", "Form filled and saved as draft (not published)", notes)), listed: false, touched: true, stopped: false, failure: null };
      }

      // Assisted: stop before the final Upload click.
      formFilled = true;
      await setQ(id, "filled");
      await setQ(id, "awaiting-confirm");
      let decision: ListingDecision | "detected" | "closed" | "timeout" | "left";
      let proof: string | null = null;
      let allowApprove = true;
      let refills = 0;
      // Auto-submit only clicks Upload on a complete form; otherwise the human finishes it (and may approve then).
      const autoBlockers = (r: FillReport): string[] => {
        const out: string[] = [];
        if (r.captcha) out.push("a CAPTCHA was showing");
        if (r.loggedOut) out.push("you appear to be logged out");
        const bad = r.fields.filter((f) => f.status === "missing" || f.status === "failed").map((f) => f.field);
        if (bad.length) out.push(`not filled: ${bad.join(", ")}`);
        return out;
      };
      let blockers = autoSubmit ? autoBlockers(report) : [];
      if (blockers.length) log(`  ⏸  Auto-submit paused for this listing (${blockers.join("; ")}): complete it in the browser and click Upload yourself, or approve it once fixed.`);
      for (;;) {
        if (autoSubmit && allowApprove && !blockers.length) decision = "approve";
        else if (this.opts.confirm) {
          controller.update({ state: "awaiting-confirm", message: `Review "${plan.fields.title}" in the browser, then click Upload yourself.` });
          const d = await this.opts.confirm(plan, page);
          decision = d === "submitted" ? "clicked" : d === "abort" ? "stop" : "skip";
        } else {
          log("  ⏸  Review the form in the browser, fix anything flagged, then click Upload yourself (or approve it in the queue UI / terminal).");
          const d = await this.awaitHuman(plan, page, controller, config, allowApprove, { observe, challengeCleared: discardSignals });
          decision = d.decision;
          proof = d.proof;
        }

        if (decision === "approve") {
          await scheduler.step("before Upload");
          await guard();
          // Right before the click: still this listing's form, still filled?
          if (!onPlanForm()) return settleLeft();
          if (!(await formIntact(report))) {
            if (await clicks.clicked()) return settleLeft();
            if (refills >= MAX_FILL_ATTEMPTS - 1) {
              log("  ⚠ The form keeps losing its contents — please fill it and click Upload yourself in the browser.");
              allowApprove = false;
              continue;
            }
            refills++;
            log("  ↪ The listing form lost its contents — opening it again and refilling before any submission");
            formFilled = false;
            await setQ(id, "filling");
            await openForm();
            report = await fillForm();
            await guard();
            formFilled = true;
            await setQ(id, "awaiting-confirm");
            blockers = autoSubmit ? autoBlockers(report) : [];
            if (blockers.length) log(`  ⏸  Auto-submit paused for this listing (${blockers.join("; ")}): complete it in the browser.`);
            continue;
          }
          const hit = await resolveSelector(page, publishButtonSelectors(), { timeout: 3000 });
          const text = hit ? ((await hit.locator.innerText().catch(() => "")) || (await hit.locator.getAttribute("aria-label").catch(() => "")) || "").trim() : "";
          if (!hit || !isPublishButtonText(text)) {
            log(`  ⚠ Could not find the Upload button${hit ? ` (matched "${text}", which doesn't look like Upload)` : ""} — please click Upload yourself in the browser.`);
            allowApprove = false; // auto-submit falls back to waiting for the human
            continue;
          }
          controller.check();
          // Persist the intent BEFORE clicking: a crash from here on leaves the item "uncertain", never re-listed.
          await setQ(id, "submitting", { submitIntentAt: nowIso() });
          submitIntent = true;
          controller.update({ state: "submitting", message: `Clicking Upload for "${plan.fields.title}" and waiting for confirmation…` });
          await hit.locator.click();
          const ok = await verifySubmitted();
          if (ok) return finishListed("tool", ok);
          const failure = pendingFailure() ?? { reason: "no success signal after Upload", retryAfterMs: 0 };
          return finishUncertain(`Upload was clicked but no success signal appeared within ${config.submitVerifySec} s (${failure.reason}). Check your Vinted listings, then mark it listed / not listed.`, { failure });
        }
        if (decision === "detected") return finishListed("user", proof ?? page.url());
        if (decision === "left") return settleLeft();
        if (decision === "clicked") {
          controller.update({ state: "submitting", message: `Waiting for Vinted to confirm "${plan.fields.title}"…` });
          const ok = await verifySubmitted();
          if (ok) return finishListed("user", ok);
          return finishUncertain(`You reported clicking Upload, but no success signal appeared within ${config.submitVerifySec} s. Check your Vinted listings, then mark it listed / not listed.`);
        }
        if (decision === "stop") {
          controller.stop("Stopped by user");
          return settleUnverified("Stopped by user", { stopped: true });
        }
        if (decision === "timeout") return settleUnverified(`No confirmation within ${config.confirmTimeoutMin} min; skipped`, { skipped: true });
        if (decision === "closed") return settleUnverified("Browser tab closed before the outcome was known", { skipped: true });
        return settleUnverified("Skipped by user", { skipped: true });
      }
    };

    try {
      let outcome: ItemOutcome;
      try {
        outcome = await run();
      } catch (err) {
        if (err instanceof RunStoppedError || controller.stopped) outcome = await settleUnverified(stopReasonOf(controller.signal) || errorMessage(err), { stopped: true });
        else {
          const retryAfterMs = err instanceof BackoffSignalError ? err.retryAfterMs : 0;
          const reason = err instanceof BackoffSignalError ? err.message : `error: ${errorMessage(err)}`;
          log(`  ✖ ${id}: ${reason}`);
          outcome = await settleUnverified(reason, { failure: { reason, retryAfterMs } });
        }
      }
      // Error / rate-limit responses seen on any path (also after a manual Upload or a verified success) still back off.
      const leftover = pendingFailure();
      if (leftover && !outcome.failure) {
        log(`  ↻ ${id}: ${leftover.reason} — backing off before the next listing`);
        outcome = { ...outcome, failure: leftover };
      }
      return outcome;
    } finally {
      monitor.detach();
      controller.update({ currentItemId: null, currentItemTitle: null });
    }
  }

  /**
   * Wait for the human: success signal on the page (they clicked Upload), a decision from the queue UI / terminal
   * (approve, I clicked, skip, stop), the tab closing, or the confirmation timeout. Challenges shown meanwhile are
   * reported in the status (the human is already at the browser).
   */
  private async awaitHuman(
    plan: ListingPlan,
    page: Page,
    controller: ListingRunController,
    config: PacingConfig,
    canApprove: boolean,
    hooks: { observe: (probe: PageProbe) => void; challengeCleared: () => void },
  ): Promise<{ decision: ListingDecision | "detected" | "closed" | "timeout" | "left"; proof: string | null }> {
    const det = config.detection;
    const local = new AbortController();
    const timeoutMs = config.confirmTimeoutMin * 60_000;
    controller.update({
      state: "awaiting-confirm",
      message: `Filled "${plan.fields.title}". Review it in the browser and click Upload yourself${canApprove ? ", or approve it here" : ""}. Nothing is submitted without you.`,
      nextActionAt: new Date(Date.now() + timeoutMs).toISOString(),
      waitReason: "waiting for your confirmation",
    });
    const watcher = (async () => {
      const deadline = Date.now() + timeoutMs;
      let shown: string | null = null;
      let leftSince: number | null = null;
      while (!local.signal.aborted) {
        if (page.isClosed()) return { decision: "closed" as const, proof: null };
        const proof = await detectListingSuccess(page, plan.url, det);
        if (proof) return { decision: "detected" as const, proof };
        const probe = await probePage(page, det, [plan.fields.title, plan.fields.description]);
        const ch = probe.challenge;
        if (!ch) hooks.observe(probe);
        // Left the form for an unrecognised page (not a challenge): Upload may have been clicked → never "skipped".
        if (!ch && !onForm(page) && !sameUrl(page.url(), plan.url)) {
          leftSince ??= Date.now();
          if (Date.now() - leftSince >= 5000) return { decision: "left" as const, proof: page.url() };
        } else leftSince = null;
        if ((ch?.evidence ?? null) !== shown) {
          if (shown && !ch) hooks.challengeCleared(); // the challenge's own error responses are not failures
          shown = ch?.evidence ?? null;
          controller.update({ handover: ch ? { kind: ch.kind, evidence: ch.evidence } : null, message: ch ? `A ${ch.kind} page is showing (${ch.evidence}): handle it yourself in the browser. video-2-vinted never solves or bypasses it.` : `Filled "${plan.fields.title}". Review it and click Upload yourself.` });
        }
        if (Date.now() >= deadline) return { decision: "timeout" as const, proof: null };
        await abortableSleep(POLL_MS, local.signal).catch(() => undefined);
      }
      return null;
    })();
    const human = controller.requestDecision({ itemId: plan.itemId, title: plan.fields.title, canApprove }, local.signal).then(
      (decision) => ({ decision, proof: null }),
      () => null,
    );
    const stopped = new Promise<null>((resolve) => {
      if (controller.stopped) resolve(null);
      controller.signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    try {
      const first = await Promise.race([watcher, human, stopped]);
      if (!first || controller.stopped) throw new RunStoppedError(stopReasonOf(controller.signal));
      return first;
    } finally {
      local.abort();
      await watcher.catch(() => undefined);
      controller.update({ nextActionAt: null, waitReason: null, handover: null });
    }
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
