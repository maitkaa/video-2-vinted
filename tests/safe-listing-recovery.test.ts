import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ListingQueue, ListingRunController, resolvePacingConfig, runLister } from "../src/listers/index.js";
import { WorkspaceStore } from "../src/store/store.js";
import { applyItemPatch } from "../src/store/operations.js";
import { DEFAULT_SCENARIO, browserPath, usePacedMock } from "./helpers/paced-mock.js";
import { seedSession, tempDir } from "./helpers/seed.js";

/* Uncertain outcomes and stops: never re-list anything that may already be on Vinted (local mock form only). */

const SID = "s-test-0001";
let dir: string;
let store: WorkspaceStore;

async function approve(ids: string[]) {
  await store.update(SID, (s) => {
    for (const id of ids) applyItemPatch(s, id, { status: "approved" });
  });
}

beforeEach(async () => {
  dir = await tempDir("v2v-safe-rec-");
  store = new WorkspaceStore(path.join(dir, "data"));
  await seedSession(store, { itemCount: 3, withDrafts: true });
});

describe.skipIf(!browserPath)("uncertain outcomes and stops against the local mock form (headless Chrome, no network)", () => {
  const mock = usePacedMock(() => dir);

  it("marks the item uncertain when Upload was clicked without a success signal, and never resubmits it", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, uploadNavigates: false };
    await approve(["it-0"]);
    const controller = new ListingRunController();
    controller.on("decision", (r) => controller.decide(r.itemId, "approve"));
    const { results } = await runLister(store, SID, mock.lister({ controller, pacing: resolvePacingConfig({ submitVerifySec: 5 }) }));
    expect(results[0]).toMatchObject({ status: "uncertain", ok: false });
    expect(results[0]!.message).toMatch(/no success signal/);
    expect((await ListingQueue.load(store, SID)).get("it-0")).toMatchObject({ state: "uncertain" });
    expect(controller.status().todayCount).toBe(1); // counted toward the caps: it may exist on Vinted
    const again = await runLister(store, SID, mock.lister());
    expect(again.results[0]).toMatchObject({ status: "uncertain" });
    expect(mock.launches).toBe(1);
  });

  it("a stop while the human already clicked Upload (no success yet) leaves the item uncertain", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, uploadNavigates: false };
    await approve(["it-0"]);
    const controller = new ListingRunController();
    controller.on("decision", async () => {
      await mock.lastContext!.pages().at(-1)!.locator("#publish").click(); // the human clicks Upload in the browser
      controller.stop("Stopped from the review UI");
    });
    const { results } = await runLister(store, SID, mock.lister({ controller }));
    expect(results[0]).toMatchObject({ status: "uncertain" });
    expect(results[0]!.message).toMatch(/clicked in the browser/);
  });

  it("Upload by the human that lands on an unrecognised page is uncertain, never skipped (no double listing)", async () => {
    mock.scenario = { ...DEFAULT_SCENARIO, uploadTo: "/member/42-profile" };
    await approve(["it-0"]);
    const controller = new ListingRunController();
    controller.on("decision", () => void mock.lastContext!.pages().at(-1)!.locator("#publish").click()); // no answer in the UI
    const { results } = await runLister(store, SID, mock.lister({ controller, pacing: resolvePacingConfig({ submitVerifySec: 5 }) }));
    expect(results[0]).toMatchObject({ status: "uncertain" });
    expect(results[0]!.message).toMatch(/left the listing form \(now at http:\/\/127\.0\.0\.1:\d+\/member\/42-profile\)/);
    expect((await ListingQueue.load(store, SID)).get("it-0")!.state).toBe("uncertain");
  });

  it("stop interrupts the gap between listings promptly and keeps the rest of the queue", async () => {
    await approve(["it-0", "it-1"]);
    const controller = new ListingRunController();
    controller.on("decision", (r) => controller.decide(r.itemId, "clicked") && void mock.lastContext!.pages().at(-1)!.locator("#publish").click());
    let stoppedAt = 0;
    controller.on("status", (s) => {
      if (s.state === "waiting" && !stoppedAt) {
        stoppedAt = Date.now();
        controller.stop("Stopped from the review UI");
      }
    });
    // Real clock for the gap: 10 minutes unless the stop interrupts it.
    const { results, session } = await runLister(store, SID, mock.lister({ controller, clock: undefined, pacing: resolvePacingConfig({ stepDelaySec: { min: 0.2, max: 0.2 }, listingGapSec: { min: 600, max: 600 } }) }));
    expect(stoppedAt).toBeGreaterThan(0);
    expect(Date.now() - stoppedAt).toBeLessThan(5000);
    expect(results.map((r) => r.status)).toEqual(["submitted_by_user", "skipped"]);
    expect(results[1]!.message).toMatch(/Not processed: Stopped from the review UI/);
    expect(session.items.map((i) => i.status)).toEqual(["listed", "approved", "pending"]);
    const q = await ListingQueue.load(store, SID);
    expect(q.get("it-0")!.state).toBe("listed");
    expect(q.get("it-1")).toBeUndefined();
    expect(controller.status()).toMatchObject({ state: "stopped", stopReason: "Stopped from the review UI" });
  });

  it("a stop while awaiting confirmation (nothing clicked) puts the item back to pending", async () => {
    await approve(["it-0"]);
    const controller = new ListingRunController();
    controller.on("decision", () => controller.stop("Stopped by user"));
    const { results } = await runLister(store, SID, mock.lister({ controller }));
    expect(results[0]).toMatchObject({ status: "skipped", ok: true });
    expect((await ListingQueue.load(store, SID)).get("it-0")!.state).toBe("pending");
    expect(mock.successHits).toBe(0);
  });
});
