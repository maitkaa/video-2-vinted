import type { Page, Response } from "playwright-core";
import type { DetectionConfig, HandoverKind } from "../types/index.js";
import { LOGIN_HINTS } from "./selectors.js";

/*
 * Heuristic detection of rate limiting, CAPTCHA / verification / login pages and successful listings.
 * Everything here only OBSERVES the page; results are used to back off or to stop and hand over to the human.
 * Nothing interacts with, solves or hides from a challenge.
 */

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Compile case-insensitive patterns; an invalid regex source is matched literally instead of throwing. */
export function compilePatterns(patterns: readonly string[]): RegExp[] {
  return patterns.map((p) => {
    try {
      return new RegExp(p, "iu");
    } catch {
      return new RegExp(escapeRe(p), "iu");
    }
  });
}

const firstMatch = (res: readonly RegExp[], text: string): RegExp | null => res.find((re) => re.test(text)) ?? null;

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * First party = the listing page's own site (same host, or a subdomain of it without `www.`) or a host containing
 * one of `firstPartyHosts` (default "vinted."). Ads / analytics / CDNs of third parties never trigger backoff.
 */
export function isFirstPartyHost(host: string, pageUrl: string, cfg: Pick<DetectionConfig, "firstPartyHosts">): boolean {
  const h = host.toLowerCase();
  const page = hostOf(pageUrl);
  if (page) {
    const base = page.replace(/^www\./, "");
    if (h === page || h === base || h.endsWith(`.${base}`)) return true;
  }
  return cfg.firstPartyHosts.some((part) => h.includes(part.toLowerCase()));
}

export type ResponseSignalKind = "rate-limit" | "forbidden" | "server-error" | "status";

export interface ResponseSignal {
  kind: ResponseSignalKind;
  status: number;
  url: string;
  /** From a Retry-After header, if any. */
  retryAfterMs: number;
}

export interface ResponseInfo {
  url: string;
  status: number;
  /** Playwright resource type: document, xhr, fetch, script, image, … */
  resourceType: string;
  pageUrl: string;
  retryAfter?: string | null;
}

/** Parse Retry-After (seconds or HTTP date) into ms (0 if absent / unparsable). */
export function parseRetryAfter(value: string | null | undefined, nowMs = Date.now()): number {
  if (!value) return 0;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - nowMs) : 0;
}

const WATCHED_RESOURCE_TYPES = new Set(["document", "xhr", "fetch"]);

/** Classify one HTTP response: a back-off signal for first-party document / XHR / fetch errors, else null. */
export function classifyResponse(r: ResponseInfo, cfg: DetectionConfig): ResponseSignal | null {
  if (!cfg.responses) return null;
  const watched = cfg.statusCodes.includes(r.status) || (cfg.serverErrors && r.status >= 500 && r.status <= 599);
  if (!watched) return null;
  if (!WATCHED_RESOURCE_TYPES.has(r.resourceType)) return null;
  const host = hostOf(r.url);
  if (!host || !isFirstPartyHost(host, r.pageUrl, cfg)) return null;
  if (firstMatch(compilePatterns(cfg.ignoreUrlPatterns), r.url)) return null;
  const kind: ResponseSignalKind = r.status === 429 ? "rate-limit" : r.status === 403 ? "forbidden" : r.status >= 500 ? "server-error" : "status";
  return { kind, status: r.status, url: r.url, retryAfterMs: parseRetryAfter(r.retryAfter) };
}

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Remove the user's own listing text (title, description, …) from page text before matching, so a description
 * such as "bought it because the shop said 'too many requests' …" never looks like a Vinted rate-limit message.
 */
export function stripUserText(text: string, userTexts: readonly string[]): string {
  let out = norm(text);
  const parts = userTexts
    .flatMap((t) => [norm(t), ...t.split(/\n+/).map(norm)])
    .filter((t) => t.length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const p of parts) out = out.split(p).join(" ");
  return out;
}

/** A rate-limit / "too many requests" message in the page text (outside the user's own text), or null. */
export function findRateLimitText(pageText: string, cfg: Pick<DetectionConfig, "rateLimitTexts">, userTexts: readonly string[] = []): string | null {
  const text = stripUserText(pageText, userTexts);
  const re = firstMatch(compilePatterns(cfg.rateLimitTexts), text);
  return re ? (text.match(re)?.[0] ?? re.source) : null;
}

export interface ChallengeSignal {
  kind: HandoverKind;
  evidence: string;
}

