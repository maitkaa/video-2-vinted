/** Pure, deterministic motion analysis on grayscale frames (Uint8 luminance planes). */

/** Normalized mean absolute difference between two equally sized grayscale frames, in 0..1. */
export function frameDifference(a: Uint8Array, b: Uint8Array): number {
  if (a.length !== b.length) throw new Error("frame size mismatch");
  if (a.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / (a.length * 255);
}

/** Split a raw `gray` rawvideo buffer into frames of `width*height` bytes. */
export function splitRawFrames(buf: Buffer, width: number, height: number): Uint8Array[] {
  const size = width * height;
  const frames: Uint8Array[] = [];
  for (let off = 0; off + size <= buf.length; off += size) frames.push(new Uint8Array(buf.buffer, buf.byteOffset + off, size));
  return frames;
}

export interface StableSegment {
  /** Sample index of the first frame in the stable run. */
  startIndex: number;
  /** Sample index of the last frame in the stable run (inclusive). */
  endIndex: number;
  startSec: number;
  endSec: number;
  /** Mean frame-to-frame motion inside the run. */
  meanMotion: number;
}

export interface SegmentOptions {
  sampleFps: number;
  motionThreshold: number;
  driftThreshold: number;
  minStableSec: number;
  mergeSimilar: boolean;
}

/** motion[i] = difference between frame i-1 and i (motion[0] = 0). */
export function motionSeries(frames: readonly Uint8Array[]): number[] {
  return frames.map((f, i) => (i === 0 ? 0 : frameDifference(frames[i - 1]!, f)));
}

/**
 * Find "item on table" intervals: runs of consecutive samples whose frame-to-frame motion stays
 * below `motionThreshold` (and that don't drift more than `driftThreshold` from the run's first frame),
 * lasting at least `minStableSec`. High-motion samples (hands, swaps) separate runs.
 */
export function segmentStable(frames: readonly Uint8Array[], opts: SegmentOptions): StableSegment[] {
  const motion = motionSeries(frames);
  const dt = 1 / opts.sampleFps;
  /** `afterDrift`: the run began because the previous run drifted (not after a motion break). */
  const runs: Array<{ start: number; end: number; afterDrift: boolean }> = [];
  let start = -1;
  let startedByDrift = false;
  let anchor: Uint8Array | null = null;

  const close = (end: number) => {
    if (start >= 0 && end > start) runs.push({ start, end, afterDrift: startedByDrift });
    start = -1;
    startedByDrift = false;
    anchor = null;
  };

  for (let i = 1; i < frames.length; i++) {
    const still = motion[i]! < opts.motionThreshold;
    if (!still) {
      close(i - 1);
      continue;
    }
    if (start < 0) {
      start = i - 1;
      anchor = frames[i - 1]!;
    } else if (anchor && frameDifference(anchor, frames[i]!) > opts.driftThreshold) {
      // Slow drift (e.g. item slowly pushed in): end the run and start a new one here.
      close(i - 1);
      start = i;
      startedByDrift = true;
      anchor = frames[i]!;
    }
  }
  close(frames.length - 1);

  let segments: Array<StableSegment & { afterDrift: boolean }> = runs.map(({ start: s, end: e, afterDrift }) => {
    let m = 0;
    for (let i = s + 1; i <= e; i++) m += motion[i]!;
    return { startIndex: s, endIndex: e, startSec: s * dt, endSec: e * dt, meanMotion: e > s ? m / (e - s) : 0, afterDrift };
  });

  if (opts.mergeSimilar) segments = mergeSimilarSegments(frames, segments, opts.motionThreshold);
  return segments
    .filter((seg) => seg.endSec - seg.startSec + 1e-9 >= opts.minStableSec)
    .map(({ afterDrift: _afterDrift, ...seg }) => seg);
}

/**
 * Merge neighbouring stable runs separated by a motion burst whose content is essentially identical
 * (e.g. a hand briefly passed over the same item). Compares the middle frames of both runs.
 * Runs split by slow drift are never re-merged.
 */
function mergeSimilarSegments<S extends StableSegment & { afterDrift: boolean }>(frames: readonly Uint8Array[], segments: S[], threshold: number): S[] {
  const out: S[] = [];
  for (const seg of segments) {
    const prev = out[out.length - 1];
    if (prev && !seg.afterDrift) {
      const a = frames[Math.floor((prev.startIndex + prev.endIndex) / 2)]!;
      const b = frames[Math.floor((seg.startIndex + seg.endIndex) / 2)]!;
      if (frameDifference(a, b) < threshold) {
        const lenPrev = prev.endIndex - prev.startIndex;
        const lenSeg = seg.endIndex - seg.startIndex;
        out[out.length - 1] = {
          ...prev,
          endIndex: seg.endIndex,
          endSec: seg.endSec,
          meanMotion: (prev.meanMotion * lenPrev + seg.meanMotion * lenSeg) / Math.max(1, lenPrev + lenSeg),
        };
        continue;
      }
    }
    out.push(seg);
  }
  return out;
}
