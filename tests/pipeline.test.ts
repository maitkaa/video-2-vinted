import { existsSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { extractItems, ingestVideo, laplacianVariance, frameDifference, pickSharpest, probeVideo, segmentStable } from "../src/pipeline/index.js";
import { WorkspaceStore } from "../src/store/store.js";
import { generateSyntheticItemsVideo } from "./helpers/synthetic-video.js";
import { tempDir } from "./helpers/seed.js";

const segOpts = { sampleFps: 4, motionThreshold: 0.06, driftThreshold: 0.12, minStableSec: 1.5, mergeSimilar: true };

function solid(value: number, size = 64): Uint8Array {
  return new Uint8Array(size).fill(value);
}

describe("motion analysis (pure)", () => {
  it("frameDifference is 0 for identical frames and 1 for black vs white", () => {
    expect(frameDifference(solid(10), solid(10))).toBe(0);
    expect(frameDifference(solid(0), solid(255))).toBe(1);
    expect(frameDifference(solid(0), solid(51))).toBeCloseTo(0.2, 5);
    expect(() => frameDifference(solid(0, 4), solid(0, 8))).toThrow();
  });

  it("segments still runs separated by motion and drops runs shorter than minStableSec", () => {
    // 4 fps: 8 still frames (A), 3 moving frames, 3 still frames (B, too short), 3 moving, 8 still (C)
    const frames: Uint8Array[] = [];
    const push = (v: number, n: number) => {
      for (let i = 0; i < n; i++) frames.push(solid(v));
    };
    const moving = (n: number) => {
      for (let i = 0; i < n; i++) frames.push(solid(i % 2 ? 250 : 0));
    };
    push(50, 8);
    moving(3);
    push(120, 3);
    moving(3);
    push(200, 8);
    const segs = segmentStable(frames, segOpts);
    expect(segs).toHaveLength(2);
    expect(segs[0]).toMatchObject({ startIndex: 0, endIndex: 7, startSec: 0, endSec: 1.75 });
    expect(segs[1]!.startIndex).toBe(17);
    expect(segs[1]!.endSec - segs[1]!.startSec).toBeCloseTo(1.75);
  });

  it("splits slow drift and merges identical neighbours", () => {
    // Slow drift: +3 grey levels per frame (each step < threshold, total drift >> driftThreshold)
    const drift = Array.from({ length: 40 }, (_, i) => solid(i * 3));
    expect(segmentStable(drift, { ...segOpts, minStableSec: 0.5 }).length).toBeGreaterThan(1);
    // Same item, hand passes briefly in between → merged into one segment
    const frames = [...Array(6).fill(solid(80)), solid(250), solid(0), ...Array(6).fill(solid(80))] as Uint8Array[];
    expect(segmentStable(frames, { ...segOpts, minStableSec: 1 })).toHaveLength(1);
    expect(segmentStable(frames, { ...segOpts, minStableSec: 1, mergeSimilar: false })).toHaveLength(2);
  });
});

describe("sharpness (Laplacian variance)", () => {
  const w = 64;
  const h = 64;
  const checker = new Uint8Array(w * h).map((_, i) => (((i % w) >> 2) + ((Math.floor(i / w)) >> 2)) % 2 ? 230 : 20);
  const boxBlur = (src: Uint8Array) => {
    const out = new Uint8Array(src.length);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        let s = 0;
        let n = 0;
        for (let dy = -2; dy <= 2; dy++)
          for (let dx = -2; dx <= 2; dx++) {
            const yy = y + dy;
            const xx = x + dx;
            if (yy >= 0 && yy < h && xx >= 0 && xx < w) {
              s += src[yy * w + xx]!;
              n++;
            }
          }
        out[y * w + x] = Math.round(s / n);
      }
    return out;
  };

  it("scores sharp textures far above blurred ones and flat images at zero", () => {
    const sharp = laplacianVariance(checker, w, h);
    const blurred = laplacianVariance(boxBlur(checker), w, h);
    expect(sharp).toBeGreaterThan(blurred * 5);
    expect(laplacianVariance(new Uint8Array(w * h).fill(128), w, h)).toBe(0);
    expect(laplacianVariance(new Uint8Array(4), 2, 2)).toBe(0);
  });

  it("pickSharpest keeps the sharpest frames with temporal spread, sharpest first", () => {
    const c = [
      { t: 1.0, sharpness: 100 },
      { t: 1.1, sharpness: 99 },
      { t: 1.5, sharpness: 98 },
      { t: 2.0, sharpness: 97 },
      { t: 0.5, sharpness: 10 },
    ];
    const picked = pickSharpest(c, 3, 0.3);
    expect(picked.map((p) => p.t)).toEqual([1.0, 1.5, 2.0]);
    expect(pickSharpest(c, 5, 0.3)).toHaveLength(5);
  });
});

