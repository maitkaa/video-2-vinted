import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ListingQueue, ListingRunController, VintedPlaywrightLister, acquireListingLock, resolvePacingConfig, runLister } from "../src/listers/index.js";
import type { ListingAdapter } from "../src/listers/types.js";
import { createApp } from "../src/server/app.js";
import { WorkspaceStore } from "../src/store/store.js";
import { applyItemPatch, assertApproved } from "../src/store/operations.js";
import { DEFAULT_SCENARIO, browserPath, fastClock, usePacedMock } from "./helpers/paced-mock.js";
import { seedSession, tempDir } from "./helpers/seed.js";

type Json = any;
const SID = "s-test-0001";
let dir: string;
let store: WorkspaceStore;

async function approve(ids: string[]) {
  await store.update(SID, (s) => {
    for (const id of ids) applyItemPatch(s, id, { status: "approved" });
  });
}

beforeEach(async () => {
  dir = await tempDir("v2v-safe-");
  store = new WorkspaceStore(path.join(dir, "data"));
  await seedSession(store, { itemCount: 3, withDrafts: true });
});

/* ---------- No browser needed ---------- */

describe("queue protection without a browser", () => {
  const neverLaunch = () => {
    throw new Error("must not launch a browser");
  };

  it("recovers an interrupted submit as uncertain and never processes it again", async () => {
    await approve(["it-0"]);
    const q = await ListingQueue.load(store, SID);
    await q.set("it-0", "submitting", { submitIntentAt: new Date().toISOString() }); // crash right after the intent
    const lister = new VintedPlaywrightLister({ mode: "assisted", domain: "http://127.0.0.1:9", launch: neverLaunch, clock: fastClock });
    const { results, session } = await runLister(store, SID, lister);
    expect(results[0]).toMatchObject({ itemId: "it-0", ok: false, status: "uncertain" });
    expect(session.items[0]!.status).toBe("approved");
    expect((await ListingQueue.load(store, SID)).get("it-0")!.state).toBe("uncertain");
  });

  it("refuses a concurrent run on the same workspace", async () => {
    await approve(["it-0"]);
    const lock = await acquireListingLock(store.dataDir, "other-session");
    try {
      const lister = new VintedPlaywrightLister({ mode: "assisted", domain: "http://127.0.0.1:9", launch: neverLaunch, clock: fastClock });
      await expect(runLister(store, SID, lister)).rejects.toThrow(/Another listing run is active/);
    } finally {
      await lock.release();
    }
  });

  it("stops before launching anything when the daily cap is already reached", async () => {
    await approve(["it-0", "it-1"]);
    const lister = new VintedPlaywrightLister({ mode: "draft", domain: "http://127.0.0.1:9", launch: neverLaunch, clock: fastClock, pacing: resolvePacingConfig({ dailyCap: 1 }) });
    const { PacingLedger } = await import("../src/listers/pacing.js");
    await new PacingLedger(store.dataDir).increment(Date.now());
    const { results } = await runLister(store, SID, lister);
    expect(results.map((r) => r.status)).toEqual(["skipped", "skipped"]);
    expect(results[0]!.message).toMatch(/Daily cap reached: 1\/1/);
    expect(lister.controller.status()).toMatchObject({ state: "stopped", todayCount: 1, dailyCap: 1 });
  });
});

/* ---------- Real headless Chrome against the local mock form (helpers/paced-mock.ts) ---------- */

