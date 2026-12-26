import { z } from "zod";
import type { FramePickerView, Frame, Item, Session } from "../types/index.js";
import { AppError, NotFoundError } from "../util/errors.js";
import { applyItemPatch, findItem, orderedFrames, photoCap } from "./operations.js";

/** Rank frames by sharpness (descending; ties broken by time) within each role. */
function rankWithinRole(frames: Frame[]): Map<string, { rank: number; relative: number; count: number }> {
  const out = new Map<string, { rank: number; relative: number; count: number }>();
  for (const role of ["photo", "label"] as const) {
    const group = frames.filter((f) => f.role === role).sort((a, b) => b.sharpness - a.sharpness || a.timestampSec - b.timestampSec);
    const max = Math.max(1e-9, ...group.map((f) => f.sharpness));
    group.forEach((f, i) => out.set(f.id, { rank: i + 1, relative: f.sharpness / max, count: group.length }));
  }
  return out;
}

export function sharpnessLabel(rank: number, count: number, relative: number): string {
  if (rank === 1) return count > 1 ? "sharpest" : "only frame";
  if (relative < 0.5) return `soft · #${rank} of ${count}`;
  return `#${rank} of ${count}`;
}

/** Build the frame-picker view of an item: every candidate frame with sharpness rank, variants and selection state. */
export function framePickerView(session: Session, itemId: string): FramePickerView {
  const item = findItem(session, itemId);
  const cap = photoCap(session);
  const frames = orderedFrames(item);
  const ranks = rankWithinRole(frames);
  const selected = frames.filter((f) => f.selected);
  const selectedCount = selected.length;
  const locked = item.status === "listed" || item.status === "exported";
  return {
    itemId: item.id,
    status: item.status,
    cap,
    selectedCount,
    atCap: selectedCount >= cap,
    overCap: selectedCount > cap,
    locked,
    candidates: frames.map((f) => {
      const r = ranks.get(f.id)!;
      const original = f.originalFilename ?? f.filename;
      return {
        id: f.id,
        role: f.role,
        order: f.order,
        photoNumber: f.selected ? selected.indexOf(f) + 1 : null,
        selected: f.selected,
        timestampSec: f.timestampSec,
        sharpness: f.sharpness,
        sharpnessRank: r.rank,
        sharpnessRelative: Math.round(r.relative * 1000) / 1000,
        sharpnessLabel: sharpnessLabel(r.rank, r.count, r.relative),
        isSharpest: r.rank === 1,
        isLabelCrop: f.role === "label",
        filename: f.filename,
        originalFilename: original,
        processedFilename: f.processedFilename ?? null,
        activeVariant: f.processedFilename && f.filename === f.processedFilename ? "processed" : "original",
        processingNotes: f.processing?.notes ?? [],
        sourceFrameId: f.sourceFrameId ?? null,
        canSelect: !locked && (f.selected || selectedCount < cap),
      };
    }),
  };
}

export const FrameSelectionSchema = z
  .object({
    /** The exact set of frames to keep as listing photos (everything else is dropped — never deleted). */
    frameIds: z.array(z.string().min(1)).max(200),
    /** Also reorder: the kept frames come first, in the given order (the rest keep their relative order). */
    reorder: z.boolean().default(false),
  })
  .strict();
export type FrameSelection = z.infer<typeof FrameSelectionSchema>;

/**
 * Replace an item's photo selection in one step (the picker's "use these photos").
 * Goes through the regular review patch, so the photo cap applies exactly as for single toggles: a selection with
 * more than `cap` photos (and more than currently selected) is refused with 422 `photo_cap`. Frames are only
 * (de)selected and reordered; no file is ever removed.
 */
export function applyFrameSelection(session: Session, itemId: string, sel: FrameSelection): Item {
  const item = findItem(session, itemId);
  const ids = new Set(item.frames.map((f) => f.id));
  const unique = [...new Set(sel.frameIds)];
  if (unique.length !== sel.frameIds.length) throw new AppError("frameIds must not contain duplicates");
  for (const id of unique) if (!ids.has(id)) throw new NotFoundError(`Frame not found: ${id}`);
  const keep = new Set(unique);
  const frames = item.frames.map((f) => ({ id: f.id, selected: keep.has(f.id) }));
  const frameOrder = sel.reorder ? [...unique, ...orderedFrames(item).map((f) => f.id).filter((id) => !keep.has(id))] : undefined;
  return applyItemPatch(session, itemId, { frames, ...(frameOrder ? { frameOrder } : {}) });
}