describe("ffmpeg pipeline on a synthetic multi-item video", () => {
  let dir: string;
  let video: ReturnType<typeof generateSyntheticItemsVideo>;

  beforeAll(async () => {
    dir = await tempDir("v2v-pipeline-");
    video = generateSyntheticItemsVideo(dir, { holdSec: 2, transitionSec: 1, blurLeadSec: 0.5 });
  });

  it("probes duration, fps and resolution with ffprobe", async () => {
    const p = await probeVideo(video.path);
    expect(p.durationSec).toBeGreaterThan(9.5);
    expect(p.durationSec).toBeLessThan(10.6);
    expect(p.fps).toBeCloseTo(25, 0);
    expect(p.width).toBe(320);
    expect(p.height).toBe(240);
  });

  it("detects exactly 3 items with sharp JPG frames and rejects blurred frames", async () => {
    const framesDir = path.join(dir, "frames");
    const result = await extractItems(video.path, framesDir, { maxFrames: 4 });
    expect(result.items).toHaveLength(3);

    for (const [i, item] of result.items.entries()) {
      const truth = video.timeline[i]!;
      // Detected interval lies within the true hold (± one sample period).
      expect(item.startSec).toBeGreaterThanOrEqual(truth.startSec - 0.26);
      expect(item.endSec).toBeLessThanOrEqual(truth.endSec + 0.26);
      expect(item.endSec - item.startSec).toBeGreaterThanOrEqual(1.5);

      expect(item.frames).toHaveLength(4);
      expect(item.frames.map((f) => f.order)).toEqual([0, 1, 2, 3]);
      expect(item.frames.every((f) => f.selected)).toBe(true);
      // Sharpest first.
      const sharp = item.frames.map((f) => f.sharpness);
      expect([...sharp].sort((a, b) => b - a)).toEqual(sharp);

      const blurred = item.candidates.filter((c) => c.timestampSec < truth.sharpFromSec - 0.02);
      expect(blurred.length).toBeGreaterThan(0);
      const maxBlurred = Math.max(...blurred.map((c) => c.sharpness));
      for (const f of item.frames) {
        // Every kept frame is from the in-focus part and much sharper than any defocused candidate.
        expect(f.timestampSec).toBeGreaterThanOrEqual(truth.sharpFromSec - 0.02);
        expect(f.sharpness).toBeGreaterThan(maxBlurred * 2);
        const file = path.join(framesDir, f.filename);
        expect(existsSync(file)).toBe(true);
        const bytes = readFileSync(file);
        expect(bytes[0]).toBe(0xff); // JPEG SOI marker
        expect(bytes[1]).toBe(0xd8);
      }
      // Non-kept candidates were cleaned up.
      expect(item.candidates.filter((c) => c.kept)).toHaveLength(4);
    }
  });

  it("respects maxFrames and minStableSec options", async () => {
    const two = await extractItems(video.path, path.join(dir, "frames-2"), { maxFrames: 2 });
    expect(two.items.every((it) => it.frames.length === 2)).toBe(true);
    const strict = await extractItems(video.path, path.join(dir, "frames-strict"), { minStableSec: 3 });
    expect(strict.items).toHaveLength(0);
  });

  it("ingests into the workspace store as a persisted session", async () => {
    const store = new WorkspaceStore(path.join(dir, "data"));
    const session = await ingestVideo(store, { videoPath: video.path, name: "Synthetic haul" });
    expect(session.items).toHaveLength(3);
    expect(session.items.every((i) => i.status === "pending" && i.draft === null)).toBe(true);
    const reloaded = await store.get(session.id);
    expect(reloaded.name).toBe("Synthetic haul");
    expect(reloaded.video.width).toBe(320);
    for (const item of reloaded.items) for (const f of item.frames) expect(existsSync(store.framePath(session.id, f.filename))).toBe(true);
  });

  it("fails clearly on missing or non-video files", async () => {
    await expect(extractItems(path.join(dir, "nope.mp4"), path.join(dir, "x"))).rejects.toThrow(/not found/i);
    const bogus = path.join(dir, "bogus.mp4");
    await writeFile(bogus, "not a video");
    await expect(probeVideo(bogus)).rejects.toThrow();
  });
});
