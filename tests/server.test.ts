import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { WorkspaceStore } from "../src/store/store.js";
import type { ListingAdapter } from "../src/listers/types.js";
import { assertApproved } from "../src/store/operations.js";
import { generateSyntheticItemsVideo } from "./helpers/synthetic-video.js";
import { seedSession, tempDir } from "./helpers/seed.js";

type Json = any;

let dir: string;
let store: WorkspaceStore;
let app: ReturnType<typeof createApp>;
let exportDir: string;
const SID = "s-test-0001";
const fakeListerCalls: string[][] = [];

/** Fake browser lister: obeys the hard gate and "submits" every item. */
const fakeLister = (mode: string): ListingAdapter => ({
  name: "fake-browser",
  mode,
  async listItems(_ctx, items) {
    assertApproved(items);
    fakeListerCalls.push(items.map((i) => i.id));
    return items.map((i) => ({ itemId: i.id, adapter: "fake-browser", mode, ok: true, status: "submitted_by_user" as const, message: "ok", notes: [], at: new Date().toISOString() }));
  },
});

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const init: RequestInit = { method };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  const res = await app.request(url, init);
  const text = await res.text();
  let json: Json = text;
  try {
    json = JSON.parse(text);
  } catch {
    // non-JSON (e.g. images)
  }
  return { status: res.status, json };
}

const item = (json: Json, id: string) => json.session.items.find((i: Json) => i.id === id);

beforeEach(async () => {
  dir = await tempDir("v2v-server-");
  exportDir = path.join(dir, "exports");
  store = new WorkspaceStore(path.join(dir, "data"));
  await seedSession(store, { itemCount: 3 });
  app = createApp({ store, uiDir: null, exportDir, env: { VIDEO_2_VINTED_PROVIDER: "mock" }, listerFactory: fakeLister });
});

describe("REST API: sessions & health", () => {
  it("GET /api/health reports providers (mock configured, keyed providers not)", async () => {
    const { status, json } = await call("GET", "/api/health");
    expect(status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.defaultProvider).toBe("mock");
    expect(json.providers.find((p: Json) => p.name === "openai").configured).toBe(false);
    expect(json.providers.find((p: Json) => p.name === "mock").configured).toBe(true);
  });

  it("lists and fetches sessions; unknown ids give 404", async () => {
    const list = await call("GET", "/api/sessions");
    expect(list.json.sessions).toHaveLength(1);
    expect(list.json.sessions[0]).toMatchObject({ id: SID, itemCount: 3, counts: { pending: 3 } });
    const one = await call("GET", `/api/sessions/${SID}`);
    expect(one.json.session.items).toHaveLength(3);
    expect(one.json.session.items[0].approvalProblems).toContain("title is empty");
    expect((await call("GET", "/api/sessions/s-nope")).status).toBe(404);
    expect((await call("GET", "/api/sessions/..%2F..%2Fetc")).status).toBeGreaterThanOrEqual(400);
    expect((await call("GET", "/api/unknown")).status).toBe(404);
  });

  it("serves frame JPGs and rejects path traversal", async () => {
    const res = await app.request(`/api/sessions/${SID}/frames/frame-0-0.jpg`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xd8]);
    expect((await app.request(`/api/sessions/${SID}/frames/missing.jpg`)).status).toBe(404);
    expect((await app.request(`/api/sessions/${SID}/frames/..%2Fsession.json`)).status).toBe(400);
  });
});

