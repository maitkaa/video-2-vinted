/**
 * Per-frame enhancement: auto-crop + straighten + tone normalization (one ffmpeg pass on the original JPG),
 * and zoomed label/tag crops for OCR. The original frame is never modified; processed output goes to a
 * separate `*-proc.jpg` file so the user can always switch back.
 */
import path from "node:path";
import { rm } from "node:fs/promises";
import type { ExtractOptions, Frame, FrameProcessing, Rect, ToneAdjustment } from "../types/index.js";
import { errorMessage } from "../util/errors.js";
import { shortId } from "../util/misc.js";
import { detectItem, estimateBackground, estimateSkew, expandBox, type Detection } from "./detect.js";
import { ffmpegBin, run } from "./ffmpeg.js";
import { cropRgb, decodeRgb, ffColor, rgbHex, toGray, type Box, type Rgb } from "./image.js";
import { boxIoU, detectLabelRegions } from "./labels.js";
import { computeTone, toneFilter } from "./tone.js";

export const ANALYSIS_WIDTH = 320;
export const LABEL_ANALYSIS_WIDTH = 640;

export type EnhanceOptions = Pick<ExtractOptions, "crop" | "cropMargin" | "straighten" | "maxStraightenDeg" | "normalize">;

export interface ProcessFrameResult {
  /** Processed file name (in the same directory), or null when nothing was changed. */
  processedFilename: string | null;
  processing: FrameProcessing;
  /** Size of the file that should be used (processed if present, else the original). */
  outputSize: { width: number; height: number };
}

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);

/** Analyse one extracted frame and write a processed variant if crop/straighten/normalize changed anything. */
export async function processFrame(
  framesDir: string,
  originalFilename: string,
  source: { width: number; height: number },
  options: EnhanceOptions,
): Promise<ProcessFrameResult> {
  const notes: string[] = [];
  const processing: FrameProcessing = { crop: null, angleDeg: 0, background: null, tone: null, notes };
  const unchanged = (): ProcessFrameResult => ({ processedFilename: null, processing, outputSize: source });
  if (!options.crop && !options.straighten && !options.normalize) {
    notes.push("processing disabled");
    return unchanged();
  }
  const input = path.join(framesDir, originalFilename);
  try {
    const aw = Math.min(ANALYSIS_WIDTH, source.width);
    let img = await decodeRgb(input, aw);
    let det: Detection | null = null;
    let rotateFilter: string | null = null;

    if (options.crop || options.straighten) {
      det = detectItem(img);
      if (!det.reliable) notes.push(`crop/straighten skipped: ${det.reason}`);
      else processing.background = rgbHex(det.background);
    }

    if (options.straighten && det?.reliable) {
      const skew = estimateSkew(det, options.maxStraightenDeg);
      if (skew.angleDeg !== 0) {
        const angle = -skew.angleDeg;
        const filter = `rotate=${angle}*PI/180:c=${ffColor(det.background)}:ow=iw:oh=ih:bilinear=1`;
        const rotated = await decodeRgb(input, aw, filter);
        const det2 = detectItem(rotated);
        if (det2.reliable && det2.box) {
          img = rotated;
          det = det2;
          rotateFilter = filter;
          processing.angleDeg = angle;
          notes.push(`straightened by ${angle > 0 ? "+" : ""}${angle}° (item was skewed ${skew.angleDeg}°)`);
        } else notes.push(`straighten skipped: detection unreliable after rotation (${det2.reason})`);
      } else if (skew.reason) notes.push(`straighten skipped: ${skew.reason}`);
    }

    let region: Box = { x0: 0, y0: 0, x1: img.width, y1: img.height };
    let crop: Rect | null = null;
    if (options.crop && det?.reliable && det.box) {
      const box = expandBox(det.box, options.cropMargin, img.width, img.height);
      const frac = ((box.x1 - box.x0) * (box.y1 - box.y0)) / (img.width * img.height);
      if (frac > 0.9) notes.push("crop skipped: item already fills the frame");
      else {
        const sx = source.width / img.width;
        const sy = source.height / img.height;
        const x = even(box.x0 * sx);
        const y = even(box.y0 * sy);
        const width = Math.min(even((box.x1 - box.x0) * sx), even(source.width - x));
        const height = Math.min(even((box.y1 - box.y0) * sy), even(source.height - y));
        if (width < 48 || height < 48) notes.push("crop skipped: detected item is too small");
        else {
          crop = { x, y, width, height };
          region = box;
          notes.push(`cropped to ${width}×${height} at ${x},${y} (${Math.round(frac * 100)}% of the frame)`);
        }
      }
    }
    processing.crop = crop;

    let tone: ToneAdjustment | null = null;
    if (options.normalize) {
      let bg: Rgb | null = det?.reliable ? det.background : null;
      if (!det) {
        const est = estimateBackground(img);
        if (est.spread <= 24) bg = est.color;
      }
      const result = computeTone(cropRgb(img, region), bg);
      tone = result.tone;
      notes.push(result.note);
    }
    processing.tone = tone;

    const filters = [rotateFilter, crop ? `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}` : null, tone ? toneFilter(tone) : null].filter(Boolean);
    if (filters.length === 0) return unchanged();
    const processedFilename = originalFilename.replace(/\.jpg$/, "-proc.jpg");
    await run(ffmpegBin(), ["-v", "error", "-nostdin", "-i", input, "-vf", filters.join(","), "-frames:v", "1", "-q:v", "2", "-y", path.join(framesDir, processedFilename)]);
    return { processedFilename, processing, outputSize: crop ? { width: crop.width, height: crop.height } : source };
  } catch (err) {
    // Degrade gracefully: keep the original frame and record why.
    notes.push(`processing failed, original kept: ${errorMessage(err)}`);
    processing.crop = null;
    processing.angleDeg = 0;
    processing.tone = null;
    return unchanged();
  }
}

