import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ExportAdapter, VintedPlaywrightLister, buildListingPlan, runLister } from "../src/listers/index.js";
import { ingestVideo, reextractSession } from "../src/pipeline/index.js";
import { WorkspaceStore, applyItemPatch, approvalProblems, enforcePhotoCap, listingFrames, mergeItems, photoCap, splitItem } from "../src/store/index.js";
import { createApp } from "../src/server/app.js";
import { DEFAULT_MAX_PHOTOS_PER_ITEM, ExtractOptionsSchema, MAX_PHOTOS_PER_ITEM_LIMIT, normalizeDraft, type Item, type Session } from "../src/types/index.js";
import { generateSyntheticItemsVideo, writeTestJpg } from "./helpers/synthetic-video.js";
import { tempDir } from "./helpers/seed.js";

type Json = any;
const ROOT = path.resolve(import.meta.dirname, "..");

interface FrameSpec {
  t: number;
  sharp: number;
  selected?: boolean;
  role?: "photo" | "label";
}

const draft = (title: string) =>
  normalizeDraft({ title, description: `About ${title}.`, condition: "good", proposedPrice: { min: 5, recommended: 10, max: 15, currency: "EUR" } });

/** Store a session with hand-made items/frames (real JPG files). Written raw, like an old session.json. */
async function seed(store: WorkspaceStore, items: FrameSpec[][], { id = "s-cap-0001", options = {} as Record<string, unknown>, status = "pending" as Item["status"] } = {}): Promise<Session> {
  await store.init();
  const framesDir = store.framesDir(id);
  await mkdir(framesDir, { recursive: true });
  const now = new Date().toISOString();
  const session = {
    version: 1,
    id,
    name: "Cap session",
    createdAt: now,
    updatedAt: now,
    video: { path: "/nonexistent/cap.mp4", originalName: "cap.mp4", durationSec: 30, fps: 25, width: 64, height: 48, codec: "h264", sizeBytes: 1 },
    options: { ...ExtractOptionsSchema.parse({}), ...options },
    items: items.map((frames, i) => ({
      id: `it-${i}`,
      index: i,
      startSec: Math.min(...frames.map((f) => f.t)) - 0.1,
      endSec: Math.max(...frames.map((f) => f.t)) + 0.1,
      status,
      frames: frames.map((f, j) => {
        const filename = `cap-${i}-${j}.jpg`;
        writeTestJpg(path.join(framesDir, filename), `0x${(0x203040 + i * 0x301000 + j * 0x0a0a0a).toString(16)}`);
        return { id: `f-${i}-${j}`, filename, timestampSec: f.t, sharpness: f.sharp, selected: f.selected ?? f.role !== "label", order: j, role: f.role ?? "photo" };
      }),
      draft: draft(`Item ${i + 1}`),
      edits: {},
      aiProvider: "seed:test",
      analyzedAt: now,
      error: null,
      results: [],
      updatedAt: now,
    })),
    logs: [],
  };
  if (options.maxFrames === undefined && "dropMaxFrames" in options) delete (session.options as Record<string, unknown>).maxFrames;
  delete (session.options as Record<string, unknown>).dropMaxFrames;
  await mkdir(store.sessionDir(id), { recursive: true });
  await writeFile(path.join(store.sessionDir(id), "session.json"), JSON.stringify(session, null, 2));
  return store.get(id);
}

const selectedIds = (item: Item) => item.frames.filter((f) => f.selected).map((f) => f.id).sort();

// Two neighbouring items, 4 photos each (as if the same garment was detected twice).
const A: FrameSpec[] = [
  { t: 1.2, sharp: 500 },
  { t: 1.6, sharp: 900 },
  { t: 2.0, sharp: 700 },
  { t: 2.4, sharp: 300 },
];
const B: FrameSpec[] = [
  { t: 4.2, sharp: 800 },
  { t: 4.6, sharp: 400 },
  { t: 5.0, sharp: 600 },
  { t: 5.4, sharp: 200 },
];

let store: WorkspaceStore;
beforeEach(async () => {
  store = new WorkspaceStore(await tempDir("v2v-cap-"));
});

