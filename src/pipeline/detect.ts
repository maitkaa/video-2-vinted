/**
 * Tabletop item detection (pure TypeScript):
 *  - background colour = per-channel median of a thin border strip (the table)
 *  - foreground mask = colour distance from the background above an adaptive threshold
 *  - morphological opening + connected components (keeps multi-part items such as a pair of shoes)
 *  - skew = angle of the minimum-area bounding rectangle, searched within ±maxDeg
 */
import type { Box, Rgb, RgbImage } from "./image.js";
import { percentile } from "./image.js";

export interface Detection {
  reliable: boolean;
  /** Why detection is unreliable (or a note about the result). */
  reason: string | null;
  background: Rgb;
  /** Foreground mask (1 = item) at the analysis resolution. */
  mask: Uint8Array;
  width: number;
  height: number;
  /** Bounding box of the item (analysis pixels), null if nothing was found. */
  box: Box | null;
  /** Item pixels / frame pixels. */
  coverage: number;
  /** Colour-distance threshold that was used. */
  threshold: number;
}

/** Per-channel median of the border strip + statistics of how uniform it is. */
export function estimateBackground(img: RgbImage, stripFrac = 0.04): { color: Rgb; spread: number; borderDistances: number[] } {
  const { width: w, height: h, data } = img;
  const strip = Math.max(1, Math.round(Math.min(w, h) * stripFrac));
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  const idx: number[] = [];
  for (let y = 0; y < h; y++) {
    const edgeRow = y < strip || y >= h - strip;
    for (let x = 0; x < w; x++) {
      if (!edgeRow && x >= strip && x < w - strip) continue;
      const i = (y * w + x) * 3;
      idx.push(i);
      hist[0]![data[i]!]!++;
      hist[1]![data[i + 1]!]!++;
      hist[2]![data[i + 2]!]!++;
    }
  }
  const med = (hh: Uint32Array) => {
    let acc = 0;
    for (let v = 0; v < 256; v++) if ((acc += hh[v]!) * 2 >= idx.length) return v;
    return 255;
  };
  const color: Rgb = [med(hist[0]!), med(hist[1]!), med(hist[2]!)];
  const borderDistances = idx.map((i) => colorDistance(data[i]!, data[i + 1]!, data[i + 2]!, color));
  return { color, spread: percentile(borderDistances, 0.5), borderDistances };
}

export function colorDistance(r: number, g: number, b: number, c: Rgb): number {
  const dr = r - c[0];
  const dg = g - c[1];
  const db = b - c[2];
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

function erode(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let y = 1; y < h - 1; y++)
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      out[i] = mask[i]! & mask[i - 1]! & mask[i + 1]! & mask[i - w]! & mask[i + w]! & mask[i - w - 1]! & mask[i - w + 1]! & mask[i + w - 1]! & mask[i + w + 1]!;
    }
  return out;
}

function dilate(mask: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(mask.length);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let v = 0;
      for (let dy = -1; dy <= 1 && !v; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx >= 0 && xx < w && mask[yy * w + xx]) {
            v = 1;
            break;
          }
        }
      }
      out[y * w + x] = v;
    }
  return out;
}

/** 4-connected components; returns a label image and per-component pixel counts + boxes. */
export function components(mask: Uint8Array, w: number, h: number): { labels: Int32Array; comps: Array<{ label: number; area: number; box: Box }> } {
  const labels = new Int32Array(mask.length).fill(-1);
  const comps: Array<{ label: number; area: number; box: Box }> = [];
  const stack: number[] = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || labels[start] !== -1) continue;
    const label = comps.length;
    const box: Box = { x0: w, y0: h, x1: 0, y1: 0 };
    let area = 0;
    labels[start] = label;
    stack.push(start);
    while (stack.length) {
      const i = stack.pop()!;
      const x = i % w;
      const y = (i - x) / w;
      area++;
      if (x < box.x0) box.x0 = x;
      if (y < box.y0) box.y0 = y;
      if (x + 1 > box.x1) box.x1 = x + 1;
      if (y + 1 > box.y1) box.y1 = y + 1;
      const nb = [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1];
      for (const j of nb) {
        if (j >= 0 && mask[j] && labels[j] === -1) {
          labels[j] = label;
          stack.push(j);
        }
      }
    }
    comps.push({ label, area, box });
  }
  return { labels, comps };
}

/**
 * Detect the item on a plain tabletop background. Unreliable (with a reason) when the border isn't a
 * uniform surface, when nothing stands out from it, or when the "item" is just noise.
 */
export function detectItem(img: RgbImage): Detection {
  const { width: w, height: h, data } = img;
  const bg = estimateBackground(img);
  const base = { background: bg.color, width: w, height: h };
  // Adaptive threshold: well above the border's own colour noise, never below a sane floor.
  const threshold = Math.min(120, Math.max(28, percentile(bg.borderDistances, 0.9) * 1.6 + 12));
  const empty = new Uint8Array(w * h);
  if (bg.spread > 24) {
    return { ...base, reliable: false, reason: `background is not a plain surface (border colour spread ${bg.spread.toFixed(0)})`, mask: empty, box: null, coverage: 0, threshold };
  }
  let mask: Uint8Array = new Uint8Array(w * h);
  for (let i = 0, j = 0; i < mask.length; i++, j += 3) mask[i] = colorDistance(data[j]!, data[j + 1]!, data[j + 2]!, bg.color) > threshold ? 1 : 0;
  mask = dilate(erode(mask, w, h), w, h);
  const { labels, comps } = components(mask, w, h);
  const largest = comps.reduce((m, c) => Math.max(m, c.area), 0);
  const minArea = Math.max(largest * 0.15, w * h * 0.002);
  const keep = new Set(comps.filter((c) => c.area >= minArea).map((c) => c.label));
  const out = new Uint8Array(w * h);
  let area = 0;
  const box: Box = { x0: w, y0: h, x1: 0, y1: 0 };
  for (const c of comps) {
    if (!keep.has(c.label)) continue;
    box.x0 = Math.min(box.x0, c.box.x0);
    box.y0 = Math.min(box.y0, c.box.y0);
    box.x1 = Math.max(box.x1, c.box.x1);
    box.y1 = Math.max(box.y1, c.box.y1);
  }
  for (let i = 0; i < out.length; i++) if (labels[i]! >= 0 && keep.has(labels[i]!)) {
    out[i] = 1;
    area++;
  }
  const coverage = area / (w * h);
  if (coverage < 0.01) return { ...base, reliable: false, reason: "no item stands out from the background", mask: out, box: null, coverage, threshold };
  return { ...base, reliable: true, reason: null, mask: out, box, coverage, threshold };
}

