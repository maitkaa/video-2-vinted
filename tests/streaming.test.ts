import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  FrameAssembler,
  StreamingSegmenter,
  analyzeVideo,
  extractItems,
  ffmpegBin,
  run,
  runStreaming,
  sampleGrayFrames,
  segmentStable,
  splitRawFrames,
  streamGrayFrames,
  type SegmentOptions,
} from "../src/pipeline/index.js";
import { ExtractOptionsSchema } from "../src/types/index.js";
import { generateSyntheticItemsVideo } from "./helpers/synthetic-video.js";
import { referenceSegmentStable } from "./helpers/reference-motion.js";
import { tempDir } from "./helpers/seed.js";

const segOpts: SegmentOptions = { sampleFps: 4, motionThreshold: 0.06, driftThreshold: 0.12, minStableSec: 1.5, mergeSimilar: true };

/** Deterministic PRNG (mulberry32). */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The pre-streaming decode path: whole stdout collected, then split (reference only). */
async function wholeBufferGrayFrames(file: string, fps: number, width: number, height: number): Promise<Uint8Array[]> {
  const { stdout } = await run(ffmpegBin(), [
    "-v", "error", "-nostdin", "-i", file, "-an",
    "-vf", `fps=${fps},scale=${width}:${height}:flags=area,format=gray`,
    "-f", "rawvideo", "pipe:1",
  ]);
  return splitRawFrames(stdout, width, height);
}

describe("FrameAssembler (chunk reassembly)", () => {
  const frameSize = 37; // deliberately odd
  const rnd = prng(7);
  const frames = Array.from({ length: 23 }, () => Uint8Array.from({ length: frameSize }, () => Math.floor(rnd() * 256)));
  const stream = Buffer.concat(frames.map((f) => Buffer.from(f)));

  function reassemble(chunkSizes: (i: number) => number, data: Uint8Array = stream) {
    const out: Uint8Array[] = [];
    const indexes: number[] = [];
    const asm = new FrameAssembler(frameSize, (f, i) => {
      out.push(f);
      indexes.push(i);
    });
    for (let off = 0, k = 0; off < data.length; k++) {
      const n = Math.max(1, chunkSizes(k));
      asm.push(data.subarray(off, off + n));
      off += n;
    }
    return { out, indexes, asm };
  }

  it("reassembles frames split across 1-byte chunks", () => {
    const { out, indexes, asm } = reassemble(() => 1);
    expect(out).toEqual(frames);
    expect(indexes).toEqual(frames.map((_, i) => i));
    expect(asm.count).toBe(frames.length);
    expect(asm.pendingBytes).toBe(0);
  });

  it("reassembles frames for arbitrary, frame-sized and multi-frame chunk boundaries", () => {
    for (const sizes of [() => frameSize, () => frameSize - 1, () => frameSize + 1, () => frameSize * 5 + 3, () => stream.length]) {
      expect(reassemble(sizes).out).toEqual(frames);
    }
    for (let seed = 1; seed <= 25; seed++) {
      const r = prng(seed);
      expect(reassemble(() => 1 + Math.floor(r() * frameSize * 3)).out).toEqual(frames);
    }
  });

  it("emits independent copies and drops a truncated trailing frame", () => {
    const chunk = Buffer.from(stream.subarray(0, frameSize * 2 + 5));
    const out: Uint8Array[] = [];
    const asm = new FrameAssembler(frameSize, (f) => out.push(f));
    asm.push(chunk);
    expect(out).toHaveLength(2);
    expect(asm.pendingBytes).toBe(5);
    chunk.fill(0); // mutating (or reusing) the source chunk must not affect emitted frames
    expect(out).toEqual(frames.slice(0, 2));
    expect(out[0]!.buffer).not.toBe(chunk.buffer);
    expect(() => new FrameAssembler(0, () => undefined)).toThrow();
  });
});

