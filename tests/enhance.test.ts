import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { beforeAll, describe, expect, it } from "vitest";
import {
  applyTone,
  computeTone,
  decodeRgb,
  detectItem,
  detectLabelRegions,
  estimateSkew,
  extractItems,
  extractLabelCrops,
  processFrame,
  toGray,
  toneFilter,
  type EnhanceOptions,
  type RgbImage,
} from "../src/pipeline/index.js";
import type { Frame } from "../src/types/index.js";
import { generateSyntheticItemsVideo, tabletopTruth, writeTabletopImage, type TabletopOptions } from "./helpers/synthetic-video.js";
import { tempDir } from "./helpers/seed.js";

const ON: EnhanceOptions = { crop: true, cropMargin: 0.08, straighten: true, maxStraightenDeg: 15, normalize: true };
const SRC = { width: 640, height: 480 };

let dir: string;
let n = 0;
function scene(opts: TabletopOptions): string {
  return writeTabletopImage(path.join(dir, `scene-${n++}.jpg`), opts);
}
const sha = (file: string) => createHash("sha1").update(readFileSync(file)).digest("hex");

function regionStats(img: RgbImage, cx: number, cy: number, r: number) {
  let sr = 0;
  let sg = 0;
  let sb = 0;
  let k = 0;
  for (let y = Math.round(cy - r); y < cy + r; y++)
    for (let x = Math.round(cx - r); x < cx + r; x++) {
      const i = (y * img.width + x) * 3;
      sr += img.data[i]!;
      sg += img.data[i + 1]!;
      sb += img.data[i + 2]!;
      k++;
    }
  const [R, G, B] = [sr / k, sg / k, sb / k];
  const max = Math.max(R, G, B);
  const min = Math.min(R, G, B);
  let hue = 0;
  if (max > min) {
    if (max === R) hue = (60 * ((G - B) / (max - min)) + 360) % 360;
    else if (max === G) hue = 60 * ((B - R) / (max - min)) + 120;
    else hue = 60 * ((R - G) / (max - min)) + 240;
  }
  return { luma: 0.2126 * R + 0.7152 * G + 0.0722 * B, hue, sat: max > 0 ? (max - min) / max : 0 };
}

function meanLuma(img: RgbImage): number {
  let s = 0;
  for (let i = 0; i < img.data.length; i += 3) s += 0.2126 * img.data[i]! + 0.7152 * img.data[i + 1]! + 0.0722 * img.data[i + 2]!;
  return s / (img.data.length / 3);
}

beforeAll(async () => {
  dir = await tempDir("v2v-enhance-");
});

describe("item detection & straightening (pure TS on ffmpeg-decoded pixels)", () => {
  const cases: TabletopOptions[] = [
    { angleDeg: 0 },
    { angleDeg: 8, cx: 260, cy: 250 },
    { angleDeg: -11, cx: 380, cy: 230 },
    { angleDeg: 12.5, cx: 330, cy: 260, itemColor: "0x9a2b2b", itemWidth: 180, itemHeight: 240 },
    { angleDeg: -4, cx: 220, cy: 220, itemWidth: 160, itemHeight: 120 },
  ];

  it.each(cases)("finds the item bounds and its skew angle: %o", async (c) => {
    const img = await decodeRgb(scene(c), 320);
    const det = detectItem(img);
    expect(det.reliable).toBe(true);
    const truth = tabletopTruth(c).box;
    const s = 640 / img.width;
    // Bounds within ~2 analysis pixels of the ground truth.
    expect(Math.abs(det.box!.x0 * s - truth.x0)).toBeLessThanOrEqual(6);
    expect(Math.abs(det.box!.y0 * s - truth.y0)).toBeLessThanOrEqual(6);
    expect(Math.abs(det.box!.x1 * s - truth.x1)).toBeLessThanOrEqual(6);
    expect(Math.abs(det.box!.y1 * s - truth.y1)).toBeLessThanOrEqual(6);
    const skew = estimateSkew(det, 15);
    expect(Math.abs(skew.angleDeg - (c.angleDeg ?? 0))).toBeLessThanOrEqual(0.8);
  });

  it("never exceeds the configured bound and reports why", async () => {
    const img = await decodeRgb(scene({ angleDeg: 12 }), 320);
    const det = detectItem(img);
    expect(estimateSkew(det, 15).angleDeg).toBeCloseTo(12, 0);
    const bounded = estimateSkew(det, 5);
    expect(bounded.angleDeg).toBe(0);
    expect(bounded.reason).toMatch(/bound/);
    expect(estimateSkew(det, 0).reason).toMatch(/disabled/);
  });

  it("is unreliable (with a reason) for busy backgrounds and empty tables", async () => {
    const busyFile = path.join(dir, "busy.jpg");
    const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "nullsrc=s=640x480:d=0.04,geq=r='if(mod(floor(X/16)+floor(Y/16),2),220,40)':g='60':b='if(mod(floor(X/24),2),200,30)'", "-frames:v", "1", busyFile]);
    expect(r.status).toBe(0);
    const busy = detectItem(await decodeRgb(busyFile, 320));
    expect(busy.reliable).toBe(false);
    expect(busy.reason).toMatch(/background is not a plain surface/);
    const empty = detectItem(await decodeRgb(scene({ itemColor: "0xd8d4cc" }), 320));
    expect(empty.reliable).toBe(false);
    expect(empty.reason).toMatch(/no item stands out/);
  });
});

