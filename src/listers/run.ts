import type { ListerResult, Session } from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { selectApprovedItems } from "../store/operations.js";
import { nowIso } from "../util/misc.js";
import type { ListingAdapter } from "./types.js";

export interface RunListerOptions {
  itemIds?: readonly string[];
  /** Export only: keep items `approved` instead of marking them `exported`. */
  keepStatus?: boolean;
  log?: (message: string) => void;
}

export interface RunListerOutcome {
  session: Session;
  results: ListerResult[];
}

/**
 * Run a listing adapter over a session's approved items and persist the outcome.
 * Gate #1 lives here (selectApprovedItems); gate #2 lives inside every adapter (assertApproved).
 * Status transitions: exported → `exported` (unless keepStatus), submitted by user → `listed`.
 */
export async function runLister(store: WorkspaceStore, sessionId: string, adapter: ListingAdapter, opts: RunListerOptions = {}): Promise<RunListerOutcome> {
  const session = await store.get(sessionId);
  const items = selectApprovedItems(session, opts.itemIds);
  const log = opts.log ?? (() => undefined);
  const results = await adapter.listItems({ session, store, log }, items);
  const final = await store.update(sessionId, (s) => {
    for (const r of results) {
      const item = s.items.find((i) => i.id === r.itemId);
      if (!item) continue;
      // Keep stored results small: drop the bulky plan for anything but dry-runs.
      item.results.push(r.status === "planned" ? r : { ...r, plan: undefined });
      if (item.results.length > 50) item.results.splice(0, item.results.length - 50);
      if (r.ok && r.status === "exported" && !opts.keepStatus) item.status = "exported";
      // Browser listers only report these after a verified success signal (and already marked the item listed).
      if (r.ok && (r.status === "submitted_by_user" || r.status === "submitted_auto")) item.status = "listed";
      item.updatedAt = nowIso();
    }
    const ok = results.filter((r) => r.ok).length;
    s.logs.push({
      at: nowIso(),
      level: ok === results.length ? "info" : "warn",
      event: `list:${adapter.name}:${adapter.mode}`,
      message: `${adapter.name} (${adapter.mode}): ${ok}/${results.length} item(s) ok`,
    });
  });
  return { session: final, results };
}
