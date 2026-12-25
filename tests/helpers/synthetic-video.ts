import { spawnSync } from "node:child_process";
import path from "node:path";

export interface SyntheticVideoOptions {
  width?: number;
  height?: number;
  fps?: number;
  holdSec?: number;
  /** Per-scene hold durations (seconds), overriding `holdSec` (e.g. one long stationary item). */
  holdSecs?: number[];
  transitionSec?: number;
  /** Seconds of slight defocus (gaussian blur) at the start of each hold, like autofocus hunting. */
  blurLeadSec?: number;
  /** Replace the full-frame textured items with tabletop scenes (item on a plain table). */
  scenes?: TabletopOptions[];
  /** Output file name inside `outDir`. */
  fileName?: string;
}

/** Static, textured "items" (geq expressions that don't depend on time → perfectly still). */
const ITEMS = [
  // Red/white checkerboard "shirt"
  "geq=r='if(mod(floor(X/16)+floor(Y/16),2),220,40)':g='if(mod(floor(X/16)+floor(Y/16),2),220,30)':b='if(mod(floor(X/16)+floor(Y/16),2),220,30)'",
  // Blue diagonal stripes "jeans"
  "geq=r='30+20*mod(floor((X+Y)/10),2)':g='60+40*mod(floor((X+Y)/10),2)':b='120+120*mod(floor((X+Y)/10),2)'",
  // Green concentric rings "bag"
  "geq=r='40':g='if(gt(sin(hypot(X-W/2,Y-H/2)/3),0),210,50)':b='if(gt(sin(hypot(X-W/2,Y-H/2)/3),0),90,30)'",
];

/**
 * Generate a synthetic "items placed on a table one by one" video with ffmpeg:
 *   transition, item1 (still), transition, item2, transition, item3, transition
 * where transitions are fast-moving "hand" blobs (high motion, like a hand swapping items).
 * Returns the timeline of item intervals.
 */
export function generateSyntheticItemsVideo(outDir: string, opts: SyntheticVideoOptions = {}) {
  const { width = 320, height = 240, fps = 25, holdSec = 2, transitionSec = 1, blurLeadSec = 0.5 } = opts;
  const out = path.join(outDir, opts.fileName ?? "synthetic-items.mp4");
  const inputs: string[] = [];
  const labels: string[] = [];
  const timeline: Array<{ startSec: number; endSec: number; sharpFromSec: number }> = [];
  let t = 0;
  const addTransition = () => {
    const d = `r=${fps}:d=${transitionSec}`;
    // Two skin-coloured "hands" sweeping across the table quickly in opposite directions.
    const hw = Math.round(width * 0.35);
    const hh = Math.round(height * 0.6);
    inputs.push(
      "-f",
      "lavfi",
      "-i",
      `color=c=0x7a5c3c:s=${width}x${height}:${d}[bg];` +
        `color=c=0xf0c8a0:s=${hw}x${hh}:${d}[h1];` +
        `color=c=0xd9a77f:s=${Math.round(hw * 0.9)}x${Math.round(hh * 0.85)}:${d}[h2];` +
        `[bg][h1]overlay=x='mod(t*700,W)-60':y=H*0.15:shortest=1[a];` +
        `[a][h2]overlay=x='W-mod(t*900,W)':y=H*0.35:shortest=1[out0]`,
    );
    t += transitionSec;
  };
  addTransition();
  const scenes = opts.scenes ?? ITEMS;
  for (const [k, item] of scenes.entries()) {
    const hold = opts.holdSecs?.[k] ?? holdSec;
    const src = (d: number, extra = "") =>
      typeof item === "string"
        ? `nullsrc=s=${width}x${height}:r=${fps}:d=${d},${item}${extra ? `,${extra}` : ""}`
        : tabletopGraph({ width, height, ...item }, d, fps, extra);
    if (blurLeadSec > 0) inputs.push("-f", "lavfi", "-i", src(blurLeadSec, "gblur=sigma=1.5"));
    inputs.push("-f", "lavfi", "-i", src(hold - blurLeadSec));
    timeline.push({ startSec: t, endSec: t + hold, sharpFromSec: t + blurLeadSec });
    t += hold;
    addTransition();
  }
  const n = inputs.filter((a) => a === "-i").length;
  for (let i = 0; i < n; i++) labels.push(`[${i}:v]format=yuv420p,setsar=1[v${i}]`);
  const filter = `${labels.join(";")};${Array.from({ length: n }, (_, i) => `[v${i}]`).join("")}concat=n=${n}:v=1:a=0[out]`;
  const encode = (codec: string[]) =>
    spawnSync("ffmpeg", ["-v", "error", "-y", ...inputs, "-filter_complex", filter, "-map", "[out]", ...codec, "-pix_fmt", "yuv420p", out], {
      encoding: "utf8",
    });
  let res = encode(["-c:v", "libx264", "-preset", "veryfast", "-crf", "18"]);
  if (res.status !== 0) res = encode(["-c:v", "mpeg4", "-q:v", "2"]);
  if (res.status !== 0) throw new Error(`ffmpeg failed to generate synthetic video: ${res.stderr}`);
  return { path: out, timeline, durationSec: t };
}

