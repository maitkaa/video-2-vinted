import { mkdtemp, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WorkspaceStore } from "../../src/store/store.js";
import { ExtractOptionsSchema, normalizeDraft, type Item, type Session } from "../../src/types/index.js";
import { writeTestJpg } from "./synthetic-video.js";

export async function tempDir(prefix = "v2v-test-"): Promise<string> {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

const COLORS = ["0xcc3333", "0x33aa55", "0x3355cc", "0xccaa22", "0x9933cc", "0x22aaaa"];

/**
 * Seed a store with one session of `itemCount` items (3 real JPG frames each, no drafts unless `withDrafts`).
 * Item i covers [i*3+1, i*3+3] seconds; frames at +0.5/+1.0/+1.5 s with decreasing sharpness.
 */
export async function seedSession(store: WorkspaceStore, { itemCount = 3, withDrafts = false, id = "s-test-0001" } = {}): Promise<Session> {
  await store.init();
  const framesDir = store.framesDir(id);
  await mkdir(framesDir, { recursive: true });
  const now = new Date().toISOString();
  const items: Item[] = [];
  for (let i = 0; i < itemCount; i++) {
    const start = i * 3 + 1;
    const frames = [0.5, 1.0, 1.5].map((dt, j) => {
      const filename = `frame-${i}-${j}.jpg`;
      writeTestJpg(path.join(framesDir, filename), COLORS[(i + j) % COLORS.length]);
      return { id: `f-${i}-${j}`, filename, timestampSec: start + dt, sharpness: 900 - j * 100, selected: true, order: j, role: "photo" as const };
    });
    items.push({
      id: `it-${i}`,
      index: i,
      startSec: start,
      endSec: start + 2,
      status: "pending",
      frames,
      draft: withDrafts
        ? normalizeDraft({
            title: `Test item ${i + 1}`,
            description: `A lovely test item number ${i + 1}.`,
            brand: "Acme",
            category: "Women > Clothing > Dresses",
            size: "M",
            condition: "very_good",
            colors: ["Red"],
            materials: ["Cotton"],
            proposedPrice: { min: 8, recommended: 10 + i, max: 15 + i, currency: "EUR" },
            priceReasoning: "Test pricing",
            confidence: 0.8,
          })
        : null,
      edits: {},
      aiProvider: withDrafts ? "seed:test" : null,
      analyzedAt: withDrafts ? now : null,
      error: null,
      results: [],
      updatedAt: now,
    });
  }
  return store.create({
    version: 1,
    id,
    name: "Seeded session",
    createdAt: now,
    updatedAt: now,
    video: { path: "/nonexistent/seed.mp4", originalName: "seed.mp4", durationSec: itemCount * 3 + 1, fps: 25, width: 64, height: 48, codec: "h264", sizeBytes: 1 },
    options: ExtractOptionsSchema.parse({}),
    items,
    logs: [],
  });
}