describe("photo cap: defaults and validation", () => {
  it("defaults to 5 photos per item, bounded 1..20 (Vinted's photo limit), integers only", () => {
    expect(DEFAULT_MAX_PHOTOS_PER_ITEM).toBe(5);
    expect(MAX_PHOTOS_PER_ITEM_LIMIT).toBe(20);
    expect(ExtractOptionsSchema.parse({}).maxFrames).toBe(5);
    expect(ExtractOptionsSchema.parse({ maxFrames: 20 }).maxFrames).toBe(20);
    for (const bad of [0, 21, 2.5, -1]) expect(ExtractOptionsSchema.safeParse({ maxFrames: bad }).success).toBe(false);
  });

  it("CLI exposes --max-frames as the max photos per item and validates it", () => {
    const cli = (...args: string[]) =>
      spawnSync(path.join(ROOT, "node_modules/.bin/tsx"), [path.join(ROOT, "src/cli/index.ts"), "--data-dir", path.join(store.dataDir, "cli"), ...args], { encoding: "utf8", cwd: store.dataDir });
    for (const cmd of ["ingest", "reextract"]) {
      const help = cli(cmd, "--help");
      expect(help.status).toBe(0);
      expect(help.stdout.replace(/\s+/g, " ")).toMatch(/--max-frames <n> max photos per item.*1–20, default 5/);
    }
    for (const bad of ["0", "21", "2.5", "lots"]) {
      const r = cli("ingest", "--max-frames", bad, "nope.mp4");
      expect(r.status).not.toBe(0);
      expect(r.stderr).toMatch(/max-frames must be a whole number from 1 to 20/);
    }
    expect(cli("reextract", "--max-frames", "25").stderr).toMatch(/whole number from 1 to 20/);
  });

  it("REST API validates maxFrames on ingest, batch ingest and re-extract, and reports the cap", async () => {
    await seed(store, [A]);
    const app = createApp({ store, uiDir: null, env: { VIDEO_2_VINTED_PROVIDER: "mock" } });
    const call = async (method: string, url: string, body?: unknown) => {
      const res = await app.request(url, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { "content-type": "application/json" } });
      return { status: res.status, json: (await res.json()) as Json };
    };
    for (const maxFrames of [0, 21, 2.5]) {
      for (const [url, body] of [
        ["/api/sessions/ingest", { path: "/x.mp4", options: { maxFrames } }],
        ["/api/batches", { paths: ["/x.mp4"], options: { maxFrames } }],
        ["/api/sessions/s-cap-0001/reextract", { options: { maxFrames } }],
      ] as const) {
        const r = await call("POST", url, body);
        expect(r.status).toBe(400);
        expect(r.json.error.code).toBe("validation_error");
      }
    }
    const form = new FormData();
    form.set("path", "/x.mp4");
    form.set("options", JSON.stringify({ maxFrames: 30 }));
    expect((await app.request("/api/sessions/ingest", { method: "POST", body: form })).status).toBe(400);
    const s = await call("GET", "/api/sessions/s-cap-0001");
    expect(s.json.session.photoCap).toBe(5);
    expect(s.json.session.options.maxFrames).toBe(5);
  });
});

