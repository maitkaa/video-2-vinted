import { z } from "zod";
import type { Item, Session, TriageProgress } from "../types/index.js";
import { ListingEditsSchema } from "../types/index.js";
import { applyItemPatch, findItem } from "./operations.js";

export function triageProgress(session: Pick<Session, "items">): TriageProgress {
  const p: TriageProgress = { total: session.items.length, pending: 0, approved: 0, rejected: 0, done: 0, triaged: 0 };
  for (const item of session.items) {
    if (item.status === "pending") p.pending++;
    else if (item.status === "approved") p.approved++;
    else if (item.status === "rejected") p.rejected++;
    else p.done++;
  }
  p.triaged = p.total - p.pending;
  return p;
}

/**
 * The next `pending` item after `currentId` in session order, wrapping around to the start; null if no other item
 * is pending. If `currentId` itself is still pending and nothing else is, it is returned (so the reviewer stays put).
 */
export function nextPendingItemId(items: readonly Pick<Item, "id" | "status">[], currentId: string | null): string | null {
  if (items.length === 0) return null;
  const start = currentId ? items.findIndex((i) => i.id === currentId) : -1;
  for (let step = 1; step <= items.length; step++) {
    const candidate = items[(start + step + items.length) % items.length]!;
    if (candidate.status === "pending" && candidate.id !== currentId) return candidate.id;
  }
  const current = items.find((i) => i.id === currentId);
  return current?.status === "pending" ? current.id : null;
}

export const TRIAGE_ACTIONS = ["approve", "reject", "pending"] as const;

export const TriageRequestSchema = z
  .object({
    itemId: z.string().min(1),
    action: z.enum(TRIAGE_ACTIONS),
    /** Optional unsaved form fields to save in the same step (same as PATCH `fields`). */
    fields: ListingEditsSchema.optional(),
  })
  .strict();
export type TriageRequest = z.infer<typeof TriageRequestSchema>;

const ACTION_STATUS = { approve: "approved", reject: "rejected", pending: "pending" } as const;

/**
 * One keyboard-triage step: set the item's status through the regular review patch, so approving goes through the
 * exact same approval gate as the Approve button (422 `not_approvable` with the reasons, photo cap included).
 * Returns the id of the item to review next (next pending one, wrapping) and the new progress.
 */
export function applyTriage(session: Session, req: TriageRequest): { item: Item; nextItemId: string | null; progress: TriageProgress } {
  findItem(session, req.itemId);
  const item = applyItemPatch(session, req.itemId, { status: ACTION_STATUS[req.action], ...(req.fields ? { fields: req.fields } : {}) });
  return { item, nextItemId: nextPendingItemId(session.items, item.id), progress: triageProgress(session) };
}
