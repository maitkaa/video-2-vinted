/**
 * Bounded exposure / contrast / white-balance normalization for resale photos.
 *
 * Colour fidelity rules:
 *  - one shared black point and gain for all channels (a linear exposure stretch keeps hue and the
 *    chroma/luma ratio; it never boosts saturation on its own)
 *  - white balance only when the background is near-neutral (white/grey table or sheet), using it as the
 *    grey reference, clamped to ±8% per channel; coloured tables (wood) are left alone
 *  - exposure is a pure gain ≤ 1.8, only when the highlights are clearly underexposed
 *  - the black point only lifts for flat frames, and is reduced until saturation rises by ≤ 0.06 (p90)
 *  - gamma ≤ 1.35 and only to lift very dark frames; no `eq` saturation change, ever
 */
import type { ToneAdjustment } from "../types/index.js";
import { histogramPercentile, luma, percentile, type Rgb, type RgbImage } from "./image.js";

export interface ToneOptions {
  maxGain?: number;
  maxWhiteBalance?: number;
  maxGamma?: number;
  /** Largest allowed (p90) HSV-saturation increase from the black point. */
  maxSaturationIncrease?: number;
}

const OUT_LO = 4;
const TARGET_HI = 240;

function sat(r: number, g: number, b: number): number {
  const max = Math.max(r, g, b);
  return max > 0 ? (max - Math.min(r, g, b)) / max : 0;
}

/** 90th percentile of the per-pixel HSV saturation increase caused by a black point (sampled). */
function saturationIncrease(img: RgbImage, wb: readonly number[], bp: number): number {
  const deltas: number[] = [];
  const n = img.width * img.height;
  const step = Math.max(1, Math.floor(n / 4000));
  for (let i = 0; i < n; i += step) {
    const j = i * 3;
    const r = img.data[j]! * wb[0]!;
    const g = img.data[j + 1]! * wb[1]!;
    const b = img.data[j + 2]! * wb[2]!;
    if (Math.max(r, g, b) < bp + 8) continue; // pixels that end up near-black carry no visible colour
    deltas.push(sat(Math.max(0, r - bp), Math.max(0, g - bp), Math.max(0, b - bp)) - sat(r, g, b));
  }
  return percentile(deltas, 0.9);
}

/** Apply a tone adjustment to one 0..255 channel value (exact model of the ffmpeg filter chain below). */
export function applyTone(v: number, channel: 0 | 1 | 2, t: Pick<ToneAdjustment, "blackPoint" | "gain" | "whiteBalance" | "gamma">): number {
  const lin = Math.max(0, Math.min(255, (v * t.whiteBalance[channel] - t.blackPoint) * t.gain + (t.blackPoint > 0 ? OUT_LO : 0)));
  return 255 * Math.pow(lin / 255, 1 / t.gamma);
}

function meanLuma(img: RgbImage, mask?: Uint8Array, t?: ToneAdjustment): number {
  let sum = 0;
  let n = 0;
  const d = img.data;
  for (let i = 0, j = 0; i < img.width * img.height; i++, j += 3) {
    if (mask && !mask[i]) continue;
    const r = t ? applyTone(d[j]!, 0, t) : d[j]!;
    const g = t ? applyTone(d[j + 1]!, 1, t) : d[j + 1]!;
    const b = t ? applyTone(d[j + 2]!, 2, t) : d[j + 2]!;
    sum += luma(r, g, b);
    n++;
  }
  return n ? sum / n : 0;
}

/**
 * Compute a bounded tone adjustment from analysis pixels (ideally the cropped item region).
 * Returns null (with a note) when the frame is already well exposed.
 */
