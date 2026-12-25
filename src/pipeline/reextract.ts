/**
 * Re-run extraction for a session (or selected items) with changed options, without silently destroying
 * review work.
 *
 * Session mode (no `itemIds`):
 *  - `approved`, `listed` and `exported` items are FROZEN: kept exactly as they are (frames included);
 *    newly detected segments that overlap them are discarded.
 *  - Other items are matched to new segments by time overlap (one-to-one, best overlap first). A match keeps
 *    the item id, status, AI draft, edits and lister results; only its time range and frames are replaced.
 *  - New segments without a match become new `pending` items.
 *  - Old items without a match are removed if they hold no review work. If any of them holds work (a draft,
 *    edits, `rejected` status or lister results), the call is refused with 409 `reextract_conflict` unless
 *    `force: true` is passed.
 *
 * Item mode (`itemIds`): re-picks and re-processes the photos inside each item's existing time range
 * (segmentation options don't apply). Drafts and edits are kept; an `approved` item goes back to `pending`
 * because its photos changed. `listed`/`exported` items are refused. Item mode never changes session
 * options, so `maxFrames` may be lowered for these items but not raised above the session's photo cap
 * (422 `photo_cap`; re-extract the whole session to raise the cap).
 *
 * Photo cap: re-extracted items get at most `maxFrames` photos (all selected). In session mode the new
 * `maxFrames` becomes the session's cap; open items kept with their old frames get their selection trimmed to
 * it (sharpest / most spread kept); frozen items keep their frames, and export/listing use at most the cap.
 *
 * Original frame files of replaced frames are deleted only when no item references them any more.
 */
import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ExtractOptionsOverridesSchema, ExtractOptionsSchema, type ExtractOptions, type Frame, type Item, type Session } from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { enforcePhotoCap, findItem, frameFiles, photoCap, renumberItems } from "../store/operations.js";
import { AppError } from "../util/errors.js";
import { nowIso } from "../util/misc.js";
import { analyzeVideo, extractSegmentFrames } from "./extract.js";
import { newItemFromExtracted } from "./ingest.js";
import { probeVideo } from "./probe.js";

export const ReextractRequestSchema = z
  .object({
    /** Option overrides layered over the session's current extraction options. */
    options: ExtractOptionsOverridesSchema.default({}),
    /** Only re-extract these items (photos within their current time range). */
    itemIds: z.array(z.string()).min(1).optional(),
    /** Allow removing unmatched items that hold review work. */
    force: z.boolean().default(false),
  })
  .strict();
export type ReextractRequest = z.input<typeof ReextractRequestSchema>;

export interface ReextractOutcome {
  session: Session;
  mode: "session" | "items";
  /** Items whose frames were replaced (ids preserved). */
  updated: string[];
  added: string[];
  removed: string[];
  /** Approved/listed/exported items left untouched. */
  frozen: string[];
  options: ExtractOptions;
}

const FROZEN = new Set(["approved", "listed", "exported"]);

export function hasReviewWork(item: Item): boolean {
  return !!item.draft || Object.keys(item.edits).length > 0 || item.status !== "pending" || item.results.length > 0;
}

function overlap(a: { startSec: number; endSec: number }, b: { startSec: number; endSec: number }): number {
  return Math.max(0, Math.min(a.endSec, b.endSec) - Math.max(a.startSec, b.startSec));
}

/** Overlap relative to the shorter interval (1 = one contains the other). */
export function overlapRatio(a: { startSec: number; endSec: number }, b: { startSec: number; endSec: number }): number {
  const shorter = Math.min(a.endSec - a.startSec, b.endSec - b.startSec);
  return shorter > 0 ? overlap(a, b) / shorter : 0;
}

/** Greedy one-to-one matching of old items to new segments by overlap ratio (≥ `min`). */
export function matchSegments<A extends { startSec: number; endSec: number }, B extends { startSec: number; endSec: number }>(
  olds: readonly A[],
  news: readonly B[],
  min = 0.5,
): Map<number, number> {
  const pairs: Array<[number, number, number]> = [];
  olds.forEach((o, i) => news.forEach((n, j) => pairs.push([i, j, overlapRatio(o, n)])));
  pairs.sort((a, b) => b[2] - a[2]);
  const usedOld = new Set<number>();
  const usedNew = new Set<number>();
  const match = new Map<number, number>(); // new index → old index
  for (const [i, j, r] of pairs) {
    if (r < min) break;
    if (usedOld.has(i) || usedNew.has(j)) continue;
    usedOld.add(i);
    usedNew.add(j);
    match.set(j, i);
  }
  return match;
}

