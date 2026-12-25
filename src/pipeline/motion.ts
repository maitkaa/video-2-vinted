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
 *
 * Array convenience wrapper around `StreamingSegmenter` (frames are already in memory, so no retention limit).
 */
export function segmentStable(frames: readonly Uint8Array[], opts: SegmentOptions): StableSegment[] {
  const seg = new StreamingSegmenter(opts, { maxRetainedFrames: Number.POSITIVE_INFINITY });
  for (const f of frames) seg.push(f);
  return seg.finish();
}

/** Default memory budget for frames retained by `StreamingSegmenter` (mergeSimilar mid-frame lookups). */
export const DEFAULT_RETAIN_BUDGET_BYTES = 32 * 1024 * 1024;

export interface StreamingSegmenterOptions {
  /** Byte budget for retained frames (default 32 MiB). Ignored when `maxRetainedFrames` is set. */
  maxRetainedBytes?: number;
  /** Hard cap on retained frames (overrides the byte budget). */
  maxRetainedFrames?: number;
}

export interface SegmenterStats {
  samples: number;
  /** Most frames held at once (prev/anchor/mid frames excluded: they're 3 more at most). */
  peakRetainedFrames: number;
  /** Retention cap in frames. */
  retainedLimit: number;
  /** True if the cap was hit and older retained frames were thinned (mid-frame lookups became approximate). */
  decimated: boolean;
}

type Seg = StableSegment & { afterDrift: boolean };

/**
 * Incremental (streaming) version of the stable-segment detector: feed grayscale frames one at a time with
 * `push`, then call `finish`. Memory stays roughly constant regardless of video length:
 *  - always kept: the previous frame, the current run's anchor frame, the per-sample motion series (numbers)
 *    and the segments found so far;
 *  - with `mergeSimilar`, the "middle frame" of the last segment plus the frames from that middle onwards
 *    (a later merge's middle frame may lie anywhere in that window). This window is bounded by an explicit
 *    budget; when full it is thinned by half (oldest first), so lookups then use the nearest retained frame.
 *    Inside a stable run neighbouring samples are near-identical, so this only matters for very long windows
 *    (≈ 25 min at the default 96 px analysis width and 4 fps), and never changes results below the budget.
 * Results are identical to the former whole-array implementation whenever `stats.decimated` is false.
 */
export class StreamingSegmenter {
  private readonly motion: number[] = [];
  private prev: Uint8Array | null = null;
  private n = 0;
  private start = -1;
  private startedByDrift = false;
  private anchor: Uint8Array | null = null;
  private readonly out: Seg[] = [];
  /** Middle frame of `out.at(-1)` (exact copy, kept even when the window is thinned). */
  private lastMid: Uint8Array | null = null;
  /** Retained frames in ascending index order (only with mergeSimilar). */
  private retained: Array<{ index: number; frame: Uint8Array }> = [];
  private retainedLimit: number;
  private peakRetained = 0;
  private decimated = false;
  private finished = false;

  constructor(
    private readonly opts: SegmentOptions,
    private readonly limits: StreamingSegmenterOptions = {},
  ) {
    this.retainedLimit = limits.maxRetainedFrames ?? Number.POSITIVE_INFINITY;
  }

  get stats(): SegmenterStats {
    return { samples: this.n, peakRetainedFrames: this.peakRetained, retainedLimit: this.retainedLimit, decimated: this.decimated };
  }

  push(frame: Uint8Array): void {
    if (this.finished) throw new Error("segmenter already finished");
    const i = this.n++;
    if (i === 0) {
      if (this.limits.maxRetainedFrames === undefined) {
        this.retainedLimit = Math.max(16, Math.floor((this.limits.maxRetainedBytes ?? DEFAULT_RETAIN_BUDGET_BYTES) / Math.max(1, frame.length)));
      }
      this.prev = frame;
      this.motion.push(0);
      this.retain(i, frame);
      return;
    }
    const before = this.prev!;
    const m = frameDifference(before, frame);
    this.motion.push(m);
    this.prev = frame;
    this.retain(i, frame);
    if (!(m < this.opts.motionThreshold)) {
      this.close(i - 1);
    } else if (this.start < 0) {
      this.start = i - 1;
      this.anchor = before;
    } else if (frameDifference(this.anchor!, frame) > this.opts.driftThreshold) {
      // Slow drift (e.g. item slowly pushed in): end the run and start a new one here.
      this.close(i - 1);
      this.start = i;
      this.startedByDrift = true;
      this.anchor = frame;
    }
    this.prune();
  }