describe("REST API: review editing", () => {
  it("edits draft fields with normalization and validation", async () => {
    const r = await call("PATCH", `/api/sessions/${SID}/items/it-0`, {
      fields: { title: "  Red dress  ", description: "Lovely", condition: "very_good", proposedPrice: { min: 30, recommended: 10, max: 20, currency: "EUR" } },
    });
    expect(r.status).toBe(200);
    const it0 = item(r.json, "it-0");
    expect(it0.edits.title).toBe("  Red dress  ");
    expect(it0.listing.title).toBe("Red dress");
    expect(it0.listing.proposedPrice).toEqual({ min: 10, recommended: 20, max: 30, currency: "EUR" });
    expect((await call("PATCH", `/api/sessions/${SID}/items/it-0`, { fields: { condition: "mint" } })).status).toBe(400);
    expect((await call("PATCH", `/api/sessions/${SID}/items/it-0`, { bogus: true })).status).toBe(400);
    expect((await call("PATCH", `/api/sessions/${SID}/items/it-x`, { status: "rejected" })).status).toBe(404);
    // Persisted to disk.
    expect((await store.get(SID)).items[0]!.edits.title).toBe("  Red dress  ");
  });

  it("toggles frame selection and reorders frames", async () => {
    let r = await call("PATCH", `/api/sessions/${SID}/items/it-1`, { frames: [{ id: "f-1-0", selected: false }] });
    expect(item(r.json, "it-1").frames.find((f: Json) => f.id === "f-1-0").selected).toBe(false);

    r = await call("PATCH", `/api/sessions/${SID}/items/it-1`, { frameOrder: ["f-1-2", "f-1-0", "f-1-1"] });
    const order = (json: Json) => [...item(json, "it-1").frames].sort((a: Json, b: Json) => a.order - b.order).map((f: Json) => f.id);
    expect(order(r.json)).toEqual(["f-1-2", "f-1-0", "f-1-1"]);

    r = await call("PATCH", `/api/sessions/${SID}/items/it-1`, { moveFrame: { id: "f-1-1", delta: -1 } });
    expect(order(r.json)).toEqual(["f-1-2", "f-1-1", "f-1-0"]);

    expect((await call("PATCH", `/api/sessions/${SID}/items/it-1`, { frameOrder: ["f-1-2", "f-1-2", "f-1-1"] })).status).toBe(400);
    expect((await call("PATCH", `/api/sessions/${SID}/items/it-1`, { frames: [{ id: "nope", selected: true }] })).status).toBe(404);
  });

  it("splits an item at a frame index or timestamp", async () => {
    const r = await call("POST", `/api/sessions/${SID}/items/it-0/split`, { atFrameIndex: 1 });
    expect(r.status).toBe(200);
    expect(r.json.session.items).toHaveLength(4);
    const [a, b] = r.json.itemIds;
    expect(a).toBe("it-0");
    expect(item(r.json, a).frames.map((f: Json) => f.id)).toEqual(["f-0-0"]);
    expect(item(r.json, b).frames.map((f: Json) => f.id)).toEqual(["f-0-1", "f-0-2"]);
    expect(item(r.json, b).startSec).toBe(2);
    expect(r.json.session.items.map((i: Json) => i.index)).toEqual([0, 1, 2, 3]);
    expect(r.json.session.items[1].id).toBe(b);

    const byTime = await call("POST", `/api/sessions/${SID}/items/${b}/split`, { atSec: 2.25 });
    expect(byTime.status).toBe(200);
    expect(byTime.json.session.items).toHaveLength(5);

    expect((await call("POST", `/api/sessions/${SID}/items/it-1/split`, { atFrameIndex: 0 })).status).toBe(400);
    expect((await call("POST", `/api/sessions/${SID}/items/it-1/split`, { atSec: 100 })).status).toBe(400);
    expect((await call("POST", `/api/sessions/${SID}/items/it-1/split`, {})).status).toBe(400);
  });

  it("merges two adjacent items (and refuses non-adjacent ones)", async () => {
    expect((await call("POST", `/api/sessions/${SID}/items/merge`, { itemIds: ["it-0", "it-2"] })).status).toBe(400);
    const r = await call("POST", `/api/sessions/${SID}/items/merge`, { itemIds: ["it-1", "it-0"] });
    expect(r.status).toBe(200);
    expect(r.json.session.items).toHaveLength(2);
    const merged = item(r.json, "it-0");
    expect(merged.frames).toHaveLength(6);
    expect(merged.startSec).toBe(1);
    expect(merged.endSec).toBe(6);
    expect([...merged.frames].sort((a: Json, b: Json) => a.order - b.order).map((f: Json) => f.id)).toEqual(["f-0-0", "f-0-1", "f-0-2", "f-1-0", "f-1-1", "f-1-2"]);
    expect(r.json.session.items[1]).toMatchObject({ id: "it-2", index: 1 });
  });

  it("approves only complete items, rejects, and re-pends approved items on edit", async () => {
    const noDraft = await call("PATCH", `/api/sessions/${SID}/items/it-0`, { status: "approved" });
    expect(noDraft.status).toBe(422);
    expect(noDraft.json.error.code).toBe("not_approvable");

    const analyzed = await call("POST", `/api/sessions/${SID}/analyze`, { provider: "mock" });
    expect(analyzed.status).toBe(200);
    expect(analyzed.json.analyzed).toHaveLength(3);
    expect(analyzed.json.session.items.every((i: Json) => i.draft && i.listing)).toBe(true);

    let r = await call("PATCH", `/api/sessions/${SID}/items/it-0`, { fields: { title: "Final title" }, status: "approved" });
    expect(r.status).toBe(200);
    expect(item(r.json, "it-0")).toMatchObject({ status: "approved", listing: { title: "Final title" } });

    r = await call("PATCH", `/api/sessions/${SID}/items/it-1`, { status: "rejected" });
    expect(item(r.json, "it-1").status).toBe("rejected");

    r = await call("PATCH", `/api/sessions/${SID}/items/it-0`, { fields: { description: "changed after approval" } });
    expect(item(r.json, "it-0").status).toBe("pending");

    // Missing API key for a BYOK provider is a clear 400, not a crash.
    const noKey = await call("POST", `/api/sessions/${SID}/analyze`, { provider: "openai" });
    expect(noKey.status).toBe(400);
    expect(noKey.json.error.code).toBe("missing_api_key");
  });
});