describe.skipIf(!browserPath)("paced listing against the local mock form (headless Chrome, no network)", () => {
  const mock = usePacedMock(() => dir);

  it("stops before Upload; an explicit approval clicks it, the success page is verified, and a re-run never double-lists", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, thirdParty403: true, previewDescription: true };
    await store.update(SID, (s) => void applyItemPatch(s, "it-0", { fields: { description: "Great coat. The old shop site kept saying Too many requests, try again later." } }));
    await approve(["it-0"]);
    const controller = new ListingRunController();
    const seen = mock.states(controller);
    const asked: Array<{ itemId: string; canApprove: boolean; published: unknown; title: string }> = [];
    controller.on("decision", async (r) => {
      const page = mock.lastContext!.pages().at(-1)!;
      asked.push({ itemId: r.itemId, canApprove: r.canApprove, published: await page.evaluate(() => (globalThis as any).__published), title: await page.locator("#t").inputValue() });
      controller.decide(r.itemId, "approve");
    });
    const { results, session } = await runLister(store, SID, mock.lister({ controller }));
    expect(asked).toEqual([{ itemId: "it-0", canApprove: true, published: false, title: "Test item 1" }]);
    expect(results[0]).toMatchObject({ itemId: "it-0", ok: true, status: "submitted_auto" });
    expect(results[0]!.notes.join(" ")).toMatch(/Verified: http:\/\/127\.0\.0\.1:\d+\/items\/\d+-listed/);
    expect(session.items[0]!.status).toBe("listed");
    expect(mock.successHits).toBe(1);
    expect(seen).toEqual(expect.arrayContaining(["starting", "running", "awaiting-confirm", "submitting", "done"]));
    const entry = (await ListingQueue.load(store, SID)).get("it-0")!;
    expect(entry).toMatchObject({ state: "listed", attempts: 1 });
    expect(entry.submitIntentAt).not.toBeNull();
    expect(entry.history.map((h) => h.state)).toEqual(["filling", "filled", "awaiting-confirm", "submitting", "listed"]);
    expect(controller.status()).toMatchObject({ sessionCount: 1, todayCount: 1, consecutiveFailures: 0 });

    // Simulate a crash between the queue write and the session write: the item looks approved again.
    await store.update(SID, (s) => void (s.items[0]!.status = "approved"));
    const again = await runLister(store, SID, mock.lister());
    expect(again.results[0]).toMatchObject({ status: "skipped", message: expect.stringMatching(/Already listed/) });
    expect(again.session.items[0]!.status).toBe("listed"); // reconciled
    expect(mock.successHits).toBe(1);
    expect(mock.launches).toBe(1); // no browser for the second run
  });

  it("backs off on first-party HTTP 429 and stops after N consecutive failures with a clear message", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, rateLimitFetch: true };
    await approve(["it-0", "it-1", "it-2"]);
    const controller = new ListingRunController();
    const seen = mock.states(controller);
    const logs: string[] = [];
    const { results, session } = await runLister(store, SID, mock.lister({ controller, pacing: resolvePacingConfig({ backoff: { maxConsecutiveFailures: 2 } }) }), { log: (m) => logs.push(m) });
    expect(results.map((r) => r.status)).toEqual(["failed", "failed", "skipped"]);
    expect(results[0]!.message).toMatch(/HTTP 429 from http:\/\/127\.0\.0\.1:\d+\/api\/drafts/);
    expect(results[2]!.message).toMatch(/Not processed: Stopped after 2 consecutive failures/);
    expect(controller.status()).toMatchObject({ state: "stopped", consecutiveFailures: 2 });
    expect(controller.status().stopReason).toMatch(/Stopped after 2 consecutive failures \(last: HTTP 429.*\)\. Vinted may be rate limiting/);
    expect(seen).toContain("backoff");
    expect(logs.join("\n")).toMatch(/Backing off ~\d+ s before the next listing \(failure 1\/2\)/);
    const q = await ListingQueue.load(store, SID);
    expect([q.get("it-0")?.state, q.get("it-1")?.state, q.get("it-2")?.state]).toEqual(["failed", "failed", undefined]);
    expect(session.items.map((i) => i.status)).toEqual(["approved", "approved", "approved"]);
    expect(mock.successHits).toBe(0);
  });

  it("treats a 'too many requests' message on the page as a failure", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, rateLimitBanner: true };
    await approve(["it-0"]);
    const { results } = await runLister(store, SID, mock.lister({ pacing: resolvePacingConfig({ backoff: { maxConsecutiveFailures: 1 } }) }));
    expect(results[0]).toMatchObject({ status: "failed" });
    expect(results[0]!.message).toMatch(/rate-limit message on the page: "too many requests"/);
  });

  it("hands over on a CAPTCHA even with auto-submit: nothing is touched until the human confirms", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, captcha: true };
    await approve(["it-0"]);
    const controller = new ListingRunController();
    const handovers: Array<{ kind: string; title: string; captchaShown: boolean; message: string }> = [];
    controller.on("handover", async (r) => {
      const page = mock.lastContext!.pages().at(-1)!;
      handovers.push({ kind: r.kind, message: r.message, title: await page.locator("#t").inputValue(), captchaShown: await page.locator("#captcha-box").isVisible() });
      expect(controller.status().state).toBe("handover");
      // The human solves it in the browser (simulated), then confirms in the UI / terminal.
      await page.locator("#captcha-box").evaluate((el) => (el as unknown as { remove(): void }).remove());
      controller.resume();
    });
    const { results } = await runLister(store, SID, mock.lister({ controller, autoSubmit: true }));
    expect(handovers).toHaveLength(1);
    expect(handovers[0]).toMatchObject({ kind: "captcha", title: "", captchaShown: true });
    expect(handovers[0]!.message).toMatch(/never solves or bypasses/);
    expect(results[0]).toMatchObject({ status: "submitted_auto", ok: true });
    expect(results[0]!.message).toMatch(/--auto-submit/);
    expect(mock.successHits).toBe(1);
  });
});

