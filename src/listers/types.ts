import type { Item, ListerResult, Session } from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";

export interface ListContext {
  session: Session;
  store: WorkspaceStore;
  log: (message: string) => void;
}

/**
 * A pluggable listing target (Vinted via browser, file export, a future official API, other marketplaces…).
 * Implementations MUST refuse any item whose status is not `approved` (call `assertApproved`).
 */
export interface ListingAdapter {
  readonly name: string;
  readonly mode: string;
  listItems(ctx: ListContext, items: readonly Item[]): Promise<ListerResult[]>;
}