  /** Close the last run and return the segments lasting at least `minStableSec`. */
  finish(): StableSegment[] {
    if (!this.finished) {
      this.close(this.n - 1);
      this.finished = true;
      this.retained = [];
      this.prev = null;
      this.lastMid = null;
    }
    return this.out
      .filter((seg) => seg.endSec - seg.startSec + 1e-9 >= this.opts.minStableSec)
      .map(({ afterDrift: _afterDrift, ...seg }) => seg);
  }

  private close(end: number): void {
    const s = this.start;
    if (s >= 0 && end > s) {
      const dt = 1 / this.opts.sampleFps;
      let m = 0;
      for (let k = s + 1; k <= end; k++) m += this.motion[k]!;
      this.addSegment({ startIndex: s, endIndex: end, startSec: s * dt, endSec: end * dt, meanMotion: end > s ? m / (end - s) : 0, afterDrift: this.startedByDrift });
    }
    this.start = -1;
    this.startedByDrift = false;
    this.anchor = null;
  }

  /**
   * Merge neighbouring stable runs separated by a motion burst whose content is essentially identical
   * (e.g. a hand briefly passed over the same item). Compares the middle frames of both runs.
   * Runs split by slow drift are never re-merged.
   */
  private addSegment(seg: Seg): void {
    if (!this.opts.mergeSimilar) {
      this.out.push(seg);
      return;
    }
    const prev = this.out[this.out.length - 1];
    if (prev && !seg.afterDrift && this.lastMid) {
      const b = this.frameAt(Math.floor((seg.startIndex + seg.endIndex) / 2));
      if (frameDifference(this.lastMid, b) < this.opts.motionThreshold) {
        const lenPrev = prev.endIndex - prev.startIndex;
        const lenSeg = seg.endIndex - seg.startIndex;
        const merged: Seg = {
          ...prev,
          endIndex: seg.endIndex,
          endSec: seg.endSec,
          meanMotion: (prev.meanMotion * lenPrev + seg.meanMotion * lenSeg) / Math.max(1, lenPrev + lenSeg),
        };
        this.out[this.out.length - 1] = merged;
        this.lastMid = this.frameAt(Math.floor((merged.startIndex + merged.endIndex) / 2));
        return;
      }
    }
    this.out.push(seg);
    this.lastMid = this.frameAt(Math.floor((seg.startIndex + seg.endIndex) / 2));
  }

  private retain(index: number, frame: Uint8Array): void {
    if (!this.opts.mergeSimilar) return;
    this.retained.push({ index, frame });
    if (this.retained.length > this.retainedLimit) {
      // Thin by half, always keeping the newest frame.
      const len = this.retained.length;
      this.retained = this.retained.filter((_, k) => (len - 1 - k) % 2 === 0);
      this.decimated = true;
    }
    this.peakRetained = Math.max(this.peakRetained, this.retained.length);
  }

  /** Drop retained frames no future comparison can need. */
  private prune(): void {
    if (!this.opts.mergeSimilar || this.retained.length === 0) return;
    const last = this.out[this.out.length - 1];
    // A future merge's middle frame lies at or after the last segment's middle; a future run starts at ≥ n-1.
    const lower = last ? Math.floor((last.startIndex + last.endIndex) / 2) : this.start >= 0 ? this.start : this.n - 1;
    let k = 0;
    while (k < this.retained.length - 1 && this.retained[k]!.index < lower) k++;
    if (k > 0) this.retained.splice(0, k);
  }

  /** Retained frame with the nearest index (exact unless the window was thinned). */
  private frameAt(index: number): Uint8Array {
    const r = this.retained;
    let lo = 0;
    let hi = r.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (r[mid]!.index < index) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0 && Math.abs(r[lo - 1]!.index - index) <= Math.abs(r[lo]!.index - index)) lo--;
    return r[lo]!.frame;
  }
}