describe("runStreaming error handling", () => {
  it("reports a missing binary", async () => {
    await expect(runStreaming("definitely-not-a-real-binary-v2v", [], () => undefined)).rejects.toMatchObject({ code: "missing_dependency" });
  });

  it("reports non-zero exits with the stderr tail", async () => {
    await expect(runStreaming(ffmpegBin(), ["-v", "error", "-nostdin", "-i", "/nonexistent/v2v.mp4", "-f", "null", "-"], () => undefined)).rejects.toMatchObject({
      code: "pipeline_error",
      message: expect.stringMatching(/exited with code \d+:.*No such file/s),
    });
  });

  it("kills the child and rejects when the consumer throws; run() keeps its size limit", async () => {
    const args = ["-v", "error", "-nostdin", "-f", "lavfi", "-i", "testsrc=s=320x240:r=25:d=20", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"];
    const t0 = Date.now();
    await expect(
      runStreaming(ffmpegBin(), args, () => {
        throw new Error("consumer failed");
      }),
    ).rejects.toThrow("consumer failed");
    expect(Date.now() - t0).toBeLessThan(5000);
    await expect(run(ffmpegBin(), args, { maxStdoutBytes: 1000 })).rejects.toThrow(/more than 1000 bytes/);
  });
});

describe("StreamingSegmenter ≡ previous whole-array segmentation", () => {
  /** Random "table" timelines: still items, hand bursts, slow drift, same item re-appearing after a hand pass. */
  function randomTimeline(seed: number, size = 48): Uint8Array[] {
    const r = prng(seed);
    const frames: Uint8Array[] = [];
    const still = (base: number, n: number, noise: number) => {
      for (let i = 0; i < n; i++) frames.push(Uint8Array.from({ length: size }, (_, k) => Math.max(0, Math.min(255, base + ((k * 13) % 40) + Math.round((r() - 0.5) * noise)))));
    };
    let base = 60;
    const scenes = 6 + Math.floor(r() * 10);
    for (let s = 0; s < scenes; s++) {
      const kind = r();
      if (kind < 0.45) still(base, 1 + Math.floor(r() * 30), r() * 12);
      else if (kind < 0.7) {
        for (let i = 0, n = 1 + Math.floor(r() * 4); i < n; i++) frames.push(Uint8Array.from({ length: size }, () => Math.floor(r() * 256)));
        if (r() < 0.6) base = Math.floor(r() * 200); // new item after the hand, else the same one again
      } else if (kind < 0.85) {
        for (let i = 0, n = 5 + Math.floor(r() * 30); i < n; i++) still((base = Math.min(215, base + 3)), 1, 2); // slow drift
      } else still(base, 1 + Math.floor(r() * 3), 40); // jittery (borderline motion)
    }
    return frames;
  }

  it("gives identical segments on 300 random timelines (mergeSimilar on and off)", () => {
    let total = 0;
    for (let seed = 1; seed <= 300; seed++) {
      const frames = randomTimeline(seed);
      for (const opts of [segOpts, { ...segOpts, mergeSimilar: false }, { ...segOpts, minStableSec: 0.25, sampleFps: 8 }]) {
        const expected = referenceSegmentStable(frames, opts);
        total += expected.length;
        const s = new StreamingSegmenter(opts);
        for (const f of frames) s.push(f);
        expect(s.finish()).toEqual(expected);
        expect(s.stats.decimated).toBe(false);
        expect(segmentStable(frames, opts)).toEqual(expected);
      }
    }
    expect(total).toBeGreaterThan(300); // the fuzz actually produced segments
  });

  it("keeps memory bounded on an hour of samples (many items, and one hour-long still run)", () => {
    const size = 96 * 54; // default analysis frame
    const frameOf = (v: number) => new Uint8Array(size).fill(v);
    const noise = prng(3);
    const hand = () => Uint8Array.from({ length: size }, () => Math.floor(noise() * 256));
    // 3600 s × 4 fps: 25 s items separated by 2 s of hands → retention stays tiny, results exact.
    const items = new StreamingSegmenter(segOpts);
    let samples = 0;
    for (let item = 0; samples < 14_400; item++) {
      for (let i = 0; i < 100; i++, samples++) items.push(frameOf(20 + ((item * 37) % 200)));
      for (let i = 0; i < 8; i++, samples++) items.push(hand());
    }
    expect(items.finish().length).toBeGreaterThan(120);
    expect(items.stats.decimated).toBe(false);
    expect(items.stats.peakRetainedFrames).toBeLessThan(200);

    // One item still for a full hour: the window is capped by the byte budget instead of growing.
    const still = new StreamingSegmenter(segOpts, { maxRetainedBytes: 4 * 1024 * 1024 });
    const f = frameOf(90);
    for (let i = 0; i < 14_400; i++) still.push(f);
    const segs = still.finish();
    expect(segs).toHaveLength(1);
    expect(segs[0]).toMatchObject({ startIndex: 0, endIndex: 14_399, startSec: 0, endSec: 3599.75 });
    const limit = Math.floor((4 * 1024 * 1024) / size);
    expect(still.stats.retainedLimit).toBe(limit);
    expect(still.stats.peakRetainedFrames).toBeLessThanOrEqual(limit);
    expect(still.stats.decimated).toBe(true);
  });
});

describe("streamed sampling on real videos", () => {
  let dir: string;
  let short: ReturnType<typeof generateSyntheticItemsVideo>;
  let long: ReturnType<typeof generateSyntheticItemsVideo>;

  beforeAll(async () => {
    dir = await tempDir("v2v-stream-");
    short = generateSyntheticItemsVideo(dir);
    // ~70 s: one item stationary for 60 s, then two short ones (low resolution keeps encoding fast).
    long = generateSyntheticItemsVideo(dir, { width: 160, height: 96, fps: 10, holdSecs: [60, 3, 3], fileName: "long.mp4" });
  });

  it("streams exactly the frames of the old whole-buffer path and segments identically", async () => {
    for (const v of [short, long]) {
      const dims = { fps: 4, width: 96, height: v === short ? 72 : 58 };
      const before = await wholeBufferGrayFrames(v.path, dims.fps, dims.width, dims.height);
      const streamed = await sampleGrayFrames(v.path, dims);
      expect(streamed.length).toBe(before.length);
      expect(streamed).toEqual(before);
      const analysis = await analyzeVideo(v.path, {});
      expect(analysis.segments).toEqual(referenceSegmentStable(before, ExtractOptionsSchema.parse({})));
      expect(analysis.motionStats).toMatchObject({ samples: before.length, decimated: false });
    }
  });

  it("processes frames while ffmpeg is still producing output (no whole-output buffer)", async () => {
    let chunks = 0;
    let framesBeforeLastChunk = 0;
    let emitted = 0;
    const width = 96;
    const height = 58;
    const asm = new FrameAssembler(width * height, () => emitted++);
    const { bytes } = await runStreaming(
      ffmpegBin(),
      ["-v", "error", "-nostdin", "-i", long.path, "-an", "-vf", `fps=4,scale=${width}:${height}:flags=area,format=gray`, "-f", "rawvideo", "pipe:1"],
      (chunk) => {
        framesBeforeLastChunk = emitted;
        chunks++;
        asm.push(chunk);
      },
    );
    expect(bytes).toBe(emitted * width * height);
    expect(chunks).toBeGreaterThan(1);
    expect(framesBeforeLastChunk).toBeGreaterThan(0);
    // The callback-based API reports the same count.
    expect(await streamGrayFrames(long.path, { fps: 4, width, height }, () => undefined)).toBe(emitted);
  });

  it("segments a 60 s stationary item correctly with bounded candidates and bounded memory", async () => {
    const t0 = Date.now();
    const result = await extractItems(long.path, path.join(dir, "frames-long"), {});
    const elapsed = Date.now() - t0;
    expect(result.items).toHaveLength(3);
    const [first] = result.items;
    const truth = long.timeline[0]!;
    expect(first!.startSec).toBeGreaterThanOrEqual(truth.startSec - 0.26);
    expect(first!.startSec).toBeLessThanOrEqual(truth.startSec + 0.51);
    expect(first!.endSec).toBeLessThanOrEqual(truth.endSec + 0.26);
    expect(first!.endSec - first!.startSec).toBeGreaterThan(59);
    const { candidatesPerItem, maxFrames, maxLabelCrops } = result.options;
    for (const item of result.items) {
      // Work per item is bounded by candidatesPerItem, independent of how long the item stayed still.
      expect(item.candidates.length).toBeLessThanOrEqual(candidatesPerItem);
      const photos = item.frames.filter((f) => f.role === "photo");
      expect(photos.length).toBeLessThanOrEqual(maxFrames);
      // Crop/straighten/normalize ran only on the kept photos; label crops are bounded too.
      expect(photos.every((f) => f.processing)).toBe(true);
      expect(item.frames.length - photos.length).toBeLessThanOrEqual(maxLabelCrops);
      expect(item.candidates.filter((c) => c.kept)).toHaveLength(photos.length);
    }
    expect(first!.candidates).toHaveLength(candidatesPerItem);
    expect(result.motionStats.samples).toBeGreaterThanOrEqual(276);
    expect(result.motionStats.decimated).toBe(false);
    expect(elapsed).toBeLessThan(30_000);

    // Same stream with a tiny retention cap: memory stays at the cap and segmentation is unchanged.
    const capped = new StreamingSegmenter(result.options, { maxRetainedFrames: 16 });
    await streamGrayFrames(long.path, { fps: 4, width: 96, height: 58 }, (f) => capped.push(f));
    const cappedSegs = capped.finish();
    expect(capped.stats.peakRetainedFrames).toBeLessThanOrEqual(16);
    expect(capped.stats.decimated).toBe(true);
    expect(cappedSegs.map((s) => [s.startIndex, s.endIndex])).toEqual(result.segments.map((s) => [s.startIndex, s.endIndex]));
  });
});
