import { spawnSync } from "node:child_process";
import path from "node:path";

export interface SyntheticVideoOptions {
  width?: number;
  height?: number;
  fps?: number;
  holdSec?: number;
  transitionSec?: number;
  /** Seconds of slight defocus (gaussian blur) at the start of each hold, like autofocus hunting. */
  blurLeadSec?: number;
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
  const out = path.join(outDir, "synthetic-items.mp4");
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
  for (const item of ITEMS) {
    if (blurLeadSec > 0) {
      inputs.push("-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=${fps}:d=${blurLeadSec},${item},gblur=sigma=1.5`);
    }
    inputs.push("-f", "lavfi", "-i", `nullsrc=s=${width}x${height}:r=${fps}:d=${holdSec - blurLeadSec},${item}`);
    timeline.push({ startSec: t, endSec: t + holdSec, sharpFromSec: t + blurLeadSec });
    t += holdSec;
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