describe("REST API: hard approval gate on export & list", () => {
  async function approve(ids: string[]) {
    await call("POST", `/api/sessions/${SID}/analyze`, { provider: "mock" });
    for (const id of ids) expect((await call("PATCH", `/api/sessions/${SID}/items/${id}`, { status: "approved" })).status).toBe(200);
  }

  it("refuses export & list when nothing is approved", async () => {
    await call("POST", `/api/sessions/${SID}/analyze`, { provider: "mock" });
    const ex = await call("POST", `/api/sessions/${SID}/export`, {});
    expect(ex.status).toBe(400);
    expect(ex.json.error.code).toBe("no_approved_items");
    for (const mode of ["dry-run", "assisted", "draft"]) {
      const li = await call("POST", `/api/sessions/${SID}/list`, { mode });
      expect(li.status).toBe(400);
    }
    expect(existsSync(exportDir)).toBe(false);
    expect(fakeListerCalls).toHaveLength(0);
  });

  it("refuses explicitly requested unapproved items", async () => {
    await approve(["it-0"]);
    await call("PATCH", `/api/sessions/${SID}/items/it-2`, { status: "rejected" });
    for (const ids of [["it-1"], ["it-0", "it-2"]]) {
      const ex = await call("POST", `/api/sessions/${SID}/export`, { itemIds: ids });
      expect(ex.status).toBe(400);
      expect(ex.json.error.code).toBe("not_approved");
      const li = await call("POST", `/api/sessions/${SID}/list`, { mode: "dry-run", itemIds: ids });
      expect(li.status).toBe(400);
      expect(li.json.error.code).toBe("not_approved");
    }
    expect(existsSync(exportDir)).toBe(false);
  });

  it("exports only approved items and marks them exported", async () => {
    await approve(["it-0", "it-2"]);
    const r = await call("POST", `/api/sessions/${SID}/export`, {});
    expect(r.status).toBe(200);
    expect(r.json.results.map((x: Json) => x.itemId)).toEqual(["it-0", "it-2"]);
    expect(r.json.results.every((x: Json) => x.ok && x.status === "exported")).toBe(true);
    expect(item(r.json, "it-0").status).toBe("exported");
    expect(item(r.json, "it-1").status).toBe("pending");
    const outDir = r.json.results[0].outputDir as string;
    expect(outDir.startsWith(path.join(exportDir, SID))).toBe(true);
    expect(JSON.parse(readFileSync(path.join(outDir, "listing.json"), "utf8")).itemId).toBe("it-0");
    // Exported items are no longer "approved" → listing them is refused.
    expect((await call("POST", `/api/sessions/${SID}/list`, { mode: "dry-run", itemIds: ["it-0"] })).status).toBe(400);
    // Exported items are locked against edits.
    expect((await call("PATCH", `/api/sessions/${SID}/items/it-0`, { fields: { title: "x" } })).status).toBe(409);
  });

  it("dry-run list returns a plan for approved items only", async () => {
    // Real Vinted lister (dry-run never launches a browser).
    app = createApp({ store, uiDir: null, exportDir, env: {} });
    await approve(["it-1"]);
    const r = await call("POST", `/api/sessions/${SID}/list`, { mode: "dry-run", domain: "vinted.lt" });
    expect(r.status).toBe(200);
    expect(r.json.results).toHaveLength(1);
    expect(r.json.results[0]).toMatchObject({ itemId: "it-1", ok: true, status: "planned" });
    expect(r.json.results[0].plan.url).toBe("https://vinted.lt/items/new");
    expect(item(r.json, "it-1").status).toBe("approved");
  });

  it("assisted/draft listing runs as a background job and marks submitted items listed", async () => {
    await approve(["it-0", "it-1"]);
    const r = await call("POST", `/api/sessions/${SID}/list`, { mode: "assisted" });
    expect(r.status).toBe(202);
    let job = r.json.job;
    for (let i = 0; i < 50 && job.status === "running"; i++) {
      await new Promise((res) => setTimeout(res, 20));
      job = (await call("GET", `/api/jobs/${job.id}`)).json.job;
    }
    expect(job.status).toBe("done");
    expect(fakeListerCalls.at(-1)).toEqual(["it-0", "it-1"]);
    const s = await call("GET", `/api/sessions/${SID}`);
    expect(item(s.json, "it-0").status).toBe("listed");
    expect(item(s.json, "it-2").status).toBe("pending");
    expect((await call("GET", "/api/jobs/job-nope")).status).toBe(404);
  });
});

