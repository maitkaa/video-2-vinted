/**
 * Clothing label / tag / barcode candidate detection (pure TypeScript).
 *
 * Text, care labels and barcodes are small, rectangular patches with many dense, high-contrast edges.
 * The image is split into tiles; a tile is "text-like" when its edge density and local contrast are high
 * *relative to the rest of the item* (so an all-over pattern such as a checkered shirt is not a label).
 * Neighbouring text-like tiles are grouped into rectangles and filtered by size, fill and aspect ratio.
 */
import { components } from "./detect.js";
import type { Box, GrayImage } from "./image.js";
import { percentile } from "./image.js";

export interface LabelCandidate {
  box: Box;
  score: number;
}

export interface LabelDetectOptions {
  tile?: number;
  maxCandidates?: number;
}

export function detectLabelRegions(gray: GrayImage, opts: LabelDetectOptions = {}): LabelCandidate[] {
  const { width: w, height: h, data } = gray;
  const t = opts.tile ?? Math.max(6, Math.round(Math.min(w, h) / 48));
  const tw = Math.floor(w / t);
  const th = Math.floor(h / t);
  if (tw < 6 || th < 6) return [];

  // Gradient magnitude (|dx| + |dy| with central differences).
  const grad = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      grad[i] = Math.min(255, (Math.abs(data[i + 1]! - data[i - 1]!) + Math.abs(data[i + w]! - data[i - w]!)) >> 1);
    }

  const density = new Float32Array(tw * th);
  const contrast = new Float32Array(tw * th);
  const score = new Float32Array(tw * th);
  for (let ty = 0; ty < th; ty++)
    for (let tx = 0; tx < tw; tx++) {
      let edges = 0;
      let mn = 255;
      let mx = 0;
      for (let y = ty * t; y < (ty + 1) * t; y++)
        for (let x = tx * t; x < (tx + 1) * t; x++) {
          const i = y * w + x;
          if (grad[i]! > 30) edges++;
          const v = data[i]!;
          if (v < mn) mn = v;
          if (v > mx) mx = v;
        }
      const k = ty * tw + tx;
      density[k] = edges / (t * t);
      contrast[k] = (mx - mn) / 255;
      score[k] = density[k]! * contrast[k]!;
    }

  // Reference level: how detailed the item itself is. Labels must stand out clearly from it.
  const all = Array.from(score);
  const ref = percentile(all, 0.75);
  const cutoff = Math.max(0.12, ref * 3);
  let mask: Uint8Array = new Uint8Array(tw * th);
  for (let k = 0; k < mask.length; k++) mask[k] = score[k]! >= cutoff && density[k]! >= 0.3 && contrast[k]! >= 0.35 ? 1 : 0;
  // Close small gaps between text lines (dilate 1 tile vertically/horizontally).
  const closed = new Uint8Array(mask.length);
  for (let ty = 0; ty < th; ty++)
    for (let tx = 0; tx < tw; tx++) {
      const k = ty * tw + tx;
      closed[k] = mask[k]! | (tx > 0 && tx < tw - 1 && mask[k - 1]! && mask[k + 1]! ? 1 : 0) | (ty > 0 && ty < th - 1 && mask[k - tw]! && mask[k + tw]! ? 1 : 0);
    }
  mask = closed;

  const { comps } = components(mask, tw, th);
  const out: LabelCandidate[] = [];
  for (const c of comps) {
    const bw = c.box.x1 - c.box.x0;
    const bh = c.box.y1 - c.box.y0;
    if (bw < 3 || bh < 2 || c.area < 6) continue;
    if (bw * bh > tw * th * 0.25) continue; // too large to be a label (whole item is detailed)
    if (c.area / (bw * bh) < 0.45) continue; // not rectangular enough (outline, scattered texture)
    if (Math.max(bw / bh, bh / bw) > 8) continue; // a seam or an edge line
    if (c.box.x0 === 0 || c.box.y0 === 0 || c.box.x1 === tw || c.box.y1 === th) continue; // cut off by the frame
    let s = 0;
    for (let ty = c.box.y0; ty < c.box.y1; ty++) for (let tx = c.box.x0; tx < c.box.x1; tx++) s += score[ty * tw + tx]!;
    const mean = s / (bw * bh);
    out.push({ box: { x0: c.box.x0 * t, y0: c.box.y0 * t, x1: c.box.x1 * t, y1: c.box.y1 * t }, score: Math.round(mean * Math.sqrt(c.area) * 1000) / 1000 });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, opts.maxCandidates ?? 3);
}

export function boxIoU(a: Box, b: Box): number {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const inter = ix * iy;
  const union = (a.x1 - a.x0) * (a.y1 - a.y0) + (b.x1 - b.x0) * (b.y1 - b.y0) - inter;
  return union > 0 ? inter / union : 0;
}
