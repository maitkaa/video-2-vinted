import { existsSync, readdirSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ingestBatch, ingestVideo, matchSegments, reextractSession } from "../src/pipeline/index.js";
import { MockProvider, analyzeSession, buildUserPrompt, type VisionInput, type VisionProvider } from "../src/providers/index.js";
import { WorkspaceStore, applyItemPatch, frameFiles, selectApprovedItems } from "../src/store/index.js";
import { createApp } from "../src/server/app.js";
import { ListingDraftSchema, SessionSchema, normalizeDraft, type Session } from "../src/types/index.js";
import { generateSyntheticItemsVideo } from "./helpers/synthetic-video.js";
import { tempDir } from "./helpers/seed.js";

type Json = any;

let root: string;
let plain: ReturnType<typeof generateSyntheticItemsVideo>;
let tabletop: ReturnType<typeof generateSyntheticItemsVideo>;

beforeAll(async () => {
  root = await tempDir("v2v-batch-");
  plain = generateSyntheticItemsVideo(root);
  tabletop = generateSyntheticItemsVideo(root, {
    width: 640,
    height: 480,
    fileName: "tabletop.mp4",
    scenes: [{ angleDeg: 8, cx: 260, cy: 250, label: true }, { angleDeg: -6, cx: 380, cy: 230 }, { itemColor: "0x9a2b2b" }],
  });
});

let store: WorkspaceStore;
beforeEach(async () => {
  store = new WorkspaceStore(await tempDir("v2v-batch-data-"));
});

const onDisk = (s: Session) => new Set(readdirSync(store.framesDir(s.id)));

describe("multi-video batch ingest", () => {
  it("ingests several videos into one batch (one session each) and records per-video errors", async () => {
    const missing = path.join(root, "missing.mp4");
    const progress: string[] = [];
    const batch = await ingestBatch(
      store,
      { videos: [{ videoPath: plain.path }, { videoPath: missing }, { videoPath: tabletop.path }], name: "Sunday haul", options: { maxFrames: 2 } },
      { onProgress: (m) => progress.push(m) },
    );
    expect(batch.status).toBe("done");
    expect(batch.name).toBe("Sunday haul");
    expect(batch.entries.map((e) => e.status)).toEqual(["done", "failed", "done"]);
    expect(batch.entries[1]!.error).toMatch(/not found/i);
    expect(batch.entries[0]!.itemCount).toBe(3);
    expect(batch.entries[2]!.itemCount).toBe(3);
    expect(progress.some((m) => m.startsWith("[2/3] missing.mp4: ✖"))).toBe(true);

    const sessions = await store.list();
    expect(sessions).toHaveLength(2);
    expect(sessions.every((s) => s.batchId === batch.id && s.options.maxFrames === 2)).toBe(true);
    expect((await store.summaries()).every((s) => s.batchId === batch.id)).toBe(true);
    expect(await store.exists(batch.entries[1]!.sessionId)).toBe(false);
    expect((await store.listBatches()).map((b) => b.id)).toEqual([batch.id]);
    expect((await store.getBatch(batch.id)).entries).toHaveLength(3);
  });

  it("marks the batch failed only when every video failed", async () => {
    const batch = await ingestBatch(store, { videos: [{ videoPath: path.join(root, "a.mp4") }, { videoPath: path.join(root, "b.mp4") }] });
    expect(batch.status).toBe("failed");
    await expect(ingestBatch(store, { videos: [] })).rejects.toThrow(/at least one video/);
  });
});

