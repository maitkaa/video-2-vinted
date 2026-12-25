/**
 * Verbatim copy of the pre-streaming (whole-array) segmentation from src/pipeline/motion.ts at b755a0f.
 * Used only as a reference oracle: the streaming segmenter must produce identical results.
 */
import { frameDifference, type SegmentOptions, type StableSegment } from "../../src/pipeline/motion.js";

/** motion[i] = difference between frame i-1 and i (motion[0] = 0). */
function motionSeries(frames: readonly Uint8Array[]): number[] {
  return frames.map((f, i) => (i === 0 ? 0 : frameDifference(frames[i - 1]!, f)));
}

/**
 * Find "item on table" intervals: runs of consecutive samples whose frame-to-frame motion stays
 * below `motionThreshold` (and that don't drift more than `driftThreshold` from the run's first frame),
 * lasting at least `minStableSec`. High-motion samples (hands, swaps) separate runs.
 */
export function referenceSegmentStable(frames: readonly Uint8Array[], opts: SegmentOptions): StableSegment[] {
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
