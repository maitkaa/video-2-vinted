import { mkdir, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { ExtractOptionsSchema, type ExtractOptions, type ExtractOptionsInput, type Frame } from "../types/index.js";
import { AppError } from "../util/errors.js";
import { mapLimit, shortId } from "../util/misc.js";
import { ffmpegBin, run } from "./ffmpeg.js";
import { segmentStable, splitRawFrames, type StableSegment } from "./motion.js";
import { probeVideo, type ProbeResult } from "./probe.js";
import { laplacianVariance } from "./sharpness.js";
import { extractLabelCrops, processFrame } from "./enhance.js";

function scaledSize(srcW: number, srcH: number, width: number): { width: number; height: number } {
  const w = Math.max(2, Math.round(width / 2) * 2);
  const h = Math.max(2, Math.round((w * srcH) / srcW / 2) * 2);
  return { width: w, height: h };
}

/** Decode the video at `fps` into small grayscale frames (kept in memory). */
export async function sampleGrayFrames(
  file: string,
  { fps, width, height }: { fps: number; width: number; height: number },
): Promise<Uint8Array[]> {
  const { stdout } = await run(ffmpegBin(), [
    "-v", "error",
    "-nostdin",
    "-i", file,
    "-an",
    "-vf", `fps=${fps},scale=${width}:${height}:flags=area,format=gray`,
    "-f", "rawvideo",
    "pipe:1",
  ]);
  return splitRawFrames(stdout, width, height);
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
}

/** Steps 1–2: ffprobe metadata + motion analysis → stable segments. */
export async function analyzeVideo(file: string, input: ExtractOptionsInput = {}, onProgress?: (msg: string) => void): Promise<VideoAnalysis> {
  if (!existsSync(file)) throw new AppError(`Video not found: ${file}`, 400, "invalid_video");
  const options = ExtractOptionsSchema.parse(input);
  const probe = await probeVideo(file);
  const analysis = scaledSize(probe.width, probe.height, Math.min(options.analysisWidth, probe.width));
  onProgress?.(`Probed ${path.basename(file)}: ${probe.durationSec.toFixed(1)}s, ${probe.width}x${probe.height} @ ${probe.fps.toFixed(2)} fps`);
  const gray = await sampleGrayFrames(file, { fps: options.sampleFps, ...analysis });
  if (gray.length < 2) throw new AppError("Video is too short to analyze", 400, "invalid_video");
  const segments = segmentStable(gray, options);
  onProgress?.(`Motion analysis: ${gray.length} samples → ${segments.length} stable segment(s)`);
  return { probe, options, segments };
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
  const { probe, options, segments } = await analyzeVideo(file, input, onProgress);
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
  return { probe, options, segments, items };
}

/**
 * Keep the `count` sharpest candidates, preferring temporal spread among near-best frames:
 * pass 1 takes sharp candidates (>= 60% of the best) that are at least `minGapSec` apart,
 * pass 2 fills any remaining slots purely by sharpness. Result is sorted sharpest-first.
 */
export function pickSharpest<T extends { t: number; sharpness: number }>(candidates: readonly T[], count: number, minGapSec: number): T[] {
  const sorted = [...candidates].sort((a, b) => b.sharpness - a.sharpness || a.t - b.t);
  const best = sorted[0]?.sharpness ?? 0;
  const picked: T[] = [];
  for (const c of sorted) {
    if (picked.length >= count) break;
    if (c.sharpness < best * 0.6) break;
    if (picked.every((p) => Math.abs(p.t - c.t) >= minGapSec)) picked.push(c);
  }
  for (const c of sorted) {
    if (picked.length >= count) break;
    if (!picked.includes(c)) picked.push(c);
  }
  return picked.sort((a, b) => b.sharpness - a.sharpness || a.t - b.t);
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