export interface PageSnapshot {
  url: string;
  /** URLs of all frames (challenge iframes). */
  frameUrls: readonly string[];
  /** CAPTCHA selectors that matched a visible element. */
  captchaSelectors: readonly string[];
  /** A visible "log in" control (logged-out header). */
  loginControlVisible: boolean;
  /** Visible text of the page (body.innerText; form-control values are not part of it). */
  text: string;
}

/** Decide whether the human must take over: CAPTCHA, verification / 2FA, or login. Pure (unit-tested). */
export function classifyChallenge(s: PageSnapshot, cfg: DetectionConfig, userTexts: readonly string[] = []): ChallengeSignal | null {
  if (s.captchaSelectors.length) return { kind: "captcha", evidence: `CAPTCHA element ${s.captchaSelectors[0]}` };
  const frameRes = compilePatterns(cfg.challengeFramePatterns);
  for (const f of s.frameUrls) {
    if (f === s.url || !/^https?:/i.test(f)) continue;
    const re = firstMatch(frameRes, f);
    if (re) return { kind: "captcha", evidence: `challenge iframe ${f.slice(0, 120)}` };
  }
  let path = s.url;
  try {
    const u = new URL(s.url);
    path = `${u.pathname}${u.search}`;
  } catch {
    // keep raw
  }
  const ver = firstMatch(compilePatterns(cfg.verificationUrlPatterns), path);
  if (ver) return { kind: "verification", evidence: `verification URL ${path.slice(0, 120)}` };
  const login = firstMatch(compilePatterns(cfg.loginUrlPatterns), path);
  if (login) return { kind: "login", evidence: `login URL ${path.slice(0, 120)}` };
  const text = stripUserText(s.text, userTexts);
  const verText = firstMatch(compilePatterns(cfg.verificationTexts), text);
  if (verText) return { kind: /code|factor|2-step/i.test(verText.source) ? "verification" : "captcha", evidence: `page text "${text.match(verText)?.[0] ?? verText.source}"` };
  if (s.loginControlVisible) return { kind: "login", evidence: "logged-out header (log in button visible)" };
  return null;
}

