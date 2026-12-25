/** Minimal RGB image helpers (pure TypeScript) + ffmpeg-backed decode. No native dependencies. */
import { AppError } from "../util/errors.js";
import { ffmpegBin, ffprobeBin, run } from "./ffmpeg.js";

export interface RgbImage {
  width: number;
  height: number;
  /** Interleaved RGB, 3 bytes per pixel, row-major. */
  data: Uint8Array;
}

export interface GrayImage {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface Box {
  x0: number;
  y0: number;
  /** Exclusive. */
  x1: number;
  /** Exclusive. */
  y1: number;
}

export type Rgb = [number, number, number];

/** Image dimensions via ffprobe (works for JPG/PNG as well as videos). */
export async function imageSize(file: string): Promise<{ width: number; height: number }> {
  const { stdout } = await run(ffprobeBin(), ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", file]);
  const s = (JSON.parse(stdout.toString("utf8")) as { streams?: Array<{ width?: number; height?: number }> }).streams?.[0];
  if (!s?.width || !s.height) throw new AppError(`Could not read image size: ${file}`, 500, "pipeline_error");
  return { width: s.width, height: s.height };
}

/**
 * Decode an image (or the first frame of a video) to RGB at `width` px wide (aspect kept, even height),
 * optionally after a prefix filter chain (e.g. a rotation) so analysis sees exactly what ffmpeg will output.
 */
export async function decodeRgb(file: string, width: number, prefixFilter?: string): Promise<RgbImage> {
  const w = Math.max(2, Math.round(width / 2) * 2);
  const vf = [prefixFilter, `scale=${w}:-2:flags=area`, "format=rgb24"].filter(Boolean).join(",");
  const { stdout } = await run(ffmpegBin(), ["-v", "error", "-nostdin", "-i", file, "-vf", vf, "-frames:v", "1", "-f", "rawvideo", "pipe:1"]);
  const height = Math.floor(stdout.length / (w * 3));
  if (height < 2) throw new AppError(`Could not decode image: ${file}`, 500, "pipeline_error");
  return { width: w, height, data: new Uint8Array(stdout.buffer, stdout.byteOffset, w * height * 3) };
}

export function luma(r: number, g: number, b: number): number {
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function toGray(img: RgbImage): GrayImage {
  const out = new Uint8Array(img.width * img.height);
  for (let i = 0, j = 0; i < out.length; i++, j += 3) out[i] = Math.round(luma(img.data[j]!, img.data[j + 1]!, img.data[j + 2]!));
  return { width: img.width, height: img.height, data: out };
}

/** Copy a sub-rectangle of an RGB image. */
export function cropRgb(img: RgbImage, box: Box): RgbImage {
  const x0 = Math.max(0, Math.floor(box.x0));
  const y0 = Math.max(0, Math.floor(box.y0));
  const x1 = Math.min(img.width, Math.ceil(box.x1));
  const y1 = Math.min(img.height, Math.ceil(box.y1));
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  const out = new Uint8Array(w * h * 3);
  for (let y = 0; y < h; y++) out.set(img.data.subarray(((y0 + y) * img.width + x0) * 3, ((y0 + y) * img.width + x0 + w) * 3), y * w * 3);
  return { width: w, height: h, data: out };
}

/** p-th percentile (0..1) of an 8-bit histogram. */
export function histogramPercentile(hist: ArrayLike<number>, total: number, p: number): number {
  const target = Math.max(0, Math.min(total - 1, p * (total - 1)));
  let acc = 0;
  for (let v = 0; v < hist.length; v++) {
    acc += hist[v]!;
    if (acc > target) return v;
  }
  return hist.length - 1;
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.round(p * (sorted.length - 1))));
  return sorted[idx]!;
}

export function rgbHex([r, g, b]: Rgb): string {
  return `#${[r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, "0")).join("")}`;
}

/** ffmpeg colour syntax (0xRRGGBB). */
export function ffColor(c: Rgb): string {
  return `0x${rgbHex(c).slice(1)}`;
}
