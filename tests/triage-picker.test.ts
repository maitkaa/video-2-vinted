import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { WorkspaceStore } from "../src/store/store.js";
import { applyFrameSelection, framePickerView, sharpnessLabel } from "../src/store/picker.js";
import { seedSession, tempDir } from "./helpers/seed.js";
import { writeTestJpg } from "./helpers/synthetic-video.js";

type Json = any;
const SID = "s-test-0001";
let dir: string;
let store: WorkspaceStore;
let app: ReturnType<typeof createApp>;

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: Json; text: string }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  const res = await app.request(url, init);
  const text = await res.text();
  let json: Json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // HTML
  }
  return { status: res.status, json, text };
}

const item = (json: Json, id: string) => json.session.items.find((i: Json) => i.id === id);

beforeEach(async () => {
  dir = await tempDir("v2v-triage-");
  store = new WorkspaceStore(path.join(dir, "data"));
  await seedSession(store, { itemCount: 3, withDrafts: true });
  // Item 0: frame 0 has a processed variant; plus an (unselected) label crop.
  await store.update(SID, (s) => {
    const it = s.items[0]!;
    writeTestJpg(store.framePath(SID, "frame-0-0-proc.jpg"), "0x44aa88");
    writeTestJpg(store.framePath(SID, "label-0-0.jpg"), "0xeeeeee");
    it.frames[0] = { ...it.frames[0]!, originalFilename: "frame-0-0.jpg", processedFilename: "frame-0-0-proc.jpg", filename: "frame-0-0-proc.jpg", processing: { crop: null, angleDeg: 2, background: null, tone: null, notes: ["straightened 2°"] } };
    it.frames.push({ id: "f-0-label", filename: "label-0-0.jpg", timestampSec: 1.5, sharpness: 1500, selected: false, order: 3, role: "label", sourceFrameId: "f-0-0" });
  });
  app = createApp({ store, uiDir: null, exportDir: path.join(dir, "exports"), env: { VIDEO_2_VINTED_PROVIDER: "mock" } });
});

describe("POST /api/sessions/:id/triage (keyboard approve / reject)", () => {
  it("approves through the regular approval gate and returns the next pending item + progress", async () => {
    const r = await call("POST", `/api/sessions/${SID}/triage`, { itemId: "it-0", action: "approve" });
    expect(r.status).toBe(200);
    expect(item(r.json, "it-0").status).toBe("approved");
    expect(r.json.nextItemId).toBe("it-1");
    expect(r.json.progress).toMatchObject({ total: 3, approved: 1, pending: 2, rejected: 0 });
    expect(r.json.session.progress).toEqual(r.json.progress);

    const rej = await call("POST", `/api/sessions/${SID}/triage`, { itemId: "it-2", action: "reject" });
    expect(rej.json.nextItemId).toBe("it-1"); // wraps around
    const last = await call("POST", `/api/sessions/${SID}/triage`, { itemId: "it-1", action: "approve" });
    expect(last.json.nextItemId).toBeNull();
    expect(last.json.progress).toMatchObject({ approved: 2, rejected: 1, pending: 0, triaged: 3 });
  });

  it("refuses approval exactly like the button: missing fields → 422 not_approvable with the server's reasons", async () => {
    await store.update(SID, (s) => {
      s.items[1]!.edits = { description: "" };
      s.items[1]!.draft = { ...s.items[1]!.draft!, proposedPrice: { min: 0, recommended: 0, max: 0, currency: "EUR" } };
    });
    const r = await call("POST", `/api/sessions/${SID}/triage`, { itemId: "it-1", action: "approve" });
    expect(r.status).toBe(422);
    expect(r.json.error.code).toBe("not_approvable");
    expect(r.json.error.message).toMatch(/description is empty/);
    expect(r.json.error.message).toMatch(/price must be > 0/);
    expect((await store.get(SID)).items[1]!.status).toBe("pending");
  });

  it("refuses approval when more photos are selected than the per-item cap (422)", async () => {
    await store.update(SID, (s) => void (s.options.maxFrames = 2)); // item 2 has 3 selected (stored over the cap)
    const r = await call("POST", `/api/sessions/${SID}/triage`, { itemId: "it-2", action: "approve" });
    expect(r.status).toBe(422);
    expect(r.json.error.message).toMatch(/3 photos selected but the max per item is 2/);
  });

  it("validates input and saves optional fields in the same step", async () => {
    expect((await call("POST", `/api/sessions/${SID}/triage`, { itemId: "it-0", action: "publish" })).status).toBe(400);
    expect((await call("POST", `/api/sessions/${SID}/triage`, { itemId: "nope", action: "approve" })).status).toBe(404);
    const r = await call("POST", `/api/sessions/${SID}/triage`, { itemId: "it-0", action: "approve", fields: { title: "Edited title" } });
    expect(item(r.json, "it-0")).toMatchObject({ status: "approved", listing: { title: "Edited title" } });
    const back = await call("POST", `/api/sessions/${SID}/triage`, { itemId: "it-0", action: "pending" });
    expect(item(back.json, "it-0").status).toBe("pending");
  });
});