/** Write a small solid-colour JPG (for seeding store-level tests without a full pipeline run). */
export function writeTestJpg(file: string, color = "0x3366cc", size = "64x48"): void {
  const res = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `color=c=${color}:s=${size}:d=0.04`, "-frames:v", "1", file], {
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`ffmpeg failed to write jpg: ${res.stderr}`);
}

export interface TabletopOptions {
  width?: number;
  height?: number;
  /** Table colour (plain surface). */
  background?: string;
  itemColor?: string;
  itemWidth?: number;
  itemHeight?: number;
  /** Clockwise rotation of the item in degrees. */
  angleDeg?: number;
  /** Item centre (px). Defaults to the frame centre. */
  cx?: number;
  cy?: number;
  /** Draw a white care label with barcode-like black bars on the item. */
  label?: boolean;
  /** Global brightness multiplier (< 1 = dim lighting). */
  brightness?: number;
}

/** Ground truth for a tabletop scene: axis-aligned bounds of the rotated item + label centre (px). */
export function tabletopTruth(opts: TabletopOptions = {}) {
  const { width = 640, height = 480, itemWidth = 220, itemHeight = 280, angleDeg = 0 } = opts;
  const cx = opts.cx ?? width / 2;
  const cy = opts.cy ?? height / 2;
  const a = (angleDeg * Math.PI) / 180;
  const bw = itemWidth * Math.abs(Math.cos(a)) + itemHeight * Math.abs(Math.sin(a));
  const bh = itemWidth * Math.abs(Math.sin(a)) + itemHeight * Math.abs(Math.cos(a));
  // Label sits at item-local offset (-itemWidth*0.2, -itemHeight*0.25) from the item centre.
  const lx = -itemWidth * 0.2;
  const ly = -itemHeight * 0.25;
  return {
    box: { x0: cx - bw / 2, y0: cy - bh / 2, x1: cx + bw / 2, y1: cy + bh / 2 },
    label: { x: cx + lx * Math.cos(a) - ly * Math.sin(a), y: cy + lx * Math.sin(a) + ly * Math.cos(a) },
  };
}

/**
 * lavfi graph of one item lying on a plain table (static, so it's perfectly still in videos).
 * `extra` filters are appended to the final frame (e.g. blur).
 */
export function tabletopGraph(opts: TabletopOptions = {}, durationSec = 0.04, fps = 25, extra = ""): string {
  const {
    width = 640,
    height = 480,
    background = "0xd8d4cc",
    itemColor = "0x2b3f73",
    itemWidth = 220,
    itemHeight = 280,
    angleDeg = 0,
    label = false,
    brightness = 1,
  } = opts;
  const cx = opts.cx ?? width / 2;
  const cy = opts.cy ?? height / 2;
  const d = `r=${fps}:d=${durationSec}`;
  const draw: string[] = [];
  if (label) {
    const lw = Math.round(itemWidth * 0.36);
    const lh = Math.round(itemHeight * 0.2);
    const lx = Math.round(itemWidth / 2 - itemWidth * 0.2 - lw / 2);
    const ly = Math.round(itemHeight / 2 - itemHeight * 0.25 - lh / 2);
    draw.push(`drawbox=x=${lx}:y=${ly}:w=${lw}:h=${lh}:c=white:t=fill`);
    // Barcode-like bars of varying width + two "text" lines.
    let x = lx + 4;
    let k = 0;
    while (x < lx + lw - 6) {
      const bw = 1 + ((k * 7) % 3);
      draw.push(`drawbox=x=${x}:y=${ly + 4}:w=${bw}:h=${Math.round(lh * 0.5)}:c=black:t=fill`);
      x += bw + 2 + (k % 2);
      k++;
    }
    for (let line = 0; line < 2; line++) {
      const y = ly + Math.round(lh * 0.62) + line * 5;
      for (let xx = lx + 4; xx < lx + lw - 8; xx += 7) draw.push(`drawbox=x=${xx}:y=${y}:w=5:h=2:c=black:t=fill`);
    }
  }
  const ang = `${angleDeg}*PI/180`;
  const item = [`color=c=${itemColor}:s=${itemWidth}x${itemHeight}:${d}`, ...draw, "format=rgba", `rotate=${ang}:c=none:ow=rotw(${ang}):oh=roth(${ang}):bilinear=1`].join(",");
  const post = [brightness !== 1 ? `colorlevels=romax=${brightness}:gomax=${brightness}:bomax=${brightness}` : "", extra, "format=yuv420p"].filter(Boolean).join(",");
  return `color=c=${background}:s=${width}x${height}:${d}[bg];${item}[it];[bg][it]overlay=x=${cx}-w/2:y=${cy}-h/2:shortest=1,${post}[out0]`;
}

/** Render a tabletop scene to a JPG (or PNG) still. */
export function writeTabletopImage(file: string, opts: TabletopOptions = {}): string {
  const res = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", tabletopGraph(opts), "-frames:v", "1", "-q:v", "2", file], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`ffmpeg failed to write tabletop image: ${res.stderr}`);
  return file;
}