export function computeTone(img: RgbImage, background: Rgb | null, opts: ToneOptions = {}): { tone: ToneAdjustment | null; note: string } {
  const maxGain = opts.maxGain ?? 1.8;
  const maxWb = opts.maxWhiteBalance ?? 0.08;
  const maxGamma = opts.maxGamma ?? 1.35;
  const maxSatIncrease = opts.maxSaturationIncrease ?? 0.06;
  const n = img.width * img.height;
  if (n === 0) return { tone: null, note: "normalize skipped: empty image" };

  // White balance from a near-neutral background only.
  let wb: [number, number, number] = [1, 1, 1];
  let wbNote = "";
  if (background) {
    const [r, g, b] = background;
    const mean = (r + g + b) / 3;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    if (mean > 60 && chroma < 0.18 * mean) {
      wb = [mean / Math.max(1, r), mean / Math.max(1, g), mean / Math.max(1, b)].map((k) => Math.min(1 + maxWb, Math.max(1 - maxWb, k))) as [number, number, number];
    } else wbNote = "white balance skipped (background not neutral)";
  }

  const hist = new Uint32Array(256);
  for (let i = 0, j = 0; i < n; i++, j += 3) {
    const y = luma(img.data[j]! * wb[0], img.data[j + 1]! * wb[1], img.data[j + 2]! * wb[2]);
    hist[Math.max(0, Math.min(255, Math.round(y)))]!++;
  }
  const lo = histogramPercentile(hist, n, 0.005);
  const hi = histogramPercentile(hist, n, 0.995);
  // Black point: only for flat, low-contrast (hazy / dim) frames, at most half-way (dark items such as navy
  // or black are not crushed), and reduced until it no longer inflates saturation noticeably.
  let blackPoint = 0;
  if (hi - lo < 110 && lo > 12) {
    for (const bp of [Math.min(32, lo * 0.5), lo * 0.35, lo * 0.2, lo * 0.1]) {
      if (saturationIncrease(img, wb, bp) <= maxSatIncrease) {
        blackPoint = bp;
        break;
      }
    }
  }
  // Exposure: a pure gain (keeps hue and saturation) that lifts clearly underexposed highlights to ~240.
  // Highlights that are already reasonably bright are left alone (no "auto-brightening" of good shots).
  const gain = hi < 200 ? Math.min(maxGain, Math.max(1, (TARGET_HI - (blackPoint > 0 ? OUT_LO : 0)) / Math.max(1, hi - blackPoint))) : 1;

  const draft: ToneAdjustment = { blackPoint, gain, whiteBalance: wb, gamma: 1, meanLumaBefore: 0, meanLumaAfter: 0 };
  // Gamma: only lift underexposed frames (median after levels < 30%), bounded; never used to darken.
  const after = new Uint32Array(256);
  for (let i = 0, j = 0; i < n; i++, j += 3) {
    const y = luma(applyTone(img.data[j]!, 0, draft), applyTone(img.data[j + 1]!, 1, draft), applyTone(img.data[j + 2]!, 2, draft));
    after[Math.max(0, Math.min(255, Math.round(y)))]!++;
  }
  const median = histogramPercentile(after, n, 0.5) / 255;
  let gamma = 1;
  // Content-independent cue: the highlights are still dark even at maximum gain (true underexposure).
  const stillDark = (hi - blackPoint) * gain < TARGET_HI * 0.9;
  if (stillDark && median > 0.02 && median < 0.3) gamma = Math.min(maxGamma, Math.max(1, Math.log(median) / Math.log(0.36)));
  const tone: ToneAdjustment = {
    blackPoint: Math.round(blackPoint * 10) / 10,
    gain: round3(gain),
    whiteBalance: wb.map(round3) as [number, number, number],
    gamma: round3(gamma),
    meanLumaBefore: 0,
    meanLumaAfter: 0,
  };
  tone.meanLumaBefore = Math.round(meanLuma(img) * 10) / 10;
  tone.meanLumaAfter = Math.round(meanLuma(img, undefined, tone) * 10) / 10;

  const negligible =
    Math.abs(tone.gain - 1) < 0.05 && tone.blackPoint < 4 && Math.abs(tone.gamma - 1) < 0.03 && tone.whiteBalance.every((k) => Math.abs(k - 1) < 0.015);
  if (negligible) return { tone: null, note: `exposure already balanced; normalize skipped${wbNote ? `; ${wbNote}` : ""}` };
  return {
    tone,
    note: `normalized: gain ${tone.gain}, black point ${tone.blackPoint}, gamma ${tone.gamma}, WB ${tone.whiteBalance.join("/")}${wbNote ? `; ${wbNote}` : ""}`,
  };
}

/**
 * ffmpeg filters implementing `applyTone`: per-channel `colorlevels` for WB + black point + gain, then `eq`
 * for gamma only (saturation stays at 1).
 */
export function toneFilter(t: ToneAdjustment): string {
  const parts: string[] = [];
  const ch = ["r", "g", "b"] as const;
  const opts: string[] = [];
  const outLo = t.blackPoint > 0 ? OUT_LO : 0;
  ch.forEach((c, k) => {
    // out = a*in + b (0..1 units); colorlevels: out = (in - imin) / (imax - imin) * (omax - omin) + omin
    const a = t.whiteBalance[k]! * t.gain;
    const b = (outLo - t.blackPoint * t.gain) / 255;
    let imin = -b / a;
    let omin = 0;
    if (imin < 0) {
      omin = Math.min(1, b);
      imin = 0;
    }
    let imax = imin + (1 - omin) / a;
    let omax = 1;
    if (imax > 1) {
      imax = 1;
      omax = omin + a * (1 - imin);
    }
    opts.push(`${c}imin=${f4(imin)}`, `${c}imax=${f4(imax)}`, `${c}omin=${f4(omin)}`, `${c}omax=${f4(omax)}`);
  });
  parts.push(`colorlevels=${opts.join(":")}`);
  if (Math.abs(t.gamma - 1) >= 0.005) parts.push(`eq=gamma=${f4(t.gamma)}`);
  return parts.join(",");
}

function f4(n: number): string {
  return (Math.round(n * 10000) / 10000).toString();
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