async function cleanupUnreferenced(store: WorkspaceStore, session: Session, candidates: ReadonlySet<string>): Promise<void> {
  const referenced = new Set(session.items.flatMap((it) => it.frames.flatMap(frameFiles)));
  const dir = store.framesDir(session.id);
  const onDisk = new Set(await readdir(dir).catch(() => [] as string[]));
  await Promise.all([...candidates].filter((f) => !referenced.has(f) && onDisk.has(f)).map((f) => rm(path.join(dir, f), { force: true })));
}

export async function reextractSession(
  store: WorkspaceStore,
  sessionId: string,
  request: ReextractRequest = {},
  onProgress?: (msg: string) => void,
): Promise<ReextractOutcome> {
  const req = ReextractRequestSchema.parse(request);
  const session = await store.get(sessionId);
  const videoPath = session.video.path;
  if (!existsSync(videoPath)) throw new AppError(`Source video is no longer available: ${videoPath}`, 400, "invalid_video");
  const options = ExtractOptionsSchema.parse({ ...session.options, ...req.options });
  const framesDir = store.framesDir(sessionId);
  if (req.itemIds && options.maxFrames > photoCap(session)) {
    throw new AppError(
      `maxFrames ${options.maxFrames} exceeds this session's max photos per item (${photoCap(session)}); re-extract the whole session to raise it`,
      422,
      "photo_cap",
      { cap: photoCap(session), requested: options.maxFrames },
    );
  }
  return req.itemIds ? reextractItems(store, session, req.itemIds, options, framesDir, onProgress) : reextractAll(store, session, options, req.force, framesDir, onProgress);
}

async function reextractItems(
  store: WorkspaceStore,
  session: Session,
  itemIds: string[],
  options: ExtractOptions,
  framesDir: string,
  onProgress?: (msg: string) => void,
): Promise<ReextractOutcome> {
  for (const id of itemIds) {
    const it = findItem(session, id);
    if (it.status === "listed" || it.status === "exported") throw new AppError(`Item ${id} is already ${it.status}; set it back to pending to re-extract it`, 409, "conflict");
  }
  const probe = await probeVideo(session.video.path);
  const fresh = new Map<string, Frame[]>();
  for (const id of itemIds) {
    const it = findItem(session, id);
    const { frames } = await extractSegmentFrames(session.video.path, it, probe, options, framesDir);
    if (!frames.some((f) => f.role === "photo")) throw new AppError(`No frames could be extracted for item ${id}`, 500, "pipeline_error");
    fresh.set(id, frames);
    onProgress?.(`Re-extracted item ${it.index + 1}: ${frames.length} frame(s)`);
  }
  const replaced = new Set<string>();
  const updated: string[] = [];
  const final = await store.update(session.id, (s) => {
    for (const [id, frames] of fresh) {
      const it = s.items.find((x) => x.id === id);
      if (!it || it.status === "listed" || it.status === "exported") {
        frames.flatMap(frameFiles).forEach((f) => replaced.add(f));
        continue;
      }
      it.frames.flatMap(frameFiles).forEach((f) => replaced.add(f));
      it.frames = frames;
      // Photos changed → a human must look again before this can be listed.
      if (it.status === "approved") it.status = "pending";
      it.updatedAt = nowIso();
      updated.push(id);
    }
    s.logs.push({ at: nowIso(), level: "info", event: "reextract", message: `Re-extracted ${updated.length} item(s) with changed options` });
  });
  await cleanupUnreferenced(store, final, replaced);
  return { session: final, mode: "items", updated, added: [], removed: [], frozen: [], options };
}

