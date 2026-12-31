import path from "node:path";
import { chromium } from "playwright-core";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_PACING_CONFIG,
  type PacingStatus,
} from "../src/types/index.js";
import {
  ListingQueue,
  ListingRunController,
  PacingLedger,
  acquireListingLock,
  idlePacingStatus,
  loadQueueForReview,
  probePage,
  resolvePacingConfig,
  runLister,
} from "../src/listers/index.js";
import type { ListingAdapter } from "../src/listers/types.js";
import { createApp } from "../src/server/app.js";
import { WorkspaceStore } from "../src/store/store.js";
import { applyItemPatch, assertApproved } from "../src/store/operations.js";
import { DEFAULT_SCENARIO, browserPath, usePacedMock } from "./helpers/paced-mock.js";
import { seedSession, tempDir } from "./helpers/seed.js";

/* Regression tests for the safe-pacing review findings (local mock form / fake listers only, never Vinted). */

const SID = "s-test-0001";
let dir: string;
let store: WorkspaceStore;

async function approve(ids: string[]) {
  await store.update(SID, (s) => {
    for (const id of ids) applyItemPatch(s, id, { status: "approved" });
  });
}

beforeEach(async () => {
  dir = await tempDir("v2v-review-fix-");
  store = new WorkspaceStore(path.join(dir, "data"));
  await seedSession(store, { itemCount: 3, withDrafts: true });
});