/** True if `url` proves a created listing: left the form URL and matches a success pattern. */
export function isSuccessUrl(url: string, formUrl: string, cfg: Pick<DetectionConfig, "successUrlPatterns">): boolean {
  const strip = (u: string) => u.replace(/[?#].*$/, "").replace(/\/+$/, "");
  if (strip(url) === strip(formUrl) || /\/items\/new\b/i.test(url)) return false;
  let path = url;
  try {
    path = new URL(url).pathname;
  } catch {
    // keep raw
  }
  return !!firstMatch(compilePatterns(cfg.successUrlPatterns), path);
}

/* ---------- Browser probes (thin wrappers around the pure functions) ---------- */

/** True if ANY element matching `selector` is visible (a hidden first match must not mask a visible challenge). */
export async function anyMatchVisible(page: Page, selector: string, maxMatches = 25): Promise<boolean> {
  const all = page.locator(selector);
  const n = Math.min(await all.count().catch(() => 0), maxMatches);
  for (let i = 0; i < n; i++) if (await all.nth(i).isVisible().catch(() => false)) return true;
  return false;
}

export async function snapshotPage(page: Page, cfg: DetectionConfig): Promise<PageSnapshot> {
  const captchaSelectors: string[] = [];
  for (const sel of cfg.captchaSelectors) if (await anyMatchVisible(page, sel)) captchaSelectors.push(sel);
  let loginControlVisible = false;
  for (const sel of LOGIN_HINTS) if (await anyMatchVisible(page, sel)) loginControlVisible = true;
  const text = await page
    .evaluate(() => (globalThis as unknown as { document?: { body?: { innerText?: string } } }).document?.body?.innerText ?? "")
    .catch(() => "");
  return { url: page.url(), frameUrls: page.frames().map((f) => f.url()), captchaSelectors, loginControlVisible, text: text.slice(0, 50_000) };
}

export interface PageProbe {
  challenge: ChallengeSignal | null;
  rateLimitText: string | null;
}

export async function probePage(page: Page, cfg: DetectionConfig, userTexts: readonly string[] = []): Promise<PageProbe> {
  if (page.isClosed()) return { challenge: null, rateLimitText: null };
  const snap = await snapshotPage(page, cfg);
  return { challenge: classifyChallenge(snap, cfg, userTexts), rateLimitText: findRateLimitText(snap.text, cfg, userTexts) };
}

/** Success = success URL or a visible success selector. */
export async function detectListingSuccess(page: Page, formUrl: string, cfg: DetectionConfig): Promise<string | null> {
  if (page.isClosed()) return null;
  const url = page.url();
  if (isSuccessUrl(url, formUrl, cfg)) return url;
  for (const sel of cfg.successSelectors) if (await anyMatchVisible(page, sel)) return `${url} (${sel})`;
  return null;
}

/** Collects back-off signals from the page's HTTP responses while attached. */
export class ResponseMonitor {
  private signals: ResponseSignal[] = [];
  private readonly onResponse = (res: Response) => {
    try {
      const page = this.page;
      const sig = classifyResponse(
        { url: res.url(), status: res.status(), resourceType: res.request().resourceType(), pageUrl: page.url() === "about:blank" ? this.formUrl : page.url(), retryAfter: res.headers()["retry-after"] ?? null },
        this.cfg,
      );
      if (sig) this.signals.push(sig);
    } catch {
      // ignore responses of closed pages
    }
  };

  constructor(
    private readonly page: Page,
    private readonly cfg: DetectionConfig,
    private readonly formUrl: string,
  ) {
    page.on("response", this.onResponse);
  }

  /** Signals since the last call. */
  take(): ResponseSignal[] {
    const out = this.signals;
    this.signals = [];
    return out;
  }

  detach(): void {
    this.page.off("response", this.onResponse);
  }
}

/**
 * Watch (never block) clicks on the page's publish/upload button, so that if the human clicks Upload and the run is
 * then stopped, errors out or the tab is closed before a success signal, the item is marked `uncertain` instead of
 * being re-listed. Clicks are reported to Node through an exposed binding (remembered even after the page navigates
 * or closes) and re-installed on every navigation via an init script; the in-page flag is a fallback.
 */
export class PublishClickWatch {
  private clickedAt: number | null = null;

  private constructor(private readonly page: Page) {}

  static async install(page: Page, publishPattern: RegExp): Promise<PublishClickWatch> {
    const watch = new PublishClickWatch(page);
    await page
      .exposeBinding("__v2vPublishClicked", () => {
        watch.clickedAt ??= Date.now();
      })
      .catch(() => undefined); // already exposed on a reused page: the in-page flag still works
    await page.addInitScript(publishWatchScript, publishPattern.source).catch(() => undefined);
    await page.evaluate(publishWatchScript, publishPattern.source).catch(() => undefined);
    return watch;
  }

  /** Upload was clicked (or the form submitted) at any point since install. */
  async clicked(): Promise<boolean> {
    if (this.clickedAt !== null) return true;
    return publishClicked(this.page);
  }
}

/** Runs inside the page (serialised by Playwright): must stay self-contained. */
function publishWatchScript(src: string): void {
  const g = globalThis as unknown as {
    __v2vPublishWatch?: boolean;
    __v2vPublishClickedAt?: number;
    __v2vPublishClicked?: () => unknown;
    document?: { addEventListener: (t: string, fn: (e: { target: unknown }) => void, capture: boolean) => void };
  };
  if (g.__v2vPublishWatch || !g.document) return;
  g.__v2vPublishWatch = true;
  const re = new RegExp(src, "i");
  const record = () => {
    g.__v2vPublishClickedAt = Date.now();
    try {
      void g.__v2vPublishClicked?.();
    } catch {
      // binding unavailable: the in-page flag remains
    }
  };
  const mark = (el: unknown) => {
    const e = el as { closest?: (s: string) => { innerText?: string; value?: string; getAttribute: (n: string) => string | null } | null } | null;
    const b = e?.closest?.('button,[role="button"],input[type="submit"]');
    if (!b) return;
    const text = (b.innerText || b.value || b.getAttribute("aria-label") || "").trim();
    if (re.test(text)) record();
  };
  g.document.addEventListener("click", (e) => mark(e.target), true);
  g.document.addEventListener("submit", record, true);
}

/** Backwards-compatible helper: in-page watch only (prefer `PublishClickWatch.install`). */
export async function installPublishClickWatch(page: Page, publishPattern: RegExp): Promise<void> {
  await page.evaluate(publishWatchScript, publishPattern.source).catch(() => undefined);
}

export async function publishClicked(page: Page): Promise<boolean> {
  if (page.isClosed()) return false;
  return page.evaluate(() => typeof (globalThis as { __v2vPublishClickedAt?: number }).__v2vPublishClickedAt === "number").catch(() => false);
}
