import { z } from "zod";
import {
  ListingEditsSchema,
  UserStatusSchema,
  mergeListing,
  type Frame,
  type Item,
  type ListingDraft,
  type Session,
} from "../types/index.js";
import { AppError, NotFoundError, UnapprovedItemError } from "../util/errors.js";
import { nowIso, shortId } from "../util/misc.js";

export function findItem(session: Session, itemId: string): Item {
  const item = session.items.find((i) => i.id === itemId);
  if (!item) throw new NotFoundError(`Item not found: ${itemId}`);
  return item;
}

/** Frames sorted by their display order. */
export function orderedFrames(item: Item): Frame[] {
  return [...item.frames].sort((a, b) => a.order - b.order);
}

/** Every file a frame references on disk (current, original and processed variants). */
export function frameFiles(frame: Frame): string[] {
  return [...new Set([frame.filename, frame.originalFilename, frame.processedFilename].filter((f): f is string => !!f))];
}

/** Selected frames in photo order (what gets uploaded / exported). */
export function selectedFrames(item: Item): Frame[] {
  return orderedFrames(item).filter((f) => f.selected);
}

function renumberFrames(frames: Frame[]): Frame[] {
  return frames.map((f, i) => ({ ...f, order: i }));
}

export function renumberItems(session: Session): void {
  session.items.sort((a, b) => a.startSec - b.startSec || a.index - b.index);
  session.items.forEach((item, i) => (item.index = i));
}

/** Effective listing for an item (AI draft + human edits, normalized), or null if nothing to show yet. */
export function effectiveListing(item: Item, currency?: string): ListingDraft | null {
  if (!item.draft && Object.keys(item.edits).length === 0) return null;
  return mergeListing(item.draft, item.edits, currency ? { currency } : {});
}

/** Reasons an item cannot be approved yet (empty = approvable). */
export function approvalProblems(item: Item): string[] {
  const problems: string[] = [];
  const rawTitle = item.edits.title ?? item.draft?.title ?? "";
  if (!rawTitle.trim()) problems.push("title is empty");
  const listing = effectiveListing(item);
  if (!listing) problems.push("no draft yet (run analyze or fill the form)");
  else {
    if (!listing.description.trim()) problems.push("description is empty");
    if (listing.proposedPrice.recommended <= 0) problems.push("recommended price must be > 0");
  }
  if (selectedFrames(item).length === 0) problems.push("no photos selected");
  return problems;
}

export const ItemPatchSchema = z
  .object({
    fields: ListingEditsSchema.optional(),
    status: UserStatusSchema.optional(),
    /** Toggle frames on/off. */
    frames: z.array(z.object({ id: z.string(), selected: z.boolean() })).optional(),
    /** Full new frame order (ids). Must be a permutation of the item's frame ids. */
    frameOrder: z.array(z.string()).optional(),
    /** Convenience: move a single frame left (-1) or right (+1). */
    moveFrame: z.object({ id: z.string(), delta: z.number().int() }).optional(),
    /** Switch frames between the auto-processed variant and the untouched original. */
    frameVariants: z.array(z.object({ id: z.string(), variant: z.enum(["processed", "original"]) })).optional(),
  })
  .strict();
export type ItemPatch = z.infer<typeof ItemPatchSchema>;

/**
 * Apply a review patch to an item (in place). Content edits on an approved item
 * send it back to `pending` unless the same patch re-approves it.
 */
export function applyItemPatch(session: Session, itemId: string, patch: ItemPatch): Item {
  const item = findItem(session, itemId);
  if (item.status === "listed" || item.status === "exported") {
    const onlyStatus = patch.status !== undefined && !patch.fields && !patch.frames && !patch.frameOrder && !patch.moveFrame && !patch.frameVariants;
    if (!onlyStatus) throw new AppError(`Item ${itemId} is already ${item.status}; set status back to pending to edit it`, 409, "conflict");
  }
  let contentChanged = false;

  if (patch.fields) {
    item.edits = { ...item.edits, ...patch.fields };
    // Validate the merged result early so the client gets a clear error.
    effectiveListing(item);
    contentChanged = true;
  }

  if (patch.frames) {
    for (const change of patch.frames) {
      const frame = item.frames.find((f) => f.id === change.id);
      if (!frame) throw new NotFoundError(`Frame not found: ${change.id}`);
      frame.selected = change.selected;
    }
    contentChanged = true;
  }

  if (patch.frameOrder) {
    const ids = new Set(item.frames.map((f) => f.id));
    if (patch.frameOrder.length !== ids.size || !patch.frameOrder.every((id) => ids.delete(id))) {
      throw new AppError("frameOrder must contain every frame id of the item exactly once");
    }
    const byId = new Map(item.frames.map((f) => [f.id, f]));
    item.frames = renumberFrames(patch.frameOrder.map((id) => byId.get(id)!));
    contentChanged = true;
  }

  if (patch.moveFrame) {
    const frames = orderedFrames(item);
    const from = frames.findIndex((f) => f.id === patch.moveFrame!.id);
    if (from < 0) throw new NotFoundError(`Frame not found: ${patch.moveFrame.id}`);
    const to = Math.max(0, Math.min(frames.length - 1, from + patch.moveFrame.delta));
    const [moved] = frames.splice(from, 1);
    frames.splice(to, 0, moved!);
    item.frames = renumberFrames(frames);
    contentChanged = true;
  }

  if (patch.frameVariants) {
    for (const change of patch.frameVariants) {
      const frame = item.frames.find((f) => f.id === change.id);
      if (!frame) throw new NotFoundError(`Frame not found: ${change.id}`);
      const target = change.variant === "original" ? (frame.originalFilename ?? frame.filename) : frame.processedFilename;
      if (!target) throw new AppError(`Frame ${change.id} has no processed variant`);
      if (frame.filename !== target) {
        frame.filename = target;
        contentChanged = true;
      }
    }
  }

  if (patch.status) {
    if (patch.status === "approved") {
      const problems = approvalProblems(item);
      if (problems.length) throw new AppError(`Cannot approve item: ${problems.join("; ")}`, 422, "not_approvable", problems);
    }
    item.status = patch.status;
  } else if (contentChanged && item.status === "approved") {
    item.status = "pending";
  }

  item.updatedAt = nowIso();
  return item;
}