describe.skipIf(!browserPath)("review fixes against the local mock form (headless Chrome, no network)", () => {
  const mock = usePacedMock(() => dir);
  const lastPage = () => mock.lastContext!.pages().at(-1)!;

  it("a manual Upload that triggers HTTP 429 stays listed but the next item backs off", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, uploadRateLimit: "xhr", uploadDelayMs: 400 };
    await approve(["it-0", "it-1"]);
    const controller = new ListingRunController();
    const seen = mock.states(controller);
    let failuresSeen = 0;
    controller.on("status", (s) => (failuresSeen = Math.max(failuresSeen, s.consecutiveFailures)));
    controller.on("decision", () => void lastPage().locator("#publish").click()); // the human clicks Upload
    const { results } = await runLister(store, SID, mock.lister({ controller }));
    expect(results.map((r) => r.status)).toEqual(["submitted_by_user", "submitted_by_user"]);
    expect(failuresSeen).toBeGreaterThanOrEqual(1);
    expect(seen).toContain("backoff"); // the second listing waited for the backoff
    expect((await new PacingLedger(store.dataDir).nextAllowed()).backoffReason).toMatch(/HTTP 429/);
  });

  it("a manual Upload that shows a rate-limit message counts as a failure (uncertain, backoff persisted)", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, uploadNavigates: false, uploadRateLimit: "banner" };
    await approve(["it-0"]);
    const controller = new ListingRunController();
    controller.on("decision", async (r) => {
      await lastPage().locator("#publish").click();
      controller.decide(r.itemId, "clicked");
    });
    const { results } = await runLister(store, SID, mock.lister({ controller, pacing: resolvePacingConfig({ submitVerifySec: 5 }) }));
    expect(results[0]).toMatchObject({ status: "uncertain" });
    expect(controller.status().consecutiveFailures).toBe(1);
    const next = await new PacingLedger(store.dataDir).nextAllowed();
    expect(next.backoffReason).toMatch(/rate-limit message/);
    expect(next.backoffUntil).toBeGreaterThan(Date.now());
  });

  it("closing the tab after a manual Upload click is uncertain (click remembered outside the page), never retried", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, uploadNavigates: false };
    await approve(["it-0"]);
    const controller = new ListingRunController();
    controller.on("decision", async () => {
      await lastPage().locator("#publish").click();
      await lastPage().close();
    });
    const { results } = await runLister(store, SID, mock.lister({ controller }));
    expect(results[0]).toMatchObject({ status: "uncertain" });
    expect(results[0]!.message).toMatch(/Upload was clicked in the browser/);
    expect((await ListingQueue.load(store, SID)).get("it-0")!.state).toBe("uncertain");
    const again = await runLister(store, SID, mock.lister());
    expect(again.results[0]).toMatchObject({ status: "uncertain" });
    expect(mock.successHits).toBe(0);
  });

  it("closing a filled tab without a recorded click is still uncertain (outcome unknown)", async () => {
    await approve(["it-0"]);
    const controller = new ListingRunController();
    controller.on("decision", () => void lastPage().close());
    const { results } = await runLister(store, SID, mock.lister({ controller }));
    expect(results[0]).toMatchObject({ status: "uncertain" });
    expect(results[0]!.message).toMatch(/tab was closed after the form was filled/);
  });

  it("auto-submit never clicks Upload on an incomplete form: it waits for the human instead", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, removeRow: "#p" }; // no price field
    await approve(["it-0"]);
    const controller = new ListingRunController();
    const logs: string[] = [];
    controller.on("log", (m) => logs.push(m));
    let asked = 0;
    controller.on("decision", (r) => {
      asked++;
      controller.decide(r.itemId, "skip");
    });
    const { results } = await runLister(store, SID, mock.lister({ controller, autoSubmit: true }));
    expect(asked).toBe(1);
    expect(results[0]).toMatchObject({ status: "skipped" });
    expect(mock.successHits).toBe(0);
    expect(logs.join("\n")).toMatch(/Auto-submit paused for this listing \(not filled: price\)/);
  });

  it("a CAPTCHA mid-fill that loses the form (user returns to another page) reopens and refills before submitting", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, captchaOnInput: "description" };
    await approve(["it-0"]);
    const controller = new ListingRunController();
    let handovers = 0;
    controller.on("handover", async () => {
      handovers++;
      mock.scenario = { ...DEFAULT_SCENARIO }; // solved: no CAPTCHA on later loads
      await lastPage().goto(`${mock.base}/catalog`); // the human ends up somewhere else
      controller.resume();
    });
    let titleAtApproval = "";
    controller.on("decision", async (r) => {
      titleAtApproval = await lastPage().locator("#t").inputValue();
      controller.decide(r.itemId, "approve");
    });
    const { results } = await runLister(store, SID, mock.lister({ controller }));
    expect(handovers).toBe(1);
    expect(results[0]).toMatchObject({ status: "submitted_auto" });
    expect(titleAtApproval).not.toBe("");
    expect(mock.successHits).toBe(1);
  });

  it("a CAPTCHA mid-fill followed by an emptied form (reload) refills the lost fields", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, captchaOnInput: "description" };
    await approve(["it-0"]);
    const controller = new ListingRunController();
    const logs: string[] = [];
    controller.on("log", (m) => logs.push(m));
    controller.on("handover", async () => {
      mock.scenario = { ...DEFAULT_SCENARIO };
      await lastPage().reload(); // same URL, empty form
      controller.resume();
    });
    let titleAtApproval = "";
    controller.on("decision", async (r) => {
      titleAtApproval = await lastPage().locator("#t").inputValue();
      controller.decide(r.itemId, "skip");
    });
    await runLister(store, SID, mock.lister({ controller }));
    expect(logs.join("\n")).toMatch(/lost its contents during the handover/);
    expect(titleAtApproval).not.toBe("");
  });

  it("checks the form right before Upload: an emptied form is refilled, never submitted empty", async () => {
    await approve(["it-0"]);
    const controller = new ListingRunController();
    let asked = 0;
    const titles: string[] = [];
    controller.on("decision", async (r) => {
      asked++;
      if (asked === 1) await lastPage().reload(); // form emptied after filling (e.g. session refresh)
      titles.push(await lastPage().locator("#t").inputValue());
      controller.decide(r.itemId, "approve");
    });
    const { results } = await runLister(store, SID, mock.lister({ controller }));
    expect(asked).toBe(2);
    expect(titles[0]).toBe("");
    expect(titles[1]).not.toBe("");
    expect(results[0]).toMatchObject({ status: "submitted_auto" });
    expect(mock.successHits).toBe(1);
  });

  it("detects a visible CAPTCHA even when a hidden matching element comes first", async () => {
    const browser = await chromium.launch({ executablePath: browserPath!, headless: true });
    try {
      const p = await browser.newPage();
      await p.setContent('<div class="captcha-slot" style="display:none"></div><div id="captcha-box">Verify</div>');
      const probe = await probePage(p, DEFAULT_PACING_CONFIG.detection);
      expect(probe.challenge).toMatchObject({ kind: "captcha" });
      await p.setContent('<div class="captcha-slot" style="display:none"></div>');
      expect((await probePage(p, DEFAULT_PACING_CONFIG.detection)).challenge).toBeNull();
    } finally {
      await browser.close();
    }
  });
});

describe("restarts honour persisted pacing (no browser needed)", () => {
  it("a restarted run waits for the persisted backoff before opening the next listing, and can be stopped", async () => {
    await approve(["it-0"]);
    const ledger = new PacingLedger(store.dataDir);
    await ledger.raiseNextAllowed({ backoffUntil: Date.now() + 600_000, backoffReason: "backoff after failure 1/3: HTTP 429" });
    const { VintedPlaywrightLister } = await import("../src/listers/index.js");
    const controller = new ListingRunController();
    let launched = false;
    controller.on("status", (s) => {
      if (s.state === "backoff") controller.stop("Stopped from the review UI");
    });
    const lister = new VintedPlaywrightLister({
      mode: "assisted",
      domain: "http://127.0.0.1:9",
      controller,
      pacing: resolvePacingConfig({}),
      launch: async () => {
        launched = true;
        throw new Error("must not launch");
      },
    });
    const started = Date.now();
    const { results } = await runLister(store, SID, lister);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(launched).toBe(false);
    expect(results[0]).toMatchObject({ status: "skipped" });
    expect(controller.status()).toMatchObject({ state: "stopped" });
  });

  it("a corrupt ledger stops the run before anything is opened (fail closed)", async () => {
    await approve(["it-0"]);
    const { writeFileSync } = await import("node:fs");
    writeFileSync(new PacingLedger(store.dataDir).file, "{oops");
    const { VintedPlaywrightLister } = await import("../src/listers/index.js");
    const lister = new VintedPlaywrightLister({ mode: "assisted", domain: "http://127.0.0.1:9", pacing: resolvePacingConfig({}), launch: async () => Promise.reject(new Error("must not launch")) });
    await expect(runLister(store, SID, lister)).rejects.toThrow(/corrupt/);
  });
});