/* ---------- Review server API ---------- */

describe("review server: pacing status, stop, decisions, settings and queue", () => {
  let app: ReturnType<typeof createApp>;
  let factoryCalls = 0;

  async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: Json }> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "content-type": "application/json" };
    }
    const res = await app.request(url, init);
    return { status: res.status, json: await res.json() };
  }

  /** Fake browser lister driven by the server's run controller: waits for a decision, then a 10 min gap. */
  const factory = (mode: string, _domain: string | undefined, { controller }: { controller: ListingRunController }): ListingAdapter => ({
    name: "fake-paced",
    mode,
    async listItems(_ctx, items) {
      factoryCalls++;
      assertApproved(items);
      controller.update({ state: "running", sessionCap: 20, dailyCap: 40 });
      const decision = await controller.requestDecision({ itemId: items[0]!.id, title: "x", canApprove: true }, new AbortController().signal);
      const first = { itemId: items[0]!.id, adapter: "fake-paced", mode, ok: true, status: decision === "approve" ? ("submitted_auto" as const) : ("skipped" as const), message: decision, notes: [], at: new Date().toISOString() };
      try {
        await controller.wait(600_000, "waiting", "gap before the next listing");
      } catch {
        controller.finish("stopped", "Stopped");
      }
      return [first];
    },
  });

  beforeEach(() => {
    factoryCalls = 0;
    app = createApp({ store, uiDir: null, env: { VIDEO_2_VINTED_PROVIDER: "mock" }, listerFactory: factory });
  });

  it("reports idle status with today's count vs. the caps", async () => {
    const r = await call("GET", "/api/listing/status");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ running: false, status: { state: "idle", todayCount: 0, dailyCap: 40, sessionCap: 20 } });
    expect((await call("POST", "/api/listing/stop")).status).toBe(409);
    expect((await call("POST", "/api/listing/resume")).status).toBe(409);
    expect((await call("POST", "/api/listing/decision", { itemId: "it-0", decision: "approve" })).status).toBe(409);
  });

  it("drives a run: countdown status, approval in the queue UI, stop interrupting the wait", async () => {
    await approve(["it-0"]);
    const start = await call("POST", `/api/sessions/${SID}/list`, { mode: "assisted" });
    expect(start.status).toBe(202);
    const jobId = start.json.job.id;
    let st = await call("GET", "/api/listing/status");
    for (let i = 0; i < 100 && st.json.awaitingDecisionFor !== "it-0"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      st = await call("GET", "/api/listing/status");
    }
    expect(st.json).toMatchObject({ running: true, jobId, awaitingDecisionFor: "it-0" });
    expect((await call("POST", "/api/listing/decision", { itemId: "it-9", decision: "approve" })).status).toBe(409);
    expect((await call("POST", "/api/listing/decision", { itemId: "it-0", decision: "nope" })).status).toBe(400);
    expect((await call("POST", "/api/listing/decision", { itemId: "it-0", decision: "approve" })).status).toBe(200);
    for (let i = 0; i < 100 && st.json.status.state !== "waiting"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      st = await call("GET", "/api/listing/status");
    }
    expect(st.json.status).toMatchObject({ state: "waiting", waitReason: "gap before the next listing" });
    const left = Date.parse(st.json.status.nextActionAt) - Date.parse(st.json.status.now);
    expect(left).toBeGreaterThan(590_000);
    // A second run is refused while this one is active.
    expect((await call("POST", `/api/sessions/${SID}/list`, { mode: "assisted" })).status).toBe(409);
    expect((await call("POST", "/api/listing/stop")).status).toBe(200);
    let job = (await call("GET", `/api/jobs/${jobId}`)).json.job;
    for (let i = 0; i < 100 && job.status === "running"; i++) {
      await new Promise((r) => setTimeout(r, 10));
      job = (await call("GET", `/api/jobs/${jobId}`)).json.job;
    }
    expect(job.status).toBe("done");
    expect(job.pacing).toMatchObject({ state: "stopped", stopReason: "Stopped from the review UI" });
    expect(job.results[0]).toMatchObject({ status: "submitted_auto" });
    expect(factoryCalls).toBe(1);
  });

  it("reads, validates and saves pacing settings", async () => {
    const r = await call("GET", "/api/pacing/config");
    expect(r.json.config).toEqual(r.json.defaults);
    expect(r.json.stored).toEqual({});
    expect(r.json.limits.listingGapSec.floor).toBe(10);
    const put = await call("PUT", "/api/pacing/config", { config: { dailyCap: 12, listingGapSec: { min: 90, max: 240 } } });
    expect(put.status).toBe(200);
    expect(put.json.config).toMatchObject({ dailyCap: 12, sessionCap: 20, listingGapSec: { min: 90, max: 240 } });
    expect((await call("GET", "/api/pacing/config")).json.stored).toMatchObject({ dailyCap: 12 });
    expect((await call("GET", "/api/listing/status")).json.status.dailyCap).toBe(12);
    const bad = await call("PUT", "/api/pacing/config", { config: { stepDelaySec: { min: 0.01, max: 0.02 } } });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe("validation_error");
    const reset = await call("PUT", "/api/pacing/config", { config: {}, replace: true });
    expect(reset.json.config.dailyCap).toBe(40);
  });

  it("shows the queue and lets the user resolve uncertain items", async () => {
    await approve(["it-0", "it-1"]);
    expect((await call("GET", `/api/sessions/${SID}/queue`)).json.queue.entries).toEqual({});
    const q = await ListingQueue.load(store, SID);
    await q.set("it-0", "uncertain", { note: "no success signal" });
    await q.set("it-1", "uncertain", { note: "no success signal" });
    const listed = await call("POST", `/api/sessions/${SID}/queue/it-0/resolve`, { resolution: "listed" });
    expect(listed.status).toBe(200);
    expect(listed.json.entry.state).toBe("listed");
    expect(listed.json.session.items[0].status).toBe("listed");
    const notListed = await call("POST", `/api/sessions/${SID}/queue/it-1/resolve`, { resolution: "not-listed" });
    expect(notListed.json.entry.state).toBe("pending");
    expect(notListed.json.session.items[1].status).toBe("approved");
    expect((await call("POST", `/api/sessions/${SID}/queue/it-1/resolve`, { resolution: "maybe" })).status).toBe(400);
    expect((await call("POST", `/api/sessions/${SID}/queue/it-x/resolve`, { resolution: "listed" })).status).toBe(404);
    // Refused while a listing run holds the lock.
    const lock = await acquireListingLock(store.dataDir, SID);
    try {
      expect((await call("POST", `/api/sessions/${SID}/queue/it-1/resolve`, { resolution: "listed" })).status).toBe(409);
    } finally {
      await lock.release();
    }
  });
});
