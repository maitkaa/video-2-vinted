import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ListingQueue,
  ListingRunController,
  PacingLedger,
  PacingScheduler,
  RunStoppedError,
  abortableSleep,
  acquireListingLock,
  backoffDelayMs,
  classifyChallenge,
  classifyResponse,
  compilePatterns,
  findRateLimitText,
  isFirstPartyHost,
  isSuccessUrl,
  loadPacingConfig,
  localDayKey,
  mergeDeep,
  parseRetryAfter,
  pickDelayMs,
  resolvePacingConfig,
  savePacingConfig,
  stripUserText,
  systemClock,
  type PageSnapshot,
} from "../src/listers/index.js";
import { WorkspaceStore } from "../src/store/store.js";
import { DEFAULT_PACING_CONFIG, type PacingConfig } from "../src/types/index.js";
import { seedSession, tempDir } from "./helpers/seed.js";

const det = DEFAULT_PACING_CONFIG.detection;
const cfg = (patch: unknown = {}): PacingConfig => resolvePacingConfig(patch);

const FAKED = ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] as const;

/** Let pending promise / fs callbacks run (real setImmediate) until `cond` holds, without advancing fake time. */
const until = async (cond: () => boolean, what = "condition") => {
  for (let i = 0; i < 5000 && !cond(); i++) await new Promise<void>((r) => setImmediate(r));
  if (!cond()) throw new Error(`timed out waiting for ${what}`);
};
const untilState = (c: ListingRunController, state: string) => until(() => c.status().state === state, `state ${state}`);

describe("defaults & config", () => {
  it("has the documented defaults", () => {
    expect(DEFAULT_PACING_CONFIG).toMatchObject({
      stepDelaySec: { min: 0.6, max: 2.5 },
      listingGapSec: { min: 60, max: 180 },
      sessionCap: 20,
      dailyCap: 40,
      confirmTimeoutMin: 30,
      handoverTimeoutMin: 30,
      backoff: { baseSec: 60, factor: 2, maxSec: 900, jitter: 0.3, maxConsecutiveFailures: 3 },
    });
    expect(det.statusCodes).toEqual([403, 429]);
    expect(det.serverErrors).toBe(true);
  });

  it("layers file ← overrides without resetting other fields, and validates", async () => {
    const dir = await tempDir("v2v-pacing-cfg-");
    expect(await loadPacingConfig(dir)).toEqual(DEFAULT_PACING_CONFIG); // no file = defaults
    await savePacingConfig(dir, { dailyCap: 25, backoff: { baseSec: 120 } });
    // Only the user's layer is stored (unchanged fields keep following the built-in defaults).
    const saved = JSON.parse(readFileSync(path.join(dir, "pacing.json"), "utf8"));
    expect(saved).toEqual({ dailyCap: 25, backoff: { baseSec: 120 } });
    // Nested partial values keep the sibling default (min only → default max).
    expect((await savePacingConfig(dir, { stepDelaySec: { min: 1 } })).stepDelaySec).toEqual({ min: 1, max: 2.5 });
    await savePacingConfig(dir, { stepDelaySec: { min: 0.6 } });
    // A second partial save keeps the first one's values.
    await savePacingConfig(dir, { sessionCap: 5 });
    const loaded = await loadPacingConfig(dir, { stepDelaySec: { min: 1, max: 3 } });
    expect(loaded).toMatchObject({ dailyCap: 25, sessionCap: 5, stepDelaySec: { min: 1, max: 3 }, listingGapSec: { min: 60, max: 180 }, backoff: { baseSec: 120, maxSec: 900 } });
    // Flags win over the file.
    expect((await loadPacingConfig(dir, { dailyCap: 10 })).dailyCap).toBe(10);
    // Invalid values are rejected with a clear error (and never written).
    await expect(savePacingConfig(dir, { stepDelaySec: { min: 3, max: 1 } })).rejects.toThrow(/min must be ≤ max/);
    await expect(savePacingConfig(dir, { listingGapSec: { min: 1, max: 2 } })).rejects.toThrow(/Invalid pacing config/);
    await expect(savePacingConfig(dir, { dailyCap: 0 })).rejects.toThrow(/Invalid pacing config/);
    await expect(savePacingConfig(dir, { bogus: true })).rejects.toThrow(/Invalid pacing config/);
    expect((await loadPacingConfig(dir)).dailyCap).toBe(25);
    // Reset.
    expect(await savePacingConfig(dir, {}, { replace: true })).toEqual(DEFAULT_PACING_CONFIG);
    writeFileSync(path.join(dir, "pacing.json"), "{nope");
    await expect(loadPacingConfig(dir)).rejects.toThrow(/not valid JSON/);
  });

  it("mergeDeep merges objects, replaces arrays and ignores undefined", () => {
    expect(mergeDeep({ a: { b: 1, c: 2 }, l: [1, 2] }, { a: { b: 3 }, l: [9] }, { a: { c: undefined } })).toEqual({ a: { b: 3, c: 2 }, l: [9] });
  });
});