async function reextractAll(
  store: WorkspaceStore,
  session: Session,
  options: ExtractOptions,
  force: boolean,
  framesDir: string,
  onProgress?: (msg: string) => void,
): Promise<ReextractOutcome> {
  const { probe, segments } = await analyzeVideo(session.video.path, options, onProgress);
  const frozenItems = session.items.filter((i) => FROZEN.has(i.status));
  const open = session.items.filter((i) => !FROZEN.has(i.status));
  const segs = segments
    .map((s) => ({ startSec: Math.round(s.startSec * 1000) / 1000, endSec: Math.round(s.endSec * 1000) / 1000 }))
    .filter((s) => !frozenItems.some((f) => overlapRatio(f, s) >= 0.3));
  const match = matchSegments(open, segs);
  const matchedOld = new Set(match.values());
  const orphans = open.filter((_, i) => !matchedOld.has(i));
  const atRisk = orphans.filter(hasReviewWork);
  if (atRisk.length && !force) {
    throw new AppError(
      `Re-extraction would remove ${atRisk.length} item(s) with review work (${atRisk.map((i) => `#${i.index + 1} ${i.id}`).join(", ")}). ` +
        "Approve them first (approved items are kept as-is), re-extract single items instead, or pass force to remove them.",
      409,
      "reextract_conflict",
      atRisk.map((i) => ({ id: i.id, index: i.index, status: i.status, startSec: i.startSec, endSec: i.endSec })),
    );
  }

  const extracted: Array<{ seg: (typeof segs)[number]; frames: Frame[]; oldId: string | null }> = [];
  for (const [j, seg] of segs.entries()) {
    const { frames } = await extractSegmentFrames(session.video.path, seg, probe, options, framesDir);
    if (!frames.some((f) => f.role === "photo")) continue;
    const oldIndex = match.get(j);
    extracted.push({ seg, frames, oldId: oldIndex === undefined ? null : open[oldIndex]!.id });
    onProgress?.(`Segment ${j + 1}/${segs.length}: ${seg.startSec.toFixed(2)}s–${seg.endSec.toFixed(2)}s, ${frames.length} frame(s)`);
  }

  const replaced = new Set<string>();
  const updated: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const frozen: string[] = [];
  const now = nowIso();
  const final = await store.update(session.id, (s) => {
    // Re-validate against the latest state: items approved while we were extracting are frozen too.
    const keep: Item[] = s.items.filter((i) => FROZEN.has(i.status));
    frozen.push(...keep.map((i) => i.id));
    const claimed = new Set<string>();
    for (const ex of extracted) {
      const target = ex.oldId ? s.items.find((i) => i.id === ex.oldId && !FROZEN.has(i.status)) : undefined;
      if (ex.oldId && !target) {
        ex.frames.flatMap(frameFiles).forEach((f) => replaced.add(f));
        continue;
      }
      if (!target && keep.some((k) => overlapRatio(k, ex.seg) >= 0.3)) {
        ex.frames.flatMap(frameFiles).forEach((f) => replaced.add(f));
        continue;
      }
      if (target) {
        target.frames.flatMap(frameFiles).forEach((f) => replaced.add(f));
        Object.assign(target, { startSec: ex.seg.startSec, endSec: ex.seg.endSec, frames: ex.frames, updatedAt: now });
        claimed.add(target.id);
        keep.push(target);
        updated.push(target.id);
      } else {
        const item = newItemFromExtracted({ ...ex.seg, frames: ex.frames }, s.items.length + added.length, now);
        keep.push(item);
        added.push(item.id);
      }
    }
    for (const old of s.items) {
      if (FROZEN.has(old.status) || claimed.has(old.id)) continue;
      if (hasReviewWork(old) && !force) {
        // Became "work" while we were extracting: keep it rather than lose it.
        keep.push(old);
        continue;
      }
      old.frames.flatMap(frameFiles).forEach((f) => replaced.add(f));
      removed.push(old.id);
    }
    s.items = keep;
    renumberItems(s);
    s.options = options;
    // New cap applies to every open item (re-extracted ones already comply; kept ones may not).
    for (const it of s.items) if (!FROZEN.has(it.status)) enforcePhotoCap(it, options.maxFrames);
    s.logs.push({
      at: now,
      level: removed.length && force ? "warn" : "info",
      event: "reextract",
      message: `Re-extracted session: ${updated.length} updated, ${added.length} added, ${removed.length} removed, ${frozen.length} frozen (approved/listed/exported)${force ? " [force]" : ""}`,
    });
  });
  await cleanupUnreferenced(store, final, replaced);
  return { session: final, mode: "session", updated, added, removed, frozen, options };
}