describe("processFrame: crop + straighten + normalize (originals kept)", () => {
  it("writes a tight, straightened variant and leaves the original untouched", async () => {
    const c: TabletopOptions = { angleDeg: 9, cx: 270, cy: 255 };
    const file = scene(c);
    const before = sha(file);
    const r = await processFrame(dir, path.basename(file), SRC, ON);
    expect(sha(file)).toBe(before);
    expect(r.processedFilename).toMatch(/-proc\.jpg$/);
    expect(existsSync(path.join(dir, r.processedFilename!))).toBe(true);
    expect(r.processing.angleDeg).toBeCloseTo(-9, 0);
    // After straightening, the item is 220×280; the crop adds an 8% margin and nothing more.
    const crop = r.processing.crop!;
    expect(crop.width).toBeGreaterThanOrEqual(220);
    expect(crop.width).toBeLessThanOrEqual(220 * 1.3);
    expect(crop.height).toBeGreaterThanOrEqual(280);
    expect(crop.height).toBeLessThanOrEqual(280 * 1.3);
    // Crop is centred on the item centre (rotation is about the frame centre, so the centre moves).
    const a = (-9 * Math.PI) / 180;
    const dx = 270 - 320;
    const dy = 255 - 240;
    const ex = 320 + dx * Math.cos(a) - dy * Math.sin(a);
    const ey = 240 + dx * Math.sin(a) + dy * Math.cos(a);
    expect(Math.abs(crop.x + crop.width / 2 - ex)).toBeLessThanOrEqual(6);
    expect(Math.abs(crop.y + crop.height / 2 - ey)).toBeLessThanOrEqual(6);
    expect(r.outputSize).toEqual({ width: crop.width, height: crop.height });
    expect(r.processing.background).toMatch(/^#[0-9a-f]{6}$/);
    expect(r.processing.notes.join(" ")).toMatch(/straightened by -9/);

    // The processed photo really is straight and fills most of the frame.
    const out = await decodeRgb(path.join(dir, r.processedFilename!), crop.width);
    const det = detectItem(out);
    expect(det.reliable).toBe(true);
    expect(Math.abs(estimateSkew(det, 15).angleDeg)).toBeLessThanOrEqual(0.8);
    expect(det.coverage).toBeGreaterThan(0.6);
  });

  it("respects the switches: crop only, straighten only, all off", async () => {
    const file = path.basename(scene({ angleDeg: -7, cx: 360 }));
    const cropOnly = await processFrame(dir, file, SRC, { ...ON, straighten: false, normalize: false });
    expect(cropOnly.processing.angleDeg).toBe(0);
    expect(cropOnly.processing.crop).not.toBeNull();
    expect(cropOnly.processing.tone).toBeNull();

    const straightOnly = await processFrame(dir, file, SRC, { ...ON, crop: false, normalize: false });
    expect(straightOnly.processing.angleDeg).toBeCloseTo(7, 0);
    expect(straightOnly.processing.crop).toBeNull();
    expect(straightOnly.outputSize).toEqual(SRC);

    const off = await processFrame(dir, file, SRC, { ...ON, crop: false, straighten: false, normalize: false });
    expect(off.processedFilename).toBeNull();
    expect(off.processing.notes).toEqual(["processing disabled"]);
  });

  it("degrades gracefully: unreliable detection keeps the original framing and records why", async () => {
    const busyFile = "busy.jpg"; // written by the detection test above
    const r = await processFrame(dir, busyFile, SRC, { ...ON, normalize: false });
    expect(r.processedFilename).toBeNull();
    expect(r.processing.crop).toBeNull();
    expect(r.processing.notes[0]).toMatch(/crop\/straighten skipped: background is not a plain surface/);
    const broken = await processFrame(dir, "does-not-exist.jpg", SRC, ON);
    expect(broken.processedFilename).toBeNull();
    expect(broken.processing.notes.at(-1)).toMatch(/processing failed, original kept/);
  });
});

describe("lighting & contrast normalization (bounded, colour-faithful)", () => {
  it("brightens a dim shot substantially while keeping hue and not over-saturating", async () => {
    const c: TabletopOptions = { brightness: 0.45, itemColor: "0x9a2b2b" };
    const file = scene(c);
    const r = await processFrame(dir, path.basename(file), SRC, { ...ON, crop: false, straighten: false });
    const tone = r.processing.tone!;
    expect(tone).not.toBeNull();
    expect(tone.gain).toBeGreaterThan(1.3);
    expect(tone.gain).toBeLessThanOrEqual(1.8);
    expect(tone.gamma).toBeGreaterThanOrEqual(1);
    expect(tone.gamma).toBeLessThanOrEqual(1.35);
    expect(tone.meanLumaAfter).toBeGreaterThan(tone.meanLumaBefore * 1.4);

    const orig = await decodeRgb(file, 640);
    const proc = await decodeRgb(path.join(dir, r.processedFilename!), 640);
    expect(meanLuma(proc)).toBeGreaterThan(meanLuma(orig) * 1.4);
    const a = regionStats(orig, 320, 240, 40);
    const b = regionStats(proc, 320, 240, 40);
    const dHue = Math.min(Math.abs(a.hue - b.hue), 360 - Math.abs(a.hue - b.hue));
    expect(dHue).toBeLessThan(8);
    expect(b.sat).toBeLessThanOrEqual(a.sat * 1.2 + 0.02);
    expect(b.luma).toBeGreaterThan(a.luma * 1.3);
  });

  it("leaves a well-exposed shot (dark item, bright table) essentially alone", async () => {
    const img = await decodeRgb(scene({ itemColor: "0x1a2340" }), 320);
    const { tone, note } = computeTone(img, [216, 212, 204]);
    if (tone) {
      expect(tone.gain).toBeLessThan(1.1);
      expect(tone.blackPoint).toBe(0);
      expect(tone.gamma).toBe(1);
      expect(Math.abs(tone.meanLumaAfter - tone.meanLumaBefore)).toBeLessThan(tone.meanLumaBefore * 0.08);
    } else expect(note).toMatch(/already balanced/);
  });

  it("only white-balances against a neutral background, within ±8%", async () => {
    const img = await decodeRgb(scene({ background: "0xe0d0b8" }), 160);
    const neutral = computeTone(img, [200, 200, 170]);
    expect(neutral.tone!.whiteBalance.every((k) => k >= 0.92 && k <= 1.08)).toBe(true);
    const wood = computeTone(img, [138, 90, 43]);
    expect(wood.tone?.whiteBalance ?? [1, 1, 1]).toEqual([1, 1, 1]);
    expect(wood.note).toMatch(/white balance skipped/);
  });

  it("the colorlevels filter matches the TS tone model", async () => {
    const tone = { blackPoint: 20, gain: 1.6, whiteBalance: [1.05, 1, 0.94] as [number, number, number], gamma: 1, meanLumaBefore: 0, meanLumaAfter: 0 };
    const ramp = path.join(dir, "ramp.png");
    expect(spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "nullsrc=s=256x4:d=0.04,geq=r='X':g='X':b='X'", "-frames:v", "1", ramp]).status).toBe(0);
    const res = spawnSync("ffmpeg", ["-v", "error", "-i", ramp, "-vf", `format=rgb24,${toneFilter(tone)},format=rgb24`, "-frames:v", "1", "-f", "rawvideo", "pipe:1"]);
    expect(res.status).toBe(0);
    const out = res.stdout as Buffer;
    for (const x of [0, 30, 64, 128, 180, 250]) {
      for (const ch of [0, 1, 2] as const) expect(Math.abs(out[x * 3 + ch]! - applyTone(x, ch, tone))).toBeLessThanOrEqual(3);
    }
  });
});