describe("delays & backoff (pure)", () => {
  it("picks step delays uniformly inside the range", () => {
    expect(pickDelayMs({ min: 0.6, max: 2.5 }, () => 0)).toBe(600);
    expect(pickDelayMs({ min: 0.6, max: 2.5 }, () => 0.999999)).toBe(2500);
    for (let i = 0; i < 200; i++) {
      const ms = pickDelayMs(DEFAULT_PACING_CONFIG.stepDelaySec);
      expect(ms).toBeGreaterThanOrEqual(600);
      expect(ms).toBeLessThanOrEqual(2500);
    }
  });

  it("backs off exponentially with bounded jitter and a cap", () => {
    const b = { baseSec: 60, factor: 2, maxSec: 900, jitter: 0.3, maxConsecutiveFailures: 3 };
    const mid = () => 0.5; // no jitter
    expect([1, 2, 3, 4, 5, 6].map((n) => backoffDelayMs(n, b, mid))).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
    expect(backoffDelayMs(1, b, () => 0)).toBe(42_000); // -30 %
    expect(backoffDelayMs(1, b, () => 0.999999)).toBe(78_000); // +30 %
    expect(backoffDelayMs(10, b, () => 0.999999)).toBe(900_000); // never above maxSec
    expect(backoffDelayMs(0, b, mid)).toBe(60_000);
    expect(backoffDelayMs(2, { ...b, jitter: 0 }, Math.random)).toBe(120_000);
  });

  it("parses Retry-After seconds and dates", () => {
    expect(parseRetryAfter("120")).toBe(120_000);
    expect(parseRetryAfter(new Date(Date.UTC(2030, 0, 1, 0, 1)).toUTCString(), Date.UTC(2030, 0, 1))).toBe(60_000);
    expect(parseRetryAfter("soon")).toBe(0);
    expect(parseRetryAfter(null)).toBe(0);
  });
});