describe("re-extract preserves review work", () => {
  async function reviewedSession(): Promise<Session> {
    const s = await ingestVideo(store, { videoPath: tabletop.path, options: { maxFrames: 2 } });
    await analyzeSession(store, s.id, new MockProvider());
    return store.update(s.id, (x) => {
      applyItemPatch(x, x.items[0]!.id, { fields: { title: "Approved jeans" }, status: "approved" });
      applyItemPatch(x, x.items[1]!.id, { fields: { title: "My edited jumper", size: "L" } });
      applyItemPatch(x, x.items[2]!.id, { status: "rejected" });
    });
  }

  it("matches items by time: ids, drafts, edits and statuses survive; approved items are frozen", async () => {
    const before = await reviewedSession();
    const [a, b, c] = before.items;
    const oldFiles = new Set(before.items.slice(1).flatMap((i) => i.frames.flatMap(frameFiles)));

    const out = await reextractSession(store, before.id, { options: { maxFrames: 3, crop: false } });
    expect(out.mode).toBe("session");
    expect(out.frozen).toEqual([a!.id]);
    expect(out.updated.sort()).toEqual([b!.id, c!.id].sort());
    expect(out.added).toEqual([]);
    expect(out.removed).toEqual([]);

    const after = await store.get(before.id);
    expect(after.items.map((i) => i.id)).toEqual([a!.id, b!.id, c!.id]);
    // Approved item: untouched, frames included.
    expect(after.items[0]).toEqual(a);
    // Pending item: edits + draft kept, photos replaced with the new options.
    const b2 = after.items[1]!;
    expect(b2.status).toBe("pending");
    expect(b2.edits).toEqual({ title: "My edited jumper", size: "L" });
    expect(b2.draft).toEqual(b!.draft);
    expect(b2.frames.filter((f) => f.role === "photo")).toHaveLength(3);
    expect(b2.frames.every((f) => f.processing?.crop === null)).toBe(true);
    expect(after.items[2]!.status).toBe("rejected");
    // Session options updated; partial override didn't reset the rest.
    expect(after.options).toMatchObject({ maxFrames: 3, crop: false, straighten: true, normalize: true, labelCrops: true, minStableSec: 1.5 });
    // Replaced frame files are cleaned up; every referenced file exists.
    const files = onDisk(after);
    for (const f of oldFiles) expect(files.has(f)).toBe(false);
    for (const it of after.items) for (const f of it.frames.flatMap(frameFiles)) expect(files.has(f)).toBe(true);
    expect(after.logs.at(-1)).toMatchObject({ event: "reextract" });
    // The approval gate still sees exactly one approved item.
    expect(selectApprovedItems(after).map((i) => i.id)).toEqual([a!.id]);
  });

  it("refuses to drop unmatched items with review work unless forced", async () => {
    const before = await reviewedSession();
    // minStableSec 3 → no segment qualifies; the edited + rejected items would vanish.
    await expect(reextractSession(store, before.id, { options: { minStableSec: 3 } })).rejects.toMatchObject({ status: 409, code: "reextract_conflict" });
    expect(await store.get(before.id)).toEqual(before);

    const forced = await reextractSession(store, before.id, { options: { minStableSec: 3 }, force: true });
    expect(forced.removed.sort()).toEqual([before.items[1]!.id, before.items[2]!.id].sort());
    expect(forced.session.items.map((i) => i.id)).toEqual([before.items[0]!.id]);
    expect(forced.session.logs.at(-1)!.message).toMatch(/\[force\]/);
  });

  it("re-extracts single items: photos replaced, draft kept, approved → pending", async () => {
    const before = await reviewedSession();
    const a = before.items[0]!;
    const out = await reextractSession(store, before.id, { itemIds: [a.id], options: { maxFrames: 1, labelCrops: false } });
    expect(out.mode).toBe("items");
    expect(out.updated).toEqual([a.id]);
    const a2 = out.session.items[0]!;
    expect(a2.status).toBe("pending");
    expect(a2.edits.title).toBe("Approved jeans");
    expect(a2.draft).toEqual(a.draft);
    expect(a2.frames).toHaveLength(1);
    expect(a2.startSec).toBe(a.startSec);
    // Item mode doesn't change session-wide options.
    expect(out.session.options.maxFrames).toBe(2);
    expect(() => selectApprovedItems(out.session)).toThrow(/No approved items/);
  });

  it("refuses listed/exported items, unknown items and missing source videos", async () => {
    const before = await reviewedSession();
    await store.update(before.id, (x) => void (x.items[0]!.status = "exported"));
    await expect(reextractSession(store, before.id, { itemIds: [before.items[0]!.id] })).rejects.toMatchObject({ status: 409 });
    await expect(reextractSession(store, before.id, { itemIds: ["it-nope"] })).rejects.toMatchObject({ status: 404 });
    await expect(reextractSession(store, before.id, { options: { bogus: 1 } as never })).rejects.toThrow();
    await store.update(before.id, (x) => void (x.video.path = path.join(root, "gone.mp4")));
    await expect(reextractSession(store, before.id)).rejects.toThrow(/no longer available/);
  });

  it("matchSegments pairs by best overlap, one-to-one", () => {
    const olds = [{ startSec: 1, endSec: 3 }, { startSec: 4, endSec: 6 }];
    const news = [{ startSec: 4.2, endSec: 5.9 }, { startSec: 0.9, endSec: 2.8 }, { startSec: 7, endSec: 9 }];
    expect([...matchSegments(olds, news).entries()].sort()).toEqual([[0, 1], [1, 0]]);
  });
});

