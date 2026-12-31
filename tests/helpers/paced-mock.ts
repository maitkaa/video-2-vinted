import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { chromium, type BrowserContext } from "playwright-core";
import { ListingRunController, VintedPlaywrightLister, abortableSleep, detectBrowser, mockVintedFormHtml, resolvePacingConfig, type PacingClock } from "../../src/listers/index.js";
import type { PacingState } from "../../src/types/index.js";

/*
 * Harness for paced-listing tests: the existing local MOCK form (fixture-form.ts, not Vinted's markup) served from
 * 127.0.0.1 with switchable scenarios, plus a headless-Chrome launcher. A fake "third-party tracker" is answered by
 * Playwright routing, so nothing ever reaches the network, let alone Vinted.
 */

export const browserPath = detectBrowser();

/** Real time for page polling, but pacing waits (steps, gaps, backoff) capped at a few ms: keeps tests fast. */
export const fastClock: PacingClock = { now: () => Date.now(), sleep: (ms, signal) => abortableSleep(Math.min(ms, 5), signal), random: Math.random };

export interface Scenario {
  captcha: boolean;
  /** The form's own XHR gets HTTP 429 (first party). */
  rateLimitFetch: boolean;
  /** A "Too many requests" banner on the page. */
  rateLimitBanner: boolean;
  /** A third-party tracker answers 403 (must be ignored). */
  thirdParty403: boolean;
  /** Upload navigates away (to `uploadTo`, default: a new item page = the success signal). */
  uploadNavigates: boolean;
  /** Mirror the description into visible text (like a preview): its words must not trigger detection. */
  previewDescription: boolean;
  uploadTo: string | null;
  /** Delay (ms) between the Upload click and the navigation. */
  uploadDelayMs: number;
  /** Upload click also triggers: a first-party 429 XHR, and/or a "Too many requests" banner. */
  uploadRateLimit: "none" | "xhr" | "banner";
  /** Show a CAPTCHA once the given field receives input (i.e. mid-fill). */
  captchaOnInput: "title" | "description" | null;
  /** Remove a form row (e.g. "#p" = price) so the filler reports a missing field. */
  removeRow: string | null;
}
export const DEFAULT_SCENARIO: Scenario = {
  captcha: false,
  rateLimitFetch: false,
  rateLimitBanner: false,
  thirdParty403: false,
  uploadNavigates: true,
  previewDescription: false,
  uploadTo: null,
  uploadDelayMs: 0,
  uploadRateLimit: "none",
  captchaOnInput: null,
  removeRow: null,
};

function formHtml(s: Scenario): string {
  return mockVintedFormHtml({ captcha: s.captcha }).replace(
    "</body>",
    `<script>
  const S = ${JSON.stringify(s)};
  if (S.rateLimitFetch) fetch("/api/drafts", { method: "POST" }).catch(() => {});
  if (S.thirdParty403) fetch("http://tracker.example/px", { mode: "no-cors" }).catch(() => {});
  if (S.rateLimitBanner) { const b = document.createElement("div"); b.setAttribute("role", "alert"); b.textContent = "Too many requests. Please try again later."; document.body.prepend(b); }
  if (S.previewDescription) { const p = document.createElement("div"); p.id = "preview"; document.body.appendChild(p); setInterval(() => (p.textContent = document.getElementById("d").value), 50); }
  if (S.removeRow) document.querySelector(S.removeRow)?.closest(".row")?.remove();
  if (S.captchaOnInput) document.getElementById(S.captchaOnInput === "title" ? "t" : "d").addEventListener("input", () => {
    if (document.getElementById("captcha-box")) return;
    const c = document.createElement("div"); c.className = "captcha"; c.id = "captcha-box"; c.textContent = "Please verify you are human (fake CAPTCHA)"; document.body.prepend(c);
  });
  document.getElementById("publish").addEventListener("click", () => {
    if (S.uploadRateLimit === "xhr") fetch("/api/drafts", { method: "POST" }).catch(() => {});
    if (S.uploadRateLimit === "banner") { const b = document.createElement("div"); b.setAttribute("role", "alert"); b.textContent = "Too many requests. Please try again later."; document.body.prepend(b); }
    if (S.uploadNavigates) setTimeout(() => (location.href = S.uploadTo || "/items/" + (1000 + Math.floor(Math.random() * 9000)) + "-listed"), S.uploadDelayMs);
  });
</script></body>`,
  );
}

export interface PacedMock {
  base: string;
  scenario: Scenario;
  /** GETs of a "new item" success page. */
  successHits: number;
  launches: number;
  lastContext: BrowserContext | null;
  /** Assisted lister against the mock (fast clock, default pacing) — override anything via `opts`. */
  lister(opts?: Partial<ConstructorParameters<typeof VintedPlaywrightLister>[0]>): VintedPlaywrightLister;
  /** Record the controller's state transitions. */
  states(c: ListingRunController): PacingState[];
}

/** Register the mock server + per-test reset (call inside a `describe`). `dir()` = the test's temp dir. */
export function usePacedMock(dir: () => string): PacedMock {
  let server: Server;
  const h: PacedMock = {
    base: "",
    scenario: { ...DEFAULT_SCENARIO },
    successHits: 0,
    launches: 0,
    lastContext: null,
    lister: (opts = {}) =>
      new VintedPlaywrightLister({ mode: "assisted", domain: h.base, profileDir: path.join(dir(), "p"), launch, clock: fastClock, pacing: resolvePacingConfig({}), ...opts }),
    states: (c) => {
      const seen: PacingState[] = [];
      c.on("status", (s) => (seen.at(-1) !== s.state ? seen.push(s.state) : undefined));
      return seen;
    },
  };
  const launch = async ({ profileDir }: { profileDir: string }) => {
    h.launches++;
    const ctx = await chromium.launchPersistentContext(path.join(dir(), "profile", path.basename(profileDir)), { executablePath: browserPath!, headless: true });
    // Fake third party, answered locally by Playwright (never reaches the network).
    await ctx.route("http://tracker.example/**", (r) => r.fulfill({ status: 403, body: "forbidden" }));
    h.lastContext = ctx;
    return ctx;
  };

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.url === "/api/drafts") {
        res.writeHead(429, { "retry-after": "1", "content-type": "application/json" });
        return res.end('{"error":"rate limited"}');
      }
      res.setHeader("content-type", "text/html; charset=utf-8");
      if (/^\/items\/\d+/.test(req.url ?? "")) {
        h.successHits++;
        return res.end("<!doctype html><title>Listed</title><h1>MOCK: your item is listed</h1>");
      }
      if ((req.url ?? "").startsWith("/catalog")) return res.end("<!doctype html><title>Catalog</title><h1>MOCK: catalog (not the listing form)</h1>");
      res.end(formHtml(h.scenario));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    h.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    h.scenario = { ...DEFAULT_SCENARIO };
    h.successHits = 0;
    h.launches = 0;
    h.lastContext = null;
  });
  return h;
}