export interface LabelSource {
  frame: Frame;
  /** Size of `frame.filename` on disk. */
  size: { width: number; height: number };
}

/**
 * Detect label/tag regions in the first `scanFrames` photos of an item and write zoomed crops as extra
 * frames (`role: "label"`, not selected as listing photos by default). Duplicates of the same label across
 * near-identical frames are dropped. Never throws: failures just produce no label frames.
 */
export async function extractLabelCrops(
  framesDir: string,
  sources: readonly LabelSource[],
  { maxCrops = 2, scanFrames = 2, onNote }: { maxCrops?: number; scanFrames?: number; onNote?: (msg: string) => void } = {},
): Promise<Frame[]> {
  if (maxCrops <= 0) return [];
  const found: Array<{ src: LabelSource; rect: Rect; norm: Box; score: number }> = [];
  for (const src of sources.slice(0, scanFrames)) {
    try {
      const lw = Math.min(LABEL_ANALYSIS_WIDTH, src.size.width);
      const img = await decodeRgb(path.join(framesDir, src.frame.filename), lw);
      const cands = detectLabelRegions(toGray(img));
      const sx = src.size.width / img.width;
      const sy = src.size.height / img.height;
      for (const c of cands) {
        const pad = Math.max(c.box.x1 - c.box.x0, c.box.y1 - c.box.y0) * 0.2;
        const x0 = Math.max(0, (c.box.x0 - pad) * sx);
        const y0 = Math.max(0, (c.box.y0 - pad) * sy);
        const x1 = Math.min(src.size.width, (c.box.x1 + pad) * sx);
        const y1 = Math.min(src.size.height, (c.box.y1 + pad) * sy);
        const rect: Rect = { x: even(x0), y: even(y0), width: even(x1 - even(x0)), height: even(y1 - even(y0)) };
        const norm: Box = { x0: x0 / src.size.width, y0: y0 / src.size.height, x1: x1 / src.size.width, y1: y1 / src.size.height };
        if (found.some((f) => boxIoU(f.norm, norm) > 0.3)) continue;
        found.push({ src, rect, norm, score: c.score });
      }
    } catch (err) {
      onNote?.(`label scan failed for ${src.frame.filename}: ${errorMessage(err)}`);
    }
  }
  const best = found.sort((a, b) => b.score - a.score).slice(0, maxCrops);
  const frames: Frame[] = [];
  for (const [k, f] of best.entries()) {
    const long = Math.max(f.rect.width, f.rect.height);
    const zoom = Math.min(4, Math.max(1, 720 / long));
    const ow = even(f.rect.width * zoom);
    const oh = even(f.rect.height * zoom);
    const filename = `label-${f.src.frame.filename.replace(/(-proc)?\.jpg$/, "")}-${k}-${shortId()}.jpg`;
    const out = path.join(framesDir, filename);
    try {
      await run(ffmpegBin(), [
        "-v", "error", "-nostdin", "-i", path.join(framesDir, f.src.frame.filename),
        "-vf", `crop=${f.rect.width}:${f.rect.height}:${f.rect.x}:${f.rect.y},scale=${ow}:${oh}:flags=lanczos`,
        "-frames:v", "1", "-q:v", "2", "-y", out,
      ]);
      frames.push({
        id: shortId("f-"),
        filename,
        originalFilename: filename,
        timestampSec: f.src.frame.timestampSec,
        sharpness: f.src.frame.sharpness,
        selected: false,
        order: 0,
        role: "label",
        sourceFrameId: f.src.frame.id,
        region: f.rect,
      });
    } catch (err) {
      await rm(out, { force: true });
      onNote?.(`label crop failed: ${errorMessage(err)}`);
    }
  }
  return frames;
}