describe("label crops reach the vision provider", () => {
  it("sends label frames after the photos and stores labelInfo", async () => {
    const s = await ingestVideo(store, { videoPath: tabletop.path, options: { maxFrames: 2 } });
    const labelled = s.items[0]!;
    expect(labelled.frames.some((f) => f.role === "label" && !f.selected)).toBe(true);
    const seen: VisionInput[] = [];
    const spy: VisionProvider = {
      name: "spy",
      model: "spy-1",
      async analyze(input) {
        seen.push(input);
        return new MockProvider().analyze(input);
      },
    };
    const out = await analyzeSession(store, s.id, spy, { concurrency: 1 });
    expect(out.analyzed).toHaveLength(3);
    const first = seen.find((i) => i.itemKey === labelled.id)!;
    expect(first.images.map((i) => i.role)).toEqual(["photo", "photo", "label"]);
    expect(seen.find((i) => i.itemKey === s.items[1]!.id)!.images.every((i) => i.role === "photo")).toBe(true);
    const item = out.session.items.find((i) => i.id === labelled.id)!;
    expect(item.draft!.labelInfo).toMatchObject({ brand: expect.any(String) });
    expect(out.session.items[1]!.draft!.labelInfo).toBeNull();
  });

  it("prompt guidance mentions label crops only when there are some", () => {
    const withLabels = buildUserPrompt({ language: "en" }, 3, 1);
    expect(withLabels).toMatch(/These 2 photo\(s\)/);
    expect(withLabels).toMatch(/ZOOMED CROPS of labels/);
    expect(withLabels).toMatch(/"labelInfo"/);
    const without = buildUserPrompt({ language: "en" }, 2);
    expect(without).not.toMatch(/labelInfo|ZOOMED/);
  });

  it("normalizes labelInfo and keeps old drafts (without labelInfo) valid", () => {
    const d = normalizeDraft({ title: "x", labelInfo: { text: "  95% cotton  ", materials: "Cotton, Elastane", barcode: "4 006381 333931" } });
    expect(d.labelInfo).toEqual({ text: "95% cotton", brand: null, size: null, materials: ["Cotton", "Elastane"], barcode: "4006381333931" });
    expect(normalizeDraft({ title: "x", labelInfo: { text: "" } }).labelInfo).toBeNull();
    const { labelInfo: _omit, ...old } = normalizeDraft({ title: "Old draft" });
    expect(ListingDraftSchema.parse(old).labelInfo).toBeNull();
  });
});