describe("photo cap: merge, selection, split", () => {
  it("merging 4 + 4 photos keeps at most the cap, preferring the sharpest / most spread frames", async () => {
    const s = await seed(store, [A, B]);
    const merged = mergeItems(s, "it-0", "it-1");
    expect(merged.frames).toHaveLength(8); // nothing removed: over-cap frames are only deselected
    expect(merged.frames.map((f) => f.id)).toEqual(["f-0-0", "f-0-1", "f-0-2", "f-0-3", "f-1-0", "f-1-1", "f-1-2", "f-1-3"]);
    const kept = merged.frames.filter((f) => f.selected);
    expect(kept).toHaveLength(5);
    // The five sharpest: 900, 800, 700, 600, 500 — and both source items are represented.
    expect(kept.map((f) => f.sharpness).sort((a, b) => b - a)).toEqual([900, 800, 700, 600, 500]);
    expect(new Set(kept.map((f) => f.id.slice(0, 3)))).toEqual(new Set(["f-0", "f-1"]));

    // Persisted through the store: the dropped frames' files are still on disk (still referenced).
    const after = await store.update(s.id, (x) => void mergeItems(x, "it-0", "it-1"));
    for (const f of after.items[0]!.frames) expect(existsSync(store.framePath(s.id, f.filename))).toBe(true);
    expect(readdirSync(store.framesDir(s.id))).toHaveLength(8);
  });

  it("time spread wins over a near-duplicate burst; frames the user dropped stay dropped", () => {
    const burst: Item = {
      id: "x",
      index: 0,
      startSec: 0,
      endSec: 10,
      status: "pending",
      frames: [
        ...[1.0, 1.05, 1.1, 1.15, 1.2, 1.25].map((t, j) => ({ id: `b${j}`, filename: `b${j}.jpg`, timestampSec: t, sharpness: 1000 - j, selected: true, order: j, role: "photo" as const })),
        { id: "late", filename: "late.jpg", timestampSec: 9, sharpness: 700, selected: true, order: 6, role: "photo" as const },
        { id: "off", filename: "off.jpg", timestampSec: 5, sharpness: 5000, selected: false, order: 7, role: "photo" as const },
      ],
      draft: null,
      edits: {},
      aiProvider: null,
      analyzedAt: null,
      error: null,
      results: [],
      updatedAt: "",
    };
    expect(enforcePhotoCap(burst, 3)).toHaveLength(4);
    const kept = burst.frames.filter((f) => f.selected).map((f) => f.id);
    expect(kept).toContain("late"); // the distinct frame survives against sharper near-duplicates
    expect(kept).not.toContain("off"); // never re-selects a frame the user dropped
    expect(kept).toHaveLength(3);
    expect(enforcePhotoCap(burst, 3)).toEqual([]); // idempotent
  });

  it("merge respects the user's explicit selection (deselected frames are never re-selected)", async () => {
    const s = await seed(store, [A.map((f) => (f.sharp === 900 ? { ...f, selected: false } : f)), B]);
    const merged = mergeItems(s, "it-1", "it-0");
    expect(merged.frames.find((f) => f.sharpness === 900)!.selected).toBe(false);
    expect(merged.frames.filter((f) => f.selected).map((f) => f.sharpness).sort((a, b) => b - a)).toEqual([800, 700, 600, 500, 400]);
  });

  it("manual selection cannot exceed the cap (422 photo_cap); swaps and deselects are fine", async () => {
    const s = await seed(store, [A, B]);
    await store.update(s.id, (x) => void mergeItems(x, "it-0", "it-1"));
    const app = createApp({ store, uiDir: null, env: { VIDEO_2_VINTED_PROVIDER: "mock" } });
    const patch = async (body: unknown) => {
      const res = await app.request(`/api/sessions/${s.id}/items/it-0`, { method: "PATCH", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
      return { status: res.status, json: (await res.json()) as Json };
    };
    const current = (await store.get(s.id)).items[0]!;
    const off = current.frames.filter((f) => !f.selected).map((f) => f.id);
    const on = current.frames.filter((f) => f.selected).map((f) => f.id);
    const refused = await patch({ frames: [{ id: off[0], selected: true }] });
    expect(refused.status).toBe(422);
    expect(refused.json.error).toMatchObject({ code: "photo_cap", details: { cap: 5, selected: 5, requested: 6 } });
    expect(selectedIds((await store.get(s.id)).items[0]!)).toEqual([...on].sort()); // nothing changed
    // Swap in one patch: stays at the cap.
    const swapped = await patch({ frames: [{ id: on[0], selected: false }, { id: off[0], selected: true }] });
    expect(swapped.status).toBe(200);
    expect(swapped.json.session.items[0].frames.filter((f: Json) => f.selected)).toHaveLength(5);
    expect((await patch({ frames: [{ id: on[1], selected: false }] })).status).toBe(200);
    expect((await patch({ frames: [{ id: off[1], selected: true }] })).status).toBe(200);
    expect((await patch({ frames: [{ id: off[2], selected: true }] })).status).toBe(422);
  });

  it("label crops don't count as listing photos unless selected, and then they count", async () => {
    const s = await seed(store, [[...A, { t: 1.9, sharp: 50 }, { t: 1.6, sharp: 900, role: "label" }, { t: 2.0, sharp: 700, role: "label" }]]);
    const item = s.items[0]!;
    expect(item.frames.filter((f) => f.selected)).toHaveLength(5);
    expect(approvalProblems(item, photoCap(s))).toEqual([]);
    expect(() => applyItemPatch(s, "it-0", { frames: [{ id: "f-0-5", selected: true }] })).toThrow(/At most 5 photos/);
    applyItemPatch(s, "it-0", { frames: [{ id: "f-0-4", selected: false }, { id: "f-0-5", selected: true }] });
    expect(listingFrames(item, photoCap(s)).map((f) => f.role)).toEqual(["photo", "photo", "photo", "photo", "label"]);
    // Merging two items with labels: label crops survive (unselected), only selections are capped.
    const two = await seed(store, [[...A, { t: 1.6, sharp: 900, role: "label" }], [...B, { t: 4.2, sharp: 800, role: "label" }]], { id: "s-cap-0002" });
    const merged = mergeItems(two, "it-0", "it-1");
    expect(merged.frames.filter((f) => f.role === "label")).toHaveLength(2);
    expect(merged.frames.filter((f) => f.selected)).toHaveLength(5);
  });

  it("split applies the cap to items stored with more selections than allowed", async () => {
    const s = await seed(store, [[...A, ...B]], { options: { maxFrames: 3 } });
    const [a, b] = splitItem(s, "it-0", { atSec: 3 });
    expect(a.frames.filter((f) => f.selected)).toHaveLength(3);
    expect(b.frames.filter((f) => f.selected)).toHaveLength(3);
    expect(a.frames).toHaveLength(4);
  });
});

describe("photo cap: old sessions, export and listing", () => {
  it("old sessions over the cap still load; approval is blocked, export/plan are limited to the cap", async () => {
    // Stored before the cap existed: maxFrames 4, an approved merged item with 8 selected photos.
    const s = await seed(store, [[...A, ...B], A], { options: { maxFrames: 4 }, status: "approved" });
    expect(s.items[0]!.frames.filter((f) => f.selected)).toHaveLength(8);
    expect(photoCap(s)).toBe(4);
    expect(approvalProblems(s.items[0]!, 4)).toContain("8 photos selected but the max per item is 4 (deselect 4)");
    // Re-approving is refused until the selection is within the cap (the gate is never weakened).
    expect(() => applyItemPatch(structuredClone(s), "it-0", { status: "approved" })).toThrow(/Cannot approve item/);

    const exportDir = path.join(store.dataDir, "exports");
    const out = await runLister(store, s.id, new ExportAdapter({ outDir: exportDir }), { keepStatus: true });
    expect(out.results.every((r) => r.ok)).toBe(true);
    const r0 = out.results.find((r) => r.itemId === "it-0")!;
    expect(readdirSync(r0.outputDir!).filter((f) => f.endsWith(".jpg"))).toEqual(["01.jpg", "02.jpg", "03.jpg", "04.jpg"]);
    expect(r0.notes.join(" ")).toMatch(/4 selected photo\(s\) over the max of 4 per item were not exported/);
    const plan = buildListingPlan(store, s, s.items[0]!, "https://www.vinted.com");
    expect(plan.photos).toHaveLength(4);
    expect(plan.warnings.join(" ")).toMatch(/8 photos selected; only the first 4/);
    expect(buildListingPlan(store, s, s.items[1]!, "https://www.vinted.com").photos).toHaveLength(4);
    const dry = await runLister(store, s.id, new VintedPlaywrightLister({ mode: "dry-run", launch: () => { throw new Error("no browser in dry-run"); } }));
    for (const r of dry.results) expect((r.plan as { photos: unknown[] }).photos.length).toBeLessThanOrEqual(4);

    // Selecting more stays refused; deselecting is always allowed; merge trims to the cap.
    await store.update(s.id, (x) => void (x.items[0]!.status = "pending"));
    await expect(store.update(s.id, (x) => void applyItemPatch(x, "it-0", { frames: [{ id: "f-0-0", selected: false }, { id: "f-0-7", selected: true }] }))).resolves.toBeTruthy();
    const down = await store.update(s.id, (x) => void applyItemPatch(x, "it-0", { frames: [{ id: "f-0-1", selected: false }] }));
    expect(down.items[0]!.frames.filter((f) => f.selected)).toHaveLength(6);
    await expect(store.update(s.id, (x) => void applyItemPatch(x, "it-0", { frames: [{ id: "f-0-0", selected: true }] }))).rejects.toMatchObject({ status: 422, code: "photo_cap" });
    const merged = await store.update(s.id, (x) => void mergeItems(x, "it-0", "it-1"));
    expect(merged.items[0]!.frames.filter((f) => f.selected)).toHaveLength(4);
  });

  it("sessions stored without maxFrames load with the default cap of 5", async () => {
    const s = await seed(store, [[...A, ...B]], { options: { dropMaxFrames: true } });
    expect(s.options.maxFrames).toBe(5);
    expect(listingFrames(s.items[0]!, photoCap(s))).toHaveLength(5);
  });
});

describe("photo cap: extraction and re-extract (real video)", () => {
  let video: ReturnType<typeof generateSyntheticItemsVideo>;
  beforeAll(async () => {
    video = generateSyntheticItemsVideo(await tempDir("v2v-cap-video-"));
  });

  it("extracts 5 photos per item by default; re-extract never exceeds the cap", async () => {
    const opts = { crop: false, straighten: false, normalize: false, labelCrops: false };
    const s = await ingestVideo(store, { videoPath: video.path, options: opts });
    expect(s.options.maxFrames).toBe(5);
    for (const it of s.items) {
      expect(it.frames.filter((f) => f.role === "photo")).toHaveLength(5);
      expect(it.frames.every((f) => f.selected)).toBe(true);
    }
    const [a] = s.items;
    // Item mode can lower, but not raise, the session cap.
    await expect(reextractSession(store, s.id, { itemIds: [a!.id], options: { maxFrames: 6 } })).rejects.toMatchObject({ status: 422, code: "photo_cap" });
    const lowered = await reextractSession(store, s.id, { itemIds: [a!.id], options: { maxFrames: 3 } });
    expect(lowered.session.items[0]!.frames).toHaveLength(3);
    expect(lowered.session.options.maxFrames).toBe(5);

    // Approve item 1, then re-extract the session with a lower cap: open items comply, the frozen approved
    // item keeps its 5 photos but export/listing only use 2.
    await store.update(s.id, (x) => {
      applyItemPatch(x, x.items[1]!.id, { fields: { title: "T", description: "D", proposedPrice: { min: 1, recommended: 2, max: 3, currency: "EUR" } }, status: "approved" });
    });
    const out = await reextractSession(store, s.id, { options: { maxFrames: 2 } });
    expect(out.frozen).toEqual([s.items[1]!.id]);
    expect(photoCap(out.session)).toBe(2);
    for (const it of out.session.items) {
      if (it.status === "approved") expect(it.frames.filter((f) => f.selected)).toHaveLength(5);
      else expect(it.frames.filter((f) => f.selected).length).toBeLessThanOrEqual(2);
    }
    const exp = await runLister(store, s.id, new ExportAdapter({ outDir: path.join(store.dataDir, "exports") }));
    expect(exp.results).toHaveLength(1);
    expect(readdirSync(exp.results[0]!.outputDir!).filter((f) => f.endsWith(".jpg"))).toHaveLength(2);
    // Raising the cap again via session re-extract is allowed.
    const raised = await reextractSession(store, s.id, { options: { maxFrames: 4 } });
    expect(photoCap(raised.session)).toBe(4);
    for (const it of raised.session.items) expect(it.frames.filter((f) => f.selected).length).toBeLessThanOrEqual(it.status === "exported" ? 5 : 4);
  });
});