describe("scheduler, caps and stop (fake timers)", () => {
  let dir: string;
  beforeEach(async () => {
    // setImmediate stays real so file I/O callbacks (daily ledger) and flush() still run.
    vi.useFakeTimers({ now: new Date(2026, 11, 31, 10, 0, 0), toFake: [...FAKED] });
    dir = await tempDir("v2v-sched-");
  });
  afterEach(() => vi.useRealTimers());

  const setup = (patch: unknown = {}, random = () => 0.5) => {
    const clock = { ...systemClock, random };
    const controller = new ListingRunController({}, clock);
    const scheduler = new PacingScheduler(cfg(patch), new PacingLedger(dir), clock, controller);
    return { controller, scheduler };
  };

  it("abortableSleep resolves after the delay and rejects promptly on abort", async () => {
    let done = false;
    const p = abortableSleep(1000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
    const ac = new AbortController();
    const q = abortableSleep(60_000, ac.signal);
    ac.abort(new RunStoppedError("Stopped by user"));
    await expect(q).rejects.toThrow("Stopped by user");
    await expect(abortableSleep(5, ac.signal)).rejects.toBeInstanceOf(RunStoppedError);
  });

  it("waits a random step delay and shows it in the status", async () => {
    const { controller, scheduler } = setup({}, () => 0); // 0.6 s
    let done = false;
    const p = scheduler.step("before title").then(() => (done = true));
    await vi.advanceTimersByTimeAsync(599);
    expect(done).toBe(false);
    expect(controller.status()).toMatchObject({ state: "running", waitReason: "before title" });
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(controller.status().waitReason).toBeNull();
  });

  it("no gap before the first listing; then a random 60–180 s gap that counts time already spent", async () => {
    const { controller, scheduler } = setup({}, () => 0.5); // gap = 120 s
    expect(await scheduler.beforeListing()).toBeNull(); // immediate
    await scheduler.markListingEnded();
    await vi.advanceTimersByTimeAsync(30_000); // e.g. the human reviewed for 30 s
    let done = false;
    const p = scheduler.beforeListing().then(() => (done = true));
    await untilState(controller, "waiting");
    const st = controller.status();
    expect(st.state).toBe("waiting");
    expect(Date.parse(st.nextActionAt!) - Date.parse(st.now)).toBe(90_000);
    await vi.advanceTimersByTimeAsync(89_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(done).toBe(true);
    expect(controller.status().state).toBe("running");
  });

  it("backs off after failures (honouring Retry-After) and asks to stop after N in a row", async () => {
    const { controller, scheduler } = setup({ backoff: { baseSec: 60, jitter: 0, maxConsecutiveFailures: 3 }, listingGapSec: { min: 10, max: 10 } });
    expect(await scheduler.recordFailure("HTTP 429")).toMatchObject({ stop: false, consecutiveFailures: 1, backoffMs: 60_000 });
    let done = false;
    const p = scheduler.beforeListing().then(() => (done = true));
    await untilState(controller, "backoff");
    expect(controller.status()).toMatchObject({ state: "backoff", consecutiveFailures: 1 });
    expect(controller.status().waitReason).toMatch(/failure 1\/3: HTTP 429/);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect((await scheduler.recordFailure("HTTP 503", 300_000)).backoffMs).toBe(300_000); // Retry-After > backoff (120 s)
    expect(await scheduler.recordFailure("timeout")).toMatchObject({ stop: true, consecutiveFailures: 3, backoffMs: 240_000 });
    scheduler.recordOk();
    expect(scheduler.consecutiveFailures).toBe(0);
    expect(controller.status().consecutiveFailures).toBe(0);
  });

  it("stop interrupts a long wait promptly", async () => {
    const { controller, scheduler } = setup({ listingGapSec: { min: 3000, max: 3000 } });
    await scheduler.markListingEnded();
    const p = scheduler.beforeListing();
    await untilState(controller, "waiting");
    controller.stop("Stopped from the review UI");
    await expect(p).rejects.toBeInstanceOf(RunStoppedError);
    expect(controller.status()).toMatchObject({ state: "stopping", stopReason: "Stopped from the review UI" });
    await expect(scheduler.step()).rejects.toBeInstanceOf(RunStoppedError);
  });

  it("enforces the session cap per run and the persisted daily cap across runs, resetting at local midnight", async () => {
    const a = setup({ sessionCap: 2, dailyCap: 3 });
    expect(await a.scheduler.capReason()).toBeNull();
    await a.scheduler.recordListing();
    await a.scheduler.recordListing();
    expect(await a.scheduler.beforeListing()).toMatch(/Session cap reached: 2\/2/);
    expect(a.controller.status()).toMatchObject({ sessionCount: 2, todayCount: 2 });
    // A new run (new scheduler, same data dir): the session count restarts, the daily count persists.
    const b = setup({ sessionCap: 2, dailyCap: 3 });
    expect(await b.scheduler.capReason()).toBeNull();
    await b.scheduler.recordListing();
    expect(await b.scheduler.capReason()).toMatch(/Daily cap reached: 3\/3/);
    const ledger = JSON.parse(readFileSync(path.join(dir, "pacing-state.json"), "utf8"));
    expect(ledger.days[localDayKey(Date.now())]).toBe(3);
    // Next local day: fresh daily budget.
    vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 1));
    expect(await setup({ dailyCap: 3 }).scheduler.capReason()).toBeNull();
    expect(await new PacingLedger(dir).count(Date.now())).toBe(0);
  });

  it("persists the listing gap and backoff: a restarted run still waits (and can be stopped)", async () => {
    const a = setup({ listingGapSec: { min: 600, max: 600 } });
    await a.scheduler.markListingEnded();
    // "Stop" + new run 100 s later: new scheduler / controller, same data dir.
    await vi.advanceTimersByTimeAsync(100_000);
    const b = setup({ listingGapSec: { min: 600, max: 600 } });
    let done = false;
    const p = b.scheduler.beforeListing().then(() => (done = true));
    await untilState(b.controller, "waiting");
    expect(Date.parse(b.controller.status().nextActionAt!) - Date.now()).toBe(500_000);
    await vi.advanceTimersByTimeAsync(499_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await p;
    // A backoff persisted by a rate-limited run is honoured by the next run, labelled as backoff, and is stoppable.
    await b.scheduler.recordFailure("HTTP 429", 120_000);
    const c = setup();
    const q = c.scheduler.beforeListing();
    await untilState(c.controller, "backoff");
    expect(c.controller.status().waitReason).toMatch(/HTTP 429/);
    c.controller.stop("Stopped from the review UI");
    await expect(q).rejects.toBeInstanceOf(RunStoppedError);
  });

  it("never shortens Retry-After: beyond backoff.maxSec the full wait is persisted and the run stops", async () => {
    const { scheduler } = setup({ backoff: { baseSec: 60, maxSec: 300, jitter: 0 } });
    const f = await scheduler.recordFailure("HTTP 429", 3_600_000);
    expect(f).toMatchObject({ stop: true, retryAfterExceeded: true, backoffMs: 3_600_000, consecutiveFailures: 1 });
    expect(await new PacingLedger(dir).nextAllowed()).toMatchObject({ backoffUntil: Date.now() + 3_600_000 });
    // Within maxSec: honoured exactly, no stop.
    const g = await setup({ backoff: { baseSec: 10, maxSec: 300, jitter: 0 } }).scheduler.recordFailure("HTTP 429", 250_000);
    expect(g).toMatchObject({ stop: false, retryAfterExceeded: false, backoffMs: 250_000 });
    // A later, shorter backoff never lowers the persisted one.
    expect((await new PacingLedger(dir).nextAllowed()).backoffUntil).toBe(Date.now() + 3_600_000);
  });

  it("fails closed on a corrupt or unreadable ledger (only a missing file starts fresh)", async () => {
    const ledger = new PacingLedger(dir);
    expect(await ledger.count(Date.now())).toBe(0); // ENOENT
    writeFileSync(ledger.file, "{corrupt");
    await expect(ledger.count(Date.now())).rejects.toThrow(/corrupt/);
    await expect(setup().scheduler.capReason()).rejects.toThrow(/corrupt/);
    writeFileSync(ledger.file, JSON.stringify({ version: 1, days: { x: -1 } }));
    await expect(ledger.increment(Date.now())).rejects.toThrow(/corrupt/);
    expect(readFileSync(ledger.file, "utf8")).toContain("-1"); // never overwritten
    // Old files without the `next` block keep working.
    writeFileSync(ledger.file, JSON.stringify({ version: 1, days: { [localDayKey(Date.now())]: 4 } }));
    expect(await ledger.count(Date.now())).toBe(4);
    expect(await ledger.nextAllowed()).toEqual({ gapUntil: 0, backoffUntil: 0, backoffReason: "" });
  });
});

describe("run controller hand-offs", () => {
  it("handover pauses until resume; decisions reach the waiting item; stop rejects both", async () => {
    const c = new ListingRunController();
    const events: string[] = [];
    c.on("handover", (r) => events.push(`handover:${r.kind}`));
    c.on("decision", (r) => events.push(`decision:${r.itemId}`));
    expect(c.resume()).toBe(false);
    const h = c.handover({ kind: "captcha", evidence: "iframe", itemId: "it-0" }, 60_000);
    expect(c.status()).toMatchObject({ state: "handover", handover: { kind: "captcha" } });
    expect(c.status().message).toMatch(/never solves or bypasses/);
    expect(c.waitingForHandover).toBe(true);
    expect(c.resume()).toBe(true);
    await h;
    expect(c.status().handover).toBeNull();

    const ac = new AbortController();
    const d = c.requestDecision({ itemId: "it-0", title: "T", canApprove: true }, ac.signal);
    expect(c.awaitingDecisionFor).toBe("it-0");
    expect(c.decide("it-9", "approve")).toBe(false);
    expect(c.decide("it-0", "approve")).toBe(true);
    expect(await d).toBe("approve");
    expect(c.awaitingDecisionFor).toBeNull();

    // An outer abort (e.g. the page showed success first) cancels the question.
    const ac2 = new AbortController();
    const d2 = c.requestDecision({ itemId: "it-1", title: "T", canApprove: true }, ac2.signal);
    ac2.abort();
    await expect(d2).rejects.toBeInstanceOf(RunStoppedError);

    const h2 = c.handover({ kind: "login", evidence: "x", itemId: null }, 60_000);
    const d3 = c.requestDecision({ itemId: "it-2", title: "T", canApprove: false }, new AbortController().signal);
    c.stop("Stopped by user");
    await expect(h2).rejects.toThrow("Stopped by user");
    await expect(d3).rejects.toThrow("Stopped by user");
    expect(events).toEqual(["handover:captcha", "decision:it-0", "decision:it-1", "handover:login", "decision:it-2"]);
    expect(c.stop()).toBe(false); // idempotent
  });

  it("an unconfirmed handover stops the run after the timeout", async () => {
    vi.useFakeTimers({ toFake: [...FAKED] });
    try {
      const c = new ListingRunController();
      const h = c.handover({ kind: "verification", evidence: "/verify", itemId: null }, 30 * 60_000);
      const caught = h.catch((e: Error) => e);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(((await caught) as Error).message).toMatch(/not confirmed within 30 min/);
      expect(c.stopped).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("persistent queue & listing lock", () => {
  let store: WorkspaceStore;
  const SID = "s-test-0001";
  beforeEach(async () => {
    store = new WorkspaceStore(path.join(await tempDir("v2v-queue-"), "data"));
    await seedSession(store, { itemCount: 3, withDrafts: true });
  });

  it("starts empty for existing sessions and persists every transition", async () => {
    const q = await ListingQueue.load(store, SID);
    expect(q.entries()).toEqual([]);
    expect(existsSync(ListingQueue.fileFor(store, SID))).toBe(false); // nothing written until something happens
    await q.set("it-0", "filling", { attempts: 1 });
    await q.set("it-0", "awaiting-confirm");
    await q.set("it-0", "listed", { listedUrl: "https://example.test/items/1" });
    await q.set("it-1", "failed", { note: "HTTP 429" });
    const again = await ListingQueue.load(store, SID);
    expect(again.get("it-0")).toMatchObject({ state: "listed", attempts: 1, listedUrl: "https://example.test/items/1" });
    expect(again.get("it-0")!.history.map((h) => h.state)).toEqual(["filling", "awaiting-confirm", "listed"]);
    expect(again.get("it-1")).toMatchObject({ state: "failed", note: "HTTP 429" });
  });

  it("recovers in-flight entries as uncertain (never re-listed) and lets the user resolve them", async () => {
    const q = await ListingQueue.load(store, SID);
    await q.set("it-0", "submitting", { submitIntentAt: new Date().toISOString() });
    await q.set("it-1", "awaiting-confirm");
    await q.set("it-2", "failed");
    const after = await ListingQueue.load(store, SID); // "restart"
    expect((await after.recover()).sort()).toEqual(["it-0", "it-1"]);
    expect(after.get("it-0")!.state).toBe("uncertain");
    expect(after.get("it-0")!.note).toMatch(/intent to submit/);
    expect(after.get("it-1")!.state).toBe("uncertain");
    expect(after.get("it-2")!.state).toBe("failed");
    expect((await ListingQueue.load(store, SID)).get("it-0")!.state).toBe("uncertain"); // persisted
    await after.resolve("it-0", "listed");
    await after.resolve("it-1", "not-listed");
    expect(after.get("it-0")).toMatchObject({ state: "listed", note: "Marked listed by the user" });
    expect(after.get("it-1")).toMatchObject({ state: "pending", submitIntentAt: null });
    await after.set("it-2", "filling");
    await expect(after.resolve("it-2", "listed")).rejects.toThrow(/being processed/);
  });

  it("refuses to drop an unreadable queue", async () => {
    await mkdir(store.sessionDir(SID), { recursive: true });
    writeFileSync(ListingQueue.fileFor(store, SID), "{ broken");
    await expect(ListingQueue.load(store, SID)).rejects.toThrow(/unreadable/);
    // Read errors other than "missing" (here: a directory in its place) fail closed too.
    const file = ListingQueue.fileFor(store, SID);
    rmSync(file);
    mkdirSync(file);
    await expect(ListingQueue.load(store, SID)).rejects.toThrow(/cannot be read/);
  });

  it("allows one listing run per workspace; stale locks of dead processes are taken over", async () => {
    const lock = await acquireListingLock(store.dataDir, SID);
    await expect(acquireListingLock(store.dataDir, SID)).rejects.toThrow(/Another listing run is active/);
    await lock.release();
    const again = await acquireListingLock(store.dataDir, SID);
    await again.release();
    expect(existsSync(lock.file)).toBe(false);
    // Lock left behind by a crashed process (pid that doesn't exist) on this host.
    writeFileSync(lock.file, JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), startedAt: "2026-01-01T00:00:00Z", sessionId: SID, token: "x" }));
    const taken = await acquireListingLock(store.dataDir, SID);
    await taken.release();
    // A lock from another machine is never taken over automatically.
    writeFileSync(lock.file, JSON.stringify({ pid: 1, host: "some-other-host", startedAt: "2026-01-01T00:00:00Z", sessionId: SID, token: "y" }));
    await expect(acquireListingLock(store.dataDir, SID)).rejects.toThrow(/some-other-host/);
  });
});

describe("detection heuristics", () => {
  const page = "https://www.vinted.lt/items/new";
  const resp = (url: string, status: number, resourceType = "fetch") => classifyResponse({ url, status, resourceType, pageUrl: page }, det);

  it("flags first-party 429 / 403 / 5xx document, XHR and fetch responses", () => {
    expect(resp("https://www.vinted.lt/api/v2/items", 429)).toMatchObject({ kind: "rate-limit", status: 429 });
    expect(resp("https://www.vinted.lt/items/new", 403, "document")).toMatchObject({ kind: "forbidden" });
    expect(resp("https://images1.vinted.net/upload", 503, "xhr")).toMatchObject({ kind: "server-error" });
    expect(resp("https://api.vinted.lt/x", 500)).toMatchObject({ kind: "server-error" });
    expect(classifyResponse({ url: "https://www.vinted.lt/api", status: 429, resourceType: "fetch", pageUrl: page, retryAfter: "30" }, det)!.retryAfterMs).toBe(30_000);
  });

  it("ignores third-party trackers, harmless first-party telemetry, static assets and OK responses", () => {
    expect(resp("https://www.google-analytics.com/g/collect", 403)).toBeNull();
    expect(resp("https://connect.facebook.net/tr", 429)).toBeNull();
    expect(resp("https://securepubads.g.doubleclick.net/x", 500)).toBeNull();
    expect(resp("https://www.vinted.lt/relay/events", 429)).toBeNull();
    expect(resp("https://www.vinted.lt/web/api/analytics/track", 403)).toBeNull();
    expect(resp("https://www.vinted.lt/logo.png", 403, "image")).toBeNull();
    expect(resp("https://www.vinted.lt/app.js", 500, "script")).toBeNull();
    expect(resp("https://www.vinted.lt/api/v2/items", 200)).toBeNull();
    expect(resp("https://www.vinted.lt/api/v2/items", 404)).toBeNull();
    expect(classifyResponse({ url: "https://www.vinted.lt/api", status: 429, resourceType: "fetch", pageUrl: page }, { ...det, responses: false })).toBeNull();
    expect(classifyResponse({ url: "https://www.vinted.lt/api", status: 502, resourceType: "fetch", pageUrl: page }, { ...det, serverErrors: false })).toBeNull();
  });

  it("first-party hosts: same site, subdomains, configured parts", () => {
    expect(isFirstPartyHost("127.0.0.1", "http://127.0.0.1:5000/items/new", det)).toBe(true);
    expect(isFirstPartyHost("localhost", "http://127.0.0.1:5000/items/new", det)).toBe(false);
    expect(isFirstPartyHost("cdn.shop.example", "https://shop.example/x", { firstPartyHosts: [] })).toBe(true);
    expect(isFirstPartyHost("evilvinted.com", "https://www.vinted.lt/", { firstPartyHosts: [] })).toBe(false);
  });

  it("finds rate-limit messages but never in the user's own listing text", () => {
    const description = "Bought in a shop whose site said 'Too many requests' all day.\nTry again later? No: works perfectly.";
    expect(findRateLimitText("Error: Too many requests. Please slow down.", det)).toBe("too many requests");
    expect(findRateLimitText("Zu viele Anfragen – bitte warte.", det)).toBe("zu viele anfragen");
    expect(findRateLimitText(`Preview\nCool jacket\n${description}\nPrice 10 €`, det, ["Cool jacket", description])).toBeNull();
    expect(findRateLimitText(`${description}\nToo many requests`, det, [description])).toBe("too many requests");
    expect(stripUserText("Hello  World\nfoo", ["world"])).toBe("hello   foo");
    expect(stripUserText("a b", ["b"])).toBe("a b"); // fragments < 3 chars are never stripped
    expect(findRateLimitText("Everything is fine", det)).toBeNull();
  });

  const snap = (p: Partial<PageSnapshot>): PageSnapshot => ({ url: page, frameUrls: [page], captchaSelectors: [], loginControlVisible: false, text: "Sell an item", ...p });

  it("classifies CAPTCHA, challenge iframes, verification / 2FA and login pages", () => {
    expect(classifyChallenge(snap({}), det)).toBeNull();
    expect(classifyChallenge(snap({ captchaSelectors: ['[id*="captcha" i]'] }), det)).toMatchObject({ kind: "captcha" });
    expect(classifyChallenge(snap({ frameUrls: [page, "https://geo.captcha-delivery.com/captcha/?x=1"] }), det)).toMatchObject({ kind: "captcha" });
    expect(classifyChallenge(snap({ frameUrls: [page, "https://challenges.cloudflare.com/cdn-cgi/x"] }), det)).toMatchObject({ kind: "captcha" });
    expect(classifyChallenge(snap({ frameUrls: [page, "https://www.youtube.com/embed/x"] }), det)).toBeNull();
    expect(classifyChallenge(snap({ url: "https://www.vinted.lt/member/verification/phone" }), det)).toMatchObject({ kind: "verification" });
    expect(classifyChallenge(snap({ url: "https://www.vinted.lt/two-factor/auth" }), det)).toMatchObject({ kind: "verification" });
    expect(classifyChallenge(snap({ url: "https://www.vinted.lt/member/login?ref=/items/new" }), det)).toMatchObject({ kind: "login" });
    expect(classifyChallenge(snap({ text: "Enter the code we sent to your phone" }), det)).toMatchObject({ kind: "verification" });
    expect(classifyChallenge(snap({ text: "Please verify you are human" }), det)).toMatchObject({ kind: "captcha" });
    expect(classifyChallenge(snap({ loginControlVisible: true }), det)).toMatchObject({ kind: "login" });
    // The user's own description never triggers a handover.
    const desc = "Two-factor zipper, I'm not a robot costume";
    expect(classifyChallenge(snap({ text: `Preview: ${desc}` }), det, [desc])).toBeNull();
    // Configurable.
    expect(classifyChallenge(snap({ text: "Bitte bestätigen" }), { ...det, verificationTexts: ["bitte best[aä]tigen"] })).toMatchObject({ kind: "captcha" });
  });

  it("recognises a created listing only after leaving the form", () => {
    expect(isSuccessUrl("https://www.vinted.lt/items/123456-cool-jacket", page, det)).toBe(true);
    expect(isSuccessUrl("https://www.vinted.lt/items/new", page, det)).toBe(false);
    expect(isSuccessUrl("https://www.vinted.lt/items/new?ref=x", page, det)).toBe(false);
    expect(isSuccessUrl("https://www.vinted.lt/member/login", page, det)).toBe(false);
    expect(isSuccessUrl("https://www.vinted.lt/catalog", page, det)).toBe(false);
  });

  it("compiles invalid patterns literally instead of throwing", () => {
    expect(compilePatterns(["(unclosed"])[0]!.test("x (unclosed y")).toBe(true);
  });
});