describe("label / tag zoom crops", () => {
  it("locates a care label with barcode-like detail on a plain item", async () => {
    const c: TabletopOptions = { label: true, itemColor: "0x2b3f73" };
    const gray = toGray(await decodeRgb(scene(c), 640));
    const labels = detectLabelRegions(gray);
    expect(labels.length).toBeGreaterThanOrEqual(1);
    const { x, y } = tabletopTruth(c).label;
    const b = labels[0]!.box;
    expect(x).toBeGreaterThan(b.x0);
    expect(x).toBeLessThan(b.x1);
    expect(y).toBeGreaterThan(b.y0);
    expect(y).toBeLessThan(b.y1);
    // Tight: the label is 79×56 px; the candidate is at most ~2× that.
    expect((b.x1 - b.x0) * (b.y1 - b.y0)).toBeLessThan(79 * 56 * 2.5);
  });

  it("finds nothing on plain items or all-over patterns (no harm done)", async () => {
    expect(detectLabelRegions(toGray(await decodeRgb(scene({}), 640)))).toEqual([]);
    expect(detectLabelRegions(toGray(await decodeRgb(path.join(dir, "busy.jpg"), 640)))).toEqual([]);
  });

  it("writes zoomed label frames from processed photos, deduplicated across frames", async () => {
    const file = scene({ label: true, angleDeg: 6, cx: 300 });
    const r = await processFrame(dir, path.basename(file), SRC, ON);
    const frame: Frame = { id: "f-a", filename: r.processedFilename!, timestampSec: 1.5, sharpness: 500, selected: true, order: 0, role: "photo" };
    const twin: Frame = { ...frame, id: "f-b", timestampSec: 1.7 };
    const labels = await extractLabelCrops(dir, [{ frame, size: r.outputSize }, { frame: twin, size: r.outputSize }], { maxCrops: 2 });
    expect(labels).toHaveLength(1);
    const l = labels[0]!;
    expect(l).toMatchObject({ role: "label", selected: false, sourceFrameId: "f-a", timestampSec: 1.5 });
    expect(existsSync(path.join(dir, l.filename))).toBe(true);
    const zoomed = await decodeRgb(path.join(dir, l.filename), 720);
    expect(zoomed.width).toBeGreaterThan(l.region!.width * 1.5);
    expect(await extractLabelCrops(dir, [{ frame, size: r.outputSize }], { maxCrops: 0 })).toEqual([]);
  });
});