describe("frame picker", () => {
  it("GET …/frames lists candidates with sharpness rank/badge, original vs processed and the label-crop marker", async () => {
    const r = await call("GET", `/api/sessions/${SID}/items/it-0/frames`);
    expect(r.status).toBe(200);
    const p = r.json.picker;
    expect(p).toMatchObject({ itemId: "it-0", cap: 5, selectedCount: 3, atCap: false, overCap: false, locked: false });
    const [f0, f1, f2, label] = p.candidates;
    expect(f0).toMatchObject({ id: "f-0-0", sharpnessRank: 1, isSharpest: true, sharpnessLabel: "sharpest", activeVariant: "processed", originalFilename: "frame-0-0.jpg", processedFilename: "frame-0-0-proc.jpg", photoNumber: 1, processingNotes: ["straightened 2°"] });
    expect(f1).toMatchObject({ sharpnessRank: 2, sharpnessLabel: "#2 of 3", isSharpest: false, activeVariant: "original", processedFilename: null });
    expect(f2.sharpnessRank).toBe(3);
    // Label crops are ranked among label crops (a sharp tag crop doesn't demote the photos).
    expect(label).toMatchObject({ id: "f-0-label", isLabelCrop: true, role: "label", sharpnessRank: 1, selected: false, photoNumber: null, sourceFrameId: "f-0-0", canSelect: true });
    expect(sharpnessLabel(3, 3, 0.3)).toBe("soft · #3 of 3");
  });

  it("at the photo cap, keep is disabled in the view and the API still refuses with 422 photo_cap", async () => {
    await store.update(SID, (s) => void (s.options.maxFrames = 3));
    const view = (await call("GET", `/api/sessions/${SID}/items/it-0/frames`)).json.picker;
    expect(view).toMatchObject({ cap: 3, selectedCount: 3, atCap: true });
    expect(view.candidates.find((c: Json) => c.id === "f-0-label").canSelect).toBe(false);
    expect(view.candidates.filter((c: Json) => c.selected).every((c: Json) => c.canSelect)).toBe(true); // dropping is fine

    // Selecting a 4th photo via the picker endpoint, or via the classic PATCH toggle: refused.
    const sel = await call("POST", `/api/sessions/${SID}/items/it-0/frames/select`, { frameIds: ["f-0-0", "f-0-1", "f-0-2", "f-0-label"] });
    expect(sel.status).toBe(422);
    expect(sel.json.error).toMatchObject({ code: "photo_cap", details: { cap: 3, selected: 3, requested: 4 } });
    const patch = await call("PATCH", `/api/sessions/${SID}/items/it-0`, { frames: [{ id: "f-0-label", selected: true }] });
    expect(patch.status).toBe(422);
    expect(patch.json.error.code).toBe("photo_cap");

    // Swapping in one step stays within the cap → allowed, and reorder puts the picks first.
    const swap = await call("POST", `/api/sessions/${SID}/items/it-0/frames/select`, { frameIds: ["f-0-label", "f-0-2", "f-0-0"], reorder: true });
    expect(swap.status).toBe(200);
    expect(swap.json.picker.candidates.map((c: Json) => [c.id, c.selected, c.photoNumber])).toEqual([
      ["f-0-label", true, 1],
      ["f-0-2", true, 2],
      ["f-0-0", true, 3],
      ["f-0-1", false, null],
    ]);
  });

  it("dropping is always allowed (even over the cap) and never deletes files", async () => {
    await store.update(SID, (s) => void (s.options.maxFrames = 1));
    const before = readdirSync(store.framesDir(SID)).sort();
    const r = await call("POST", `/api/sessions/${SID}/items/it-0/frames/select`, { frameIds: ["f-0-1", "f-0-2"] }); // 3 → 2: still over, but fewer
    expect(r.status).toBe(200);
    expect(r.json.picker).toMatchObject({ selectedCount: 2, overCap: true });
    const ok = await call("POST", `/api/sessions/${SID}/items/it-0/frames/select`, { frameIds: ["f-0-1"] });
    expect(ok.json.picker).toMatchObject({ selectedCount: 1, atCap: true, overCap: false });
    expect(readdirSync(store.framesDir(SID)).sort()).toEqual(before);
    expect(existsSync(store.framePath(SID, "frame-0-0-proc.jpg"))).toBe(true);
  });

  it("selection edits re-pend an approved item; bad ids / duplicates / locked items are refused", async () => {
    await call("POST", `/api/sessions/${SID}/triage`, { itemId: "it-1", action: "approve" });
    const r = await call("POST", `/api/sessions/${SID}/items/it-1/frames/select`, { frameIds: ["f-1-0"] });
    expect(item(r.json, "it-1").status).toBe("pending");
    expect((await call("POST", `/api/sessions/${SID}/items/it-1/frames/select`, { frameIds: ["nope"] })).status).toBe(404);
    expect((await call("POST", `/api/sessions/${SID}/items/it-1/frames/select`, { frameIds: ["f-1-0", "f-1-0"] })).status).toBe(400);
    await store.update(SID, (s) => void (s.items[2]!.status = "listed"));
    const locked = await call("POST", `/api/sessions/${SID}/items/it-2/frames/select`, { frameIds: [] });
    expect(locked.status).toBe(409);
    expect((await call("GET", `/api/sessions/${SID}/items/it-2/frames`)).json.picker).toMatchObject({ locked: true });
  });

  it("pure helpers match the API", async () => {
    const s = await store.get(SID);
    expect(framePickerView(s, "it-1").candidates.map((c) => c.sharpnessRank)).toEqual([1, 2, 3]);
    applyFrameSelection(s, "it-1", { frameIds: ["f-1-2"], reorder: true });
    expect(framePickerView(s, "it-1").candidates.map((c) => [c.id, c.selected])).toEqual([
      ["f-1-2", true],
      ["f-1-0", false],
      ["f-1-1", false],
    ]);
  });
});