describe("REST API: ingest", () => {
  let video: { path: string };
  beforeAll(async () => {
    video = generateSyntheticItemsVideo(await tempDir("v2v-server-video-"));
  });

  it("ingests a local path with auto-analyze", async () => {
    const r = await call("POST", "/api/sessions/ingest", { path: video.path, name: "Path ingest", analyze: true, provider: "mock", hints: { language: "lt" } });
    expect(r.status).toBe(201);
    expect(r.json.session.items).toHaveLength(3);
    expect(r.json.analysis.analyzed).toBe(3);
    expect(r.json.session.items[0].listing.language).toBe("lt");
    expect(r.json.session.video.path).toBe(video.path);
  });

  it("ingests a multipart upload (stored inside the session dir)", async () => {
    const form = new FormData();
    form.set("video", new Blob([readFileSync(video.path)], { type: "video/mp4" }), "haul.mp4");
    form.set("options", JSON.stringify({ maxFrames: 2 }));
    const r = await call("POST", "/api/sessions/ingest", form);
    expect(r.status).toBe(201);
    expect(r.json.session.video.originalName).toBe("haul.mp4");
    expect(r.json.session.video.path).toBe(path.join(store.sessionDir(r.json.session.id), "source.mp4"));
    expect(r.json.session.items.every((i: Json) => i.frames.length === 2)).toBe(true);
    expect(r.json.analysis).toBeNull();
  });

  it("rejects missing files and missing input", async () => {
    expect((await call("POST", "/api/sessions/ingest", { path: path.join(dir, "missing.mp4") })).status).toBe(400);
    expect((await call("POST", "/api/sessions/ingest", {})).status).toBe(400);
    expect((await call("POST", "/api/sessions/ingest", new FormData())).status).toBe(400);
  });
});