describe("pipeline integration on a tabletop video", () => {
  let video: ReturnType<typeof generateSyntheticItemsVideo>;
  beforeAll(() => {
    video = generateSyntheticItemsVideo(dir, {
      width: 640,
      height: 480,
      fileName: "tabletop.mp4",
      scenes: [{ angleDeg: 8, cx: 260, cy: 250, label: true }, { angleDeg: -6, cx: 380, cy: 230, brightness: 0.5 }, { itemColor: "0x9a2b2b" }],
    });
  });

  it("keeps originals, adds processed variants and a label crop", async () => {
    const framesDir = path.join(dir, "frames-tabletop");
    const result = await extractItems(video.path, framesDir, { maxFrames: 2 });
    expect(result.items).toHaveLength(3);
    for (const item of result.items) {
      const photos = item.frames.filter((f) => f.role === "photo");
      expect(photos).toHaveLength(2);
      for (const f of photos) {
        expect(f.originalFilename).toBeDefined();
        expect(f.processedFilename).toBeDefined();
        expect(f.filename).toBe(f.processedFilename);
        expect(existsSync(path.join(framesDir, f.originalFilename!))).toBe(true);
        expect(existsSync(path.join(framesDir, f.processedFilename!))).toBe(true);
        expect(f.processing!.crop).not.toBeNull();
      }
    }
    const [first, second, third] = result.items;
    expect(first!.frames[0]!.processing!.angleDeg).toBeCloseTo(-8, 0);
    expect(second!.frames[0]!.processing!.angleDeg).toBeCloseTo(6, 0);
    expect(second!.frames[0]!.processing!.tone!.gain).toBeGreaterThan(1.3);
    expect(third!.frames[0]!.processing!.angleDeg).toBe(0);
    const labels = first!.frames.filter((f) => f.role === "label");
    expect(labels).toHaveLength(1);
    expect(labels[0]!.order).toBe(2);
    expect(second!.frames.some((f) => f.role === "label")).toBe(false);
    expect(third!.frames.some((f) => f.role === "label")).toBe(false);
  });

  it("all processing switched off → plain frames, no label crops", async () => {
    const framesDir = path.join(dir, "frames-off");
    const result = await extractItems(video.path, framesDir, { maxFrames: 1, crop: false, straighten: false, normalize: false, labelCrops: false });
    expect(result.items).toHaveLength(3);
    for (const item of result.items) {
      expect(item.frames).toHaveLength(1);
      expect(item.frames[0]!.processedFilename).toBeUndefined();
      expect(item.frames[0]!.filename).toBe(item.frames[0]!.originalFilename);
    }
  });
});