describe("backward compatibility with V1 sessions", () => {
  it("loads a V1 session.json (no role/processing/labelInfo/batchId) and re-extracts it", async () => {
    const s = await ingestVideo(store, { videoPath: plain.path, options: { maxFrames: 1, crop: false, straighten: false, normalize: false, labelCrops: false } });
    // Rewrite it the way V1 stored it.
    const v1 = JSON.parse(JSON.stringify(s));
    delete v1.batchId;
    for (const k of ["crop", "cropMargin", "straighten", "maxStraightenDeg", "normalize", "labelCrops", "maxLabelCrops"]) delete v1.options[k];
    for (const it of v1.items) for (const f of it.frames) for (const k of ["role", "originalFilename", "processedFilename", "processing"]) delete f[k];
    await writeFile(path.join(store.sessionDir(s.id), "session.json"), JSON.stringify(v1));
    const loaded = await store.get(s.id);
    expect(loaded.items[0]!.frames[0]!.role).toBe("photo");
    expect(loaded.options.crop).toBe(true);
    expect(SessionSchema.safeParse(v1).success).toBe(true);
    await store.update(s.id, (x) => applyItemPatch(x, x.items[0]!.id, { fields: { title: "Kept" } }) && undefined);
    const out = await reextractSession(store, s.id, { options: { maxFrames: 1 } });
    expect(out.updated).toHaveLength(3);
    expect(out.session.items[0]!.edits.title).toBe("Kept");
  });
});

