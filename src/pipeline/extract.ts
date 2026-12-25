import { mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { ExtractOptionsSchema, type ExtractOptions, type ExtractOptionsInput, type Frame } from "../types/index.js";
import { AppError } from "../util/errors.js";
import { mapLimit, shortId } from "../util/misc.js";
import { FrameAssembler, ffmpegBin, run, runStreaming } from "./ffmpeg.js";
import { StreamingSegmenter, type SegmenterStats, type StableSegment } from "./motion.js";
import { probeVideo, type ProbeResult } from "./probe.js";
import { laplacianVariance } from "./sharpness.js";
import { extractLabelCrops, processFrame } from "./enhance.js";
import { pickSharpest } from "./select.js";

export { pickSharpest };

function scaledSize(srcW: number, srcH: number, width: number): { width: number; height: number } {
  const w = Math.max(2, Math.round(width / 2) * 2);
  const h = Math.max(2, Math.round((w * srcH) / srcW / 2) * 2);
  return { width: w, height: h };
}

function grayArgs(file: string, fps: number, width: number, height: number): string[] {
  return [
    "-v", "error",
    "-nostdin",
    "-i", file,
    "-an",
    "-vf", `fps=${fps},scale=${width}:${height}:flags=area,format=gray`,
    "-f", "rawvideo",
    "pipe:1",
  ];
}

/**
 * Decode the video at `fps` into small grayscale frames and hand each one to `onFrame` as soon as it is
 * complete. ffmpeg's stdout is consumed chunk by chunk (no whole-output buffer, no size limit), so memory
 * does not grow with video length. Returns the number of frames emitted.
 */
export async function streamGrayFrames(
  file: string,
  { fps, width, height }: { fps: number; width: number; height: number },
  onFrame: (frame: Uint8Array, index: number) => void,
): Promise<number> {
  const assembler = new FrameAssembler(width * height, onFrame);
  await runStreaming(ffmpegBin(), grayArgs(file, fps, width, height), (chunk) => assembler.push(chunk));
  return assembler.count;
}

/** Decode the video at `fps` into small grayscale frames, collected in memory (short clips / tests only). */
export async function sampleGrayFrames(file: string, dims: { fps: number; width: number; height: number }): Promise<Uint8Array[]> {
  const frames: Uint8Array[] = [];
  await streamGrayFrames(file, dims, (f) => frames.push(f));
  return frames;
}

/**
 * Extract a single frame at `timestampSec` to `outJpg` and return its sharpness
 * (Laplacian variance computed on an ffmpeg-decoded grayscale copy of the same frame).
 */
export async function extractFrameWithSharpness(
  file: string,
  timestampSec: number,
  outJpg: string,
  gray: { width: number; height: number },
): Promise<number> {
  const { stdout } = await run(ffmpegBin(), [
    "-v", "error",
    "-nostdin",
    "-ss", timestampSec.toFixed(3),
    "-i", file,
    "-an",
    "-filter_complex", `[0:v]split=2[o][g];[g]scale=${gray.width}:${gray.height}:flags=bicubic,format=gray[gs]`,
    "-map", "[o]", "-frames:v", "1", "-q:v", "2", "-y", outJpg,
    "-map", "[gs]", "-frames:v", "1", "-f", "rawvideo", "pipe:1",
  ]);
  const size = gray.width * gray.height;
  if (stdout.length < size || !existsSync(outJpg)) throw new AppError(`No frame decoded at ${timestampSec}s`, 500, "pipeline_error");
  return laplacianVariance(new Uint8Array(stdout.buffer, stdout.byteOffset, size), gray.width, gray.height);
}

export interface ExtractedItem {
  startSec: number;
  endSec: number;
  meanMotion: number;
  frames: Frame[];
  /** Every candidate that was scored (kept or not), for diagnostics. */
  candidates: Array<{ timestampSec: number; sharpness: number; kept: boolean }>;
  /** Non-fatal processing notes (e.g. a failed label scan). */
  notes: string[];
}

export interface ExtractResult {
  probe: ProbeResult;
  options: ExtractOptions;
  segments: StableSegment[];
  items: ExtractedItem[];
  motionStats: SegmenterStats;
}

export function candidateTimestamps(seg: { startSec: number; endSec: number }, count: number, sampleFps: number, durationSec: number): number[] {
  const span = seg.endSec - seg.startSec;
  const margin = Math.min(0.5 / sampleFps, span / 4);
  const s = seg.startSec + margin;
  const e = Math.min(seg.endSec - margin, Math.max(0, durationSec - 0.05));
  if (e <= s) return [Math.max(0, Math.min(s, durationSec - 0.05))];
  const n = Math.max(1, count);
  return Array.from({ length: n }, (_, k) => Math.round((s + ((k + 0.5) * (e - s)) / n) * 1000) / 1000);
}

export interface VideoAnalysis {
  probe: ProbeResult;
  options: ExtractOptions;
  segments: StableSegment[];
  /** Streaming motion-analysis stats (sample count, peak retained frames, whether the budget was hit). */
  motionStats: SegmenterStats;
}

/** Steps 1–2: ffprobe metadata + motion analysis → stable segments. */
export async function analyzeVideo(file: string, input: ExtractOptionsInput = {}, onProgress?: (msg: string) => void): Promise<VideoAnalysis> {
  if (!existsSync(file)) throw new AppError(`Video not found: ${file}`, 400, "invalid_video");
  const options = ExtractOptionsSchema.parse(input);
  const probe = await probeVideo(file);
  const analysis = scaledSize(probe.width, probe.height, Math.min(options.analysisWidth, probe.width));
  onProgress?.(`Probed ${path.basename(file)}: ${probe.durationSec.toFixed(1)}s, ${probe.width}x${probe.height} @ ${probe.fps.toFixed(2)} fps`);
  // Streamed: motion is computed frame by frame; only the previous frame and a bounded window are kept.
  const segmenter = new StreamingSegmenter(options);
  const samples = await streamGrayFrames(file, { fps: options.sampleFps, ...analysis }, (frame) => segmenter.push(frame));
  if (samples < 2) throw new AppError("Video is too short to analyze", 400, "invalid_video");
  const segments = segmenter.finish();
  const motionStats = segmenter.stats;
  onProgress?.(`Motion analysis: ${samples} samples → ${segments.length} stable segment(s)${motionStats.decimated ? " (long still/motion window thinned to stay within memory budget)" : ""}`);
  return { probe, options, segments, motionStats };
}

/**
 * Step 3–5 for one time range: extract candidate JPGs, keep the sharpest `maxFrames`, then auto-crop /
 * straighten / normalize them (originals kept) and add zoomed label crops.
 */
export async function extractSegmentFrames(
  file: string,
  seg: { startSec: number; endSec: number },
  probe: ProbeResult,
  options: ExtractOptions,
  framesDir: string,
): Promise<Pick<ExtractedItem, "frames" | "candidates" | "notes">> {
  await mkdir(framesDir, { recursive: true });
  const sharpSize = scaledSize(probe.width, probe.height, Math.min(options.sharpnessWidth, probe.width));
  const times = candidateTimestamps(seg, options.candidatesPerItem, options.sampleFps, probe.durationSec);
  const scored = await mapLimit(times, 4, async (t) => {
    const filename = `frame-${String(Math.round(t * 1000)).padStart(8, "0")}-${shortId()}.jpg`;
    const out = path.join(framesDir, filename);
    try {
      const sharpness = await extractFrameWithSharpness(file, t, out, sharpSize);
      return { filename, out, t, sharpness };
    } catch {
      await rm(out, { force: true });
      return null;
    }
  });
  const ok = scored.filter((s): s is NonNullable<typeof s> => s !== null);
  const keep = pickSharpest(ok, options.maxFrames, (seg.endSec - seg.startSec) / (options.maxFrames + 1));
  const keepSet = new Set(keep);
  await Promise.all(ok.filter((s) => !keepSet.has(s)).map((s) => rm(s.out, { force: true })));
  const size = { width: probe.width, height: probe.height };
  // Photo order: sharpest first (best cover photo), then the rest by sharpness.
  const photos = await mapLimit(keep, 3, async (s, i): Promise<{ frame: Frame; size: { width: number; height: number } }> => {
    const base: Frame = {
      id: shortId("f-"),
      filename: s.filename,
      originalFilename: s.filename,
      timestampSec: s.t,
      sharpness: Math.round(s.sharpness * 100) / 100,
      selected: true,
      order: i,
      role: "photo",
    };
    const result = await processFrame(framesDir, s.filename, size, options);
    const frame: Frame = { ...base, processing: result.processing };
    if (result.processedFilename) {
      frame.processedFilename = result.processedFilename;
      frame.filename = result.processedFilename;
    }
    return { frame, size: result.outputSize };
  });
  const notes: string[] = [];
  let labels: Frame[] = [];
  if (options.labelCrops && photos.length) {
    labels = await extractLabelCrops(framesDir, photos, { maxCrops: options.maxLabelCrops, onNote: (m) => notes.push(m) });
    labels.forEach((f, k) => (f.order = photos.length + k));
  }
  const frames = [...photos.map((p) => p.frame), ...labels];
  const candidates = ok.map((s) => ({ timestampSec: s.t, sharpness: s.sharpness, kept: keepSet.has(s) }));
  return { frames, candidates, notes };
}

/**
 * Full video → items pipeline:
 *  1. ffprobe metadata
 *  2. sample small grayscale frames at `sampleFps`, compute frame-to-frame motion, find stable segments
 *  3. for each segment extract candidate JPGs, score sharpness, keep the sharpest `maxFrames`
 *  4. auto-crop / straighten / normalize each kept frame (original kept alongside)
 *  5. zoomed label/tag crops for OCR (`role: "label"`)
 */
export async function extractItems(
  file: string,
  framesDir: string,
  input: ExtractOptionsInput = {},
  onProgress?: (msg: string) => void,
): Promise<ExtractResult> {
  const { probe, options, segments, motionStats } = await analyzeVideo(file, input, onProgress);
  await mkdir(framesDir, { recursive: true });
  const items: ExtractedItem[] = [];
  for (const [segIndex, seg] of segments.entries()) {
    const { frames, candidates, notes } = await extractSegmentFrames(file, seg, probe, options, framesDir);
    const photos = frames.filter((f) => f.role === "photo");
    if (photos.length) items.push({ startSec: round3(seg.startSec), endSec: round3(seg.endSec), meanMotion: seg.meanMotion, frames, candidates, notes });
    const processed = photos.filter((f) => f.processedFilename).length;
    const labels = frames.length - photos.length;
    onProgress?.(
      `Item ${segIndex + 1}/${segments.length}: ${seg.startSec.toFixed(2)}s–${seg.endSec.toFixed(2)}s, kept ${photos.length}/${candidates.length} frames` +
        `${processed ? `, ${processed} enhanced` : ""}${labels ? `, ${labels} label crop(s)` : ""}`,
    );
  }
  return { probe, options, segments, items, motionStats };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
