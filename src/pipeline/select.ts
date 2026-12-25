/** Pure frame-selection helpers (no I/O), shared by extraction and review operations (merge). */

/**
 * Keep the `count` sharpest candidates, preferring temporal spread among near-best frames:
 * pass 1 takes sharp candidates (>= 60% of the best) that are at least `minGapSec` apart,
 * pass 2 fills any remaining slots purely by sharpness. Result is sorted sharpest-first.
 */
export function pickSharpest<T extends { t: number; sharpness: number }>(candidates: readonly T[], count: number, minGapSec: number): T[] {
  const sorted = [...candidates].sort((a, b) => b.sharpness - a.sharpness || a.t - b.t);
  const best = sorted[0]?.sharpness ?? 0;
  const picked: T[] = [];
  for (const c of sorted) {
    if (picked.length >= count) break;
    if (c.sharpness < best * 0.6) break;
    if (picked.every((p) => Math.abs(p.t - c.t) >= minGapSec)) picked.push(c);
  }
  for (const c of sorted) {
    if (picked.length >= count) break;
    if (!picked.includes(c)) picked.push(c);
  }
  return picked.sort((a, b) => b.sharpness - a.sharpness || a.t - b.t);
}