describe("REST API: batches, re-extract, frame variants", () => {
  let app: ReturnType<typeof createApp>;
  beforeEach(() => {
    app = createApp({ store, uiDir: null, env: { VIDEO_2_VINTED_PROVIDER: "mock" } });
  });

  async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: Json }> {
    const init: RequestInit = { method };
    if (body instanceof FormData) init.body = body;
    else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers = { "content-type": "application/json" };
    }
    const res = await app.request(url, init);
    return { status: res.status, json: await res.json() };
  }

  it("POST /api/batches (JSON, wait) ingests + analyzes every path and reports per-video results", async () => {
    const r = await call("POST", "/api/batches", { paths: [plain.path, path.join(root, "nope.mp4")], name: "API batch", analyze: true, provider: "mock", options: { maxFrames: 1 }, wait: true });
    expect(r.status).toBe(201);
    expect(r.json.batch.entries.map((e: Json) => e.status)).toEqual(["done", "failed"]);
    expect(r.json.sessions).toHaveLength(1);
    expect(r.json.sessions[0]).toMatchObject({ itemCount: 3, batchId: r.json.batch.id });
    const s = await store.get(r.json.sessions[0].id);
    expect(s.items.every((i) => i.draft)).toBe(true);
    expect((await call("GET", "/api/batches")).json.batches).toHaveLength(1);
    expect((await call("GET", `/api/batches/${r.json.batch.id}`)).json.batch.name).toBe("API batch");
    expect((await call("GET", "/api/batches/b-nope")).status).toBe(404);
    expect((await call("POST", "/api/batches", { paths: [] })).status).toBe(400);
    expect((await call("POST", "/api/batches", { paths: [plain.path], analyze: true, provider: "openai" })).status).toBe(400);
  });

  it("POST /api/batches (multipart, several uploads) runs in the background and can be polled", async () => {
    const { readFileSync } = await import("node:fs");
    const form = new FormData();
    form.append("video", new Blob([readFileSync(plain.path)], { type: "video/mp4" }), "one.mp4");
    form.append("video", new Blob([readFileSync(plain.path)], { type: "video/mp4" }), "two.mp4");
    form.set("options", JSON.stringify({ maxFrames: 1, labelCrops: false }));
    const r = await call("POST", "/api/batches", form);
    expect(r.status).toBe(202);
    expect(r.json.batch.status).toBe("running");
    let view = r.json;
    for (let i = 0; i < 300 && view.batch.status === "running"; i++) {
      await new Promise((res) => setTimeout(res, 100));
      view = (await call("GET", `/api/batches/${r.json.batch.id}`)).json;
    }
    expect(view.batch.status).toBe("done");
    expect(view.batch.entries.map((e: Json) => [e.originalName, e.status, e.uploaded])).toEqual([
      ["one.mp4", "done", true],
      ["two.mp4", "done", true],
    ]);
    for (const e of view.batch.entries) expect((await store.get(e.sessionId)).video.path).toBe(path.join(store.sessionDir(e.sessionId), "source.mp4"));
  });

  it("POST /api/sessions/:id/reextract preserves review state and returns 409 on conflicts", async () => {
    const s = await ingestVideo(store, { videoPath: plain.path, options: { maxFrames: 2 } });
    const [a, b] = s.items;
    await call("PATCH", `/api/sessions/${s.id}/items/${a!.id}`, { fields: { title: "T", description: "D", proposedPrice: { min: 1, recommended: 2, max: 3, currency: "EUR" } }, status: "approved" });
    await call("PATCH", `/api/sessions/${s.id}/items/${b!.id}`, { fields: { title: "Edited" } });

    const r = await call("POST", `/api/sessions/${s.id}/reextract`, { options: { maxFrames: 3 } });
    expect(r.status).toBe(200);
    expect(r.json.frozen).toEqual([a!.id]);
    expect(r.json.updated).toContain(b!.id);
    const items = r.json.session.items;
    expect(items.find((i: Json) => i.id === a!.id)).toMatchObject({ status: "approved", listing: { title: "T" } });
    expect(items.find((i: Json) => i.id === b!.id).edits.title).toBe("Edited");
    expect(items.find((i: Json) => i.id === b!.id).frames).toHaveLength(3);

    const conflict = await call("POST", `/api/sessions/${s.id}/reextract`, { options: { minStableSec: 3 } });
    expect(conflict.status).toBe(409);
    expect(conflict.json.error.code).toBe("reextract_conflict");
    expect(conflict.json.error.details.map((d: Json) => d.id)).toEqual([b!.id]);

    expect((await call("POST", `/api/sessions/${s.id}/reextract`, { options: { maxFrames: 99 } })).status).toBe(400);
    expect((await call("POST", `/api/sessions/${s.id}/reextract`, { nope: true })).status).toBe(400);
    expect((await call("POST", "/api/sessions/s-nope/reextract", {})).status).toBe(404);
  });

  it("PATCH frameVariants switches between processed and original files and re-pends approved items", async () => {
    const s = await ingestVideo(store, { videoPath: tabletop.path, options: { maxFrames: 1, labelCrops: false } });
    const it0 = s.items[0]!;
    const f = it0.frames[0]!;
    expect(f.filename).toBe(f.processedFilename);
    await call("PATCH", `/api/sessions/${s.id}/items/${it0.id}`, { fields: { title: "T", description: "D", proposedPrice: { min: 1, recommended: 2, max: 3, currency: "EUR" } }, status: "approved" });
    let r = await call("PATCH", `/api/sessions/${s.id}/items/${it0.id}`, { frameVariants: [{ id: f.id, variant: "original" }] });
    expect(r.status).toBe(200);
    let frame = r.json.session.items[0].frames[0];
    expect(frame.filename).toBe(f.originalFilename);
    expect(r.json.session.items[0].status).toBe("pending");
    const img = await app.request(`/api/sessions/${s.id}/frames/${frame.originalFilename}`);
    expect(img.status).toBe(200);
    r = await call("PATCH", `/api/sessions/${s.id}/items/${it0.id}`, { frameVariants: [{ id: f.id, variant: "processed" }] });
    frame = r.json.session.items[0].frames[0];
    expect(frame.filename).toBe(f.processedFilename);
    expect((await call("PATCH", `/api/sessions/${s.id}/items/${it0.id}`, { frameVariants: [{ id: "nope", variant: "original" }] })).status).toBe(404);
  });

  it("refuses frameVariants=processed for frames that have no processed variant", async () => {
    const s = await ingestVideo(store, { videoPath: plain.path, options: { maxFrames: 1, crop: false, straighten: false, normalize: false } });
    const it0 = s.items[0]!;
    const r = await call("PATCH", `/api/sessions/${s.id}/items/${it0.id}`, { frameVariants: [{ id: it0.frames[0]!.id, variant: "processed" }] });
    expect(r.status).toBe(400);
    expect(existsSync(store.framePath(s.id, it0.frames[0]!.filename))).toBe(true);
  });
});