/** Boundary pixels of a mask (mask pixels with at least one 4-neighbour outside the mask). */
export function boundaryPoints(mask: Uint8Array, w: number, h: number): Array<[number, number]> {
  const pts: Array<[number, number]> = [];
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1 || !mask[i - 1] || !mask[i + 1] || !mask[i - w] || !mask[i + w]) pts.push([x + 0.5, y + 0.5]);
    }
  return pts;
}

/** Area of the bounding box of `pts` in a frame rotated by `deg` (counter-clockwise un-rotation of a clockwise skew). */
function rotatedBoxArea(pts: ReadonlyArray<[number, number]>, deg: number): number {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  let u0 = Infinity;
  let u1 = -Infinity;
  let v0 = Infinity;
  let v1 = -Infinity;
  for (const [x, y] of pts) {
    const u = x * c + y * s;
    const v = -x * s + y * c;
    if (u < u0) u0 = u;
    if (u > u1) u1 = u;
    if (v < v0) v0 = v;
    if (v > v1) v1 = v;
  }
  return (u1 - u0) * (v1 - v0);
}

export interface SkewEstimate {
  /** Clockwise skew of the item in degrees (rotate by -angleDeg to straighten). 0 = straight / ambiguous. */
  angleDeg: number;
  /** Relative bounding-box area reduction vs. 0° (how strongly the shape indicates a rotation). */
  gain: number;
  reason: string | null;
}

/**
 * Estimate how far the item is rotated (clockwise, image coordinates) using the minimum-area bounding
 * rectangle over [-maxDeg, maxDeg]: coarse 0.5° search, then 0.1° refinement. Round or irregular shapes
 * whose box area barely depends on the angle are reported as 0 (ambiguous) rather than guessed.
 */
export function estimateSkew(det: Detection, maxDeg = 15): SkewEstimate {
  if (!det.reliable || !det.box) return { angleDeg: 0, gain: 0, reason: det.reason ?? "no item detected" };
  if (maxDeg <= 0) return { angleDeg: 0, gain: 0, reason: "straightening disabled (max angle 0)" };
  const { box, width: w, height: h } = det;
  const touches = (box.x0 <= 1 ? 1 : 0) + (box.y0 <= 1 ? 1 : 0) + (box.x1 >= w - 1 ? 1 : 0) + (box.y1 >= h - 1 ? 1 : 0);
  if (touches > 0) return { angleDeg: 0, gain: 0, reason: "item touches the frame edge; orientation can't be measured reliably" };
  let pts = boundaryPoints(det.mask, w, h);
  if (pts.length < 12) return { angleDeg: 0, gain: 0, reason: "item outline too small to measure orientation" };
  if (pts.length > 6000) pts = pts.filter((_, i) => i % Math.ceil(pts.length / 6000) === 0);
  let best = 0;
  let bestArea = rotatedBoxArea(pts, 0);
  const area0 = bestArea;
  for (let d = -maxDeg; d <= maxDeg + 1e-9; d += 0.5) {
    const a = rotatedBoxArea(pts, d);
    if (a < bestArea - 1e-9) {
      bestArea = a;
      best = d;
    }
  }
  for (let d = best - 0.5; d <= best + 0.5 + 1e-9; d += 0.1) {
    if (Math.abs(d) > maxDeg) continue;
    const a = rotatedBoxArea(pts, d);
    if (a < bestArea - 1e-9) {
      bestArea = a;
      best = d;
    }
  }
  const gain = area0 > 0 ? 1 - bestArea / area0 : 0;
  const angleDeg = Math.round(best * 10) / 10;
  if (Math.abs(angleDeg) < 0.7) return { angleDeg: 0, gain, reason: "item is already straight" };
  // A rotated rectangle shrinks its box noticeably when un-rotated; round/irregular shapes don't.
  if (gain < 0.02) return { angleDeg: 0, gain, reason: "orientation is ambiguous (round or irregular outline)" };
  if (Math.abs(angleDeg) >= maxDeg - 0.05) return { angleDeg: 0, gain, reason: `estimated rotation hits the ±${maxDeg}° bound; left as is` };
  return { angleDeg, gain, reason: null };
}

/** Expand a box by `margin` (fraction of its size) per side, clamp to the frame, snap to even pixels. */
export function expandBox(box: Box, margin: number, w: number, h: number): Box {
  const mx = (box.x1 - box.x0) * margin;
  const my = (box.y1 - box.y0) * margin;
  const m = Math.max(mx, my);
  const x0 = Math.max(0, Math.floor(box.x0 - m));
  const y0 = Math.max(0, Math.floor(box.y0 - m));
  const x1 = Math.min(w, Math.ceil(box.x1 + m));
  const y1 = Math.min(h, Math.ceil(box.y1 + m));
  return { x0, y0, x1, y1 };
}