describe("queue recovery after a crash, without another listing run", () => {
  it("in-flight entries become uncertain when the queue is viewed and no run holds the lock", async () => {
    const q = await ListingQueue.load(store, SID);
    await q.set("it-0", "awaiting-confirm");
    await q.set("it-1", "submitting", { submitIntentAt: new Date().toISOString() });
    // While a run holds the lock, nothing is touched.
    const lock = await acquireListingLock(store.dataDir, SID);
    try {
      const held = await loadQueueForReview(store, SID);
      expect(held.recovered).toEqual([]);
      expect(held.queue.get("it-0")!.state).toBe("awaiting-confirm");
    } finally {
      await lock.release();
    }
    const free = await loadQueueForReview(store, SID);
    expect(free.recovered.sort()).toEqual(["it-0", "it-1"]);
    expect((await ListingQueue.load(store, SID)).get("it-1")!.state).toBe("uncertain");
  });
});

/* ---------- Review server: idle status and queue ---------- */

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

describe("review server: fresh idle status, persisted waits and crash recovery", () => {
  let app: ReturnType<typeof createApp>;
  async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: Json }> {
    const init: RequestInit = { method };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "content-type": "application/json" };
    }
    const res = await app.request(url, init);
    return { status: res.status, json: (await res.json()) as Json };
  }
  /** Fake lister: records one listing, then finishes with a stop reason. */
  const factory = (mode: string, _domain: string | undefined, { controller }: { controller: ListingRunController }): ListingAdapter => ({
    name: "fake-paced",
    mode,
    async listItems(_ctx, items) {
      assertApproved(items);
      controller.update({ state: "running", sessionCap: 20, dailyCap: 40, sessionCount: 1, todayCount: 1, consecutiveFailures: 2 });
      controller.finish("stopped", "Session cap reached: 1/1");
      return [];
    },
  });
  beforeEach(() => {
    app = createApp({ store, uiDir: null, env: { VIDEO_2_VINTED_PROVIDER: "mock" }, listerFactory: factory });
  });

  it("after a run, the idle status is recomputed (settings, today's count, persisted waits) with the last run as context", async () => {
    await approve(["it-0"]);
    const start = await call("POST", `/api/sessions/${SID}/list`, { mode: "assisted" });
    expect(start.status).toBe(202);
    let st = await call("GET", "/api/listing/status");
    for (let i = 0; i < 100 && st.json.running; i++) {
      await new Promise((r) => setTimeout(r, 10));
      st = await call("GET", "/api/listing/status");
    }
    const s = st.json.status as PacingStatus;
    expect(s).toMatchObject({ state: "idle", todayCount: 0, consecutiveFailures: 0, sessionCount: 0, stopReason: "Session cap reached: 1/1" });
    expect(s.message).toMatch(/Last run stopped/);
    // Settings saved while idle show up at once (not the last run's counters).
    await call("PUT", "/api/pacing/config", { config: { dailyCap: 7 } });
    expect((await call("GET", "/api/listing/status")).json.status.dailyCap).toBe(7);
    // A persisted backoff shows as an idle countdown.
    await new PacingLedger(store.dataDir).raiseNextAllowed({ backoffUntil: Date.now() + 120_000, backoffReason: "backoff after failure 1/3: HTTP 429" });
    const idle = (await call("GET", "/api/listing/status")).json.status as PacingStatus;
    expect(idle.waitReason).toMatch(/HTTP 429/);
    expect(Date.parse(idle.nextActionAt!) - Date.parse(idle.now)).toBeGreaterThan(100_000);
    expect(idlePacingStatus(Date.now()).nextActionAt).toBeNull();
  });

  it("GET queue resolves entries left in flight by a crash, so they can be resolved without a new run", async () => {
    const q = await ListingQueue.load(store, SID);
    await q.set("it-0", "submitting", { submitIntentAt: new Date().toISOString() });
    const r = await call("GET", `/api/sessions/${SID}/queue`);
    expect(r.json.recovered).toEqual(["it-0"]);
    expect(r.json.queue.entries["it-0"].state).toBe("uncertain");
    const res = await call("POST", `/api/sessions/${SID}/queue/it-0/resolve`, { resolution: "listed" });
    expect(res.status).toBe(200);
    expect(res.json.entry.state).toBe("listed");
  });
});