export const SplitSchema = z
  .object({
    /** Index into the item's frames sorted by time; that frame becomes the first frame of the new item. */
    atFrameIndex: z.number().int().positive().optional(),
    /** Alternatively split at a timestamp (seconds). */
    atSec: z.number().nonnegative().optional(),
  })
  .refine((v) => (v.atFrameIndex === undefined) !== (v.atSec === undefined), {
    message: "provide exactly one of atFrameIndex or atSec",
  });

/**
 * Split one item into two at a frame index (time order) or timestamp.
 * The first half keeps the draft and edits; the second half starts fresh (pending, no draft).
 */
export function splitItem(session: Session, itemId: string, at: z.infer<typeof SplitSchema>): [Item, Item] {
  const item = findItem(session, itemId);
  if (item.status === "listed" || item.status === "exported") throw new AppError(`Cannot split a ${item.status} item`, 409, "conflict");
  const byTime = [...item.frames].sort((a, b) => a.timestampSec - b.timestampSec);
  let splitSec: number;
  if (at.atFrameIndex !== undefined) {
    const f = byTime[at.atFrameIndex];
    if (!f) throw new AppError(`atFrameIndex ${at.atFrameIndex} is out of range (item has ${byTime.length} frames)`);
    splitSec = f.timestampSec;
  } else {
    splitSec = at.atSec!;
  }
  const first = byTime.filter((f) => f.timestampSec < splitSec);
  const second = byTime.filter((f) => f.timestampSec >= splitSec);
  if (first.length === 0 || second.length === 0) {
    throw new AppError("Split point must leave at least one frame on each side");
  }
  if (splitSec <= item.startSec || splitSec >= item.endSec) {
    // Frame timestamps always lie inside the segment, so this only triggers for bad atSec values.
    throw new AppError(`Split point ${splitSec}s must lie inside the item (${item.startSec}s–${item.endSec}s)`);
  }
  const now = nowIso();
  const keepOrder = (frames: Frame[]) => renumberFrames(frames.sort((a, b) => a.order - b.order));
  const a: Item = { ...item, endSec: splitSec, frames: keepOrder(first), status: "pending", updatedAt: now };
  const b: Item = {
    ...item,
    id: shortId("it-"),
    startSec: splitSec,
    frames: keepOrder(second),
    status: "pending",
    draft: null,
    edits: {},
    aiProvider: null,
    analyzedAt: null,
    error: null,
    results: [],
    updatedAt: now,
  };
  const idx = session.items.indexOf(item);
  session.items.splice(idx, 1, a, b);
  renumberItems(session);
  return [a, b];
}

export const MergeSchema = z.object({ itemIds: z.tuple([z.string(), z.string()]) });

/** Merge two adjacent items into one (frames combined; the earlier item's draft/edits win). */
export function mergeItems(session: Session, idA: string, idB: string): Item {
  if (idA === idB) throw new AppError("Cannot merge an item with itself");
  renumberItems(session);
  const a0 = findItem(session, idA);
  const b0 = findItem(session, idB);
  const [a, b] = a0.index < b0.index ? [a0, b0] : [b0, a0];
  if (b.index !== a.index + 1) throw new AppError("Only adjacent items can be merged");
  for (const it of [a, b]) {
    if (it.status === "listed" || it.status === "exported") throw new AppError(`Cannot merge a ${it.status} item`, 409, "conflict");
  }
  const keep = a.draft || Object.keys(a.edits).length ? a : b;
  const merged: Item = {
    ...keep,
    id: a.id,
    index: a.index,
    startSec: Math.min(a.startSec, b.startSec),
    endSec: Math.max(a.endSec, b.endSec),
    frames: renumberFrames([...orderedFrames(a), ...orderedFrames(b)]),
    status: "pending",
    results: [...a.results, ...b.results],
    updatedAt: nowIso(),
  };
  session.items = session.items.filter((i) => i !== a && i !== b);
  session.items.push(merged);
  renumberItems(session);
  return merged;
}

/** The hard gate: throw unless every item is `approved`. */
export function assertApproved(items: readonly Item[]): void {
  const bad = items.filter((i) => i.status !== "approved");
  if (bad.length) throw new UnapprovedItemError(bad.map((i) => ({ id: i.id, status: i.status })));
}

/**
 * Pick the items a lister/exporter should process.
 * - With explicit ids: every requested item must exist and be approved (otherwise refuse).
 * - Without ids: all approved items; refuse if there are none.
 */
export function selectApprovedItems(session: Session, itemIds?: readonly string[]): Item[] {
  if (itemIds && itemIds.length > 0) {
    const items = itemIds.map((id) => findItem(session, id));
    assertApproved(items);
    return items;
  }
  const approved = session.items.filter((i) => i.status === "approved");
  if (approved.length === 0) throw new AppError("No approved items in this session. Approve items in the review UI first.", 400, "no_approved_items");
  return approved;
}
