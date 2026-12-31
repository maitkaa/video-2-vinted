import type { Batch, ExtractOptions, FramePickerView, Item, ListerResult, ListingDraft, ListingEdits, PickerCandidate, PriceSuggestion, ResolvedLocale, Session, SessionSummary, TriageProgress } from "../../src/types/index.js";
import type { ListingTaxonomy, TaxonomyCatalog, TaxonomyMatch } from "../../src/taxonomy/map.js";

export type { Batch, ExtractOptions, FramePickerView, PickerCandidate, TriageProgress, ListerResult, ListingDraft, ListingEdits, ListingTaxonomy, PriceSuggestion, ResolvedLocale, SessionSummary, TaxonomyCatalog, TaxonomyMatch };
import type { Condition, ListingQueueData, PacingConfig, PacingStatus, QueueEntry, QueueResolution, QueueState } from "../../src/types/index.js";
export type { BatchEntry, Condition, Frame, FrameProcessing, ReviewStatus } from "../../src/types/index.js";

// Runtime constants mirrored from src/types (type-checked against them) so zod stays out of the UI bundle.
export const CONDITION_LABELS = {
  new_with_tags: "New with tags",
  new_without_tags: "New without tags",
  very_good: "Very good",
  good: "Good",
  satisfactory: "Satisfactory",
} as const satisfies Record<Condition, string>;
export const VINTED_CONDITIONS = Object.keys(CONDITION_LABELS) as Condition[];
export const VINTED_LIMITS = { titleMaxLength: 100, descriptionMaxLength: 2000 } as const;

/** `taxonomy` = best-effort mapping onto the built-in Vinted taxonomy, labelled in the session's language. */
export type ApiItem = Item & { listing: ListingDraft | null; listingError: string | null; approvalProblems: string[]; taxonomy: ListingTaxonomy | null };
/** `photoCap` = max photos per item (`options.maxFrames`): the most listing photos an item may have selected. */
export type ApiSession = Omit<Session, "items"> & { items: ApiItem[]; photoCap: number; resolvedLocale: ResolvedLocale; progress: TriageProgress };

/** Dry-run preview (subset of src/listers/preview.ts ListingPreview; photos carry a local API `url`). */
export interface ApiPreview {
  sessionId: string;
  domain: string;
  language: string;
  formUrl: string;
  disclaimer: string;
  items: Array<{
    itemId: string;
    index: number;
    title: string;
    ready: boolean;
    photos: Array<{ n: number; filename: string; exists: boolean; url: string }>;
    fields: Array<{ field: string; label: string; value: string | null; how: string; note: string | null; needsReview: boolean }>;
    manualSteps: string[];
    warnings: string[];
  }>;
}

/** Mirrors LISTING_LANGUAGES in src/types/locale.ts. */
export const LISTING_LANGUAGES = ["en", "en-GB", "lt", "et", "de", "fr", "it", "es", "pl"] as const;

/** Mirrors DEFAULT_MAX_PHOTOS_PER_ITEM / MAX_PHOTOS_PER_ITEM_LIMIT in src/types (20 = Vinted's photo limit). */
export const PHOTO_CAP = { default: 5, max: 20 } as const;

export interface Health {
  ok: boolean;
  version: string;
  dataDir: string;
  defaultProvider: string;
  providers: Array<{ name: string; configured: boolean }>;
  vintedDomain: string;
  defaultLocale: ResolvedLocale;
  /** `external` = an external price-comps provider is configured (its URL/key are never sent to the UI). */
  priceComps: { external: boolean; timeoutMs: number };
  browser: string | null;
  ui: boolean;
}

export interface ListJob {
  id: string;
  sessionId: string;
  mode: string;
  status: "running" | "done" | "failed";
  log: string[];
  results: ListerResult[];
  error: string | null;
  pacing?: PacingStatus;
}

export type { ListingQueueData, PacingConfig, PacingStatus, QueueEntry, QueueResolution, QueueState };

export interface ListingStatusView {
  status: PacingStatus;
  jobId: string | null;
  running: boolean;
  awaitingDecisionFor: string | null;
  waitingForHandover: boolean;
}

export interface PacingConfigView {
  config: PacingConfig;
  /** What is stored in <dataDir>/pacing.json (partial). */
  stored?: Record<string, unknown>;
  defaults: PacingConfig;
  limits: {
    stepDelaySec: { floor: number; ceiling: number };
    listingGapSec: { floor: number; ceiling: number };
    sessionCap: { min: number; max: number };
    dailyCap: { min: number; max: number };
  };
  file: string;
}

export type ListingDecision = "approve" | "clicked" | "skip" | "stop";

export interface ReextractResult {
  session: ApiSession;
  mode: "session" | "items";
  updated: string[];
  added: string[];
  removed: string[];
  frozen: string[];
}

export interface BatchView {
  batch: Batch;
  sessions: SessionSummary[];
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
  const init: RequestInit = { method };
  if (body instanceof FormData) init.body = body;
  else if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  const res = await fetch(url, init);
  const data = (await res.json().catch(() => ({}))) as { error?: { message?: string; code?: string; details?: unknown } };
  if (!res.ok) throw new ApiError(data.error?.message ?? `HTTP ${res.status}`, res.status, data.error?.code, data.error?.details);
  return data as T;
}

const s = (id: string) => `/api/sessions/${encodeURIComponent(id)}`;

export const api = {
  health: () => request<Health>("GET", "/api/health"),
  sessions: () => request<{ sessions: SessionSummary[] }>("GET", "/api/sessions"),
  session: (id: string) => request<{ session: ApiSession }>("GET", s(id)),
  ingest: (body: FormData | Record<string, unknown>) =>
    request<{ session: ApiSession; analysis: { analyzed: number; failed: Array<{ itemId: string; error: string }> } | null }>(
      "POST",
      "/api/sessions/ingest",
      body,
    ),
  analyze: (id: string, body: Record<string, unknown>) =>
    request<{ session: ApiSession; provider: string; analyzed: string[]; failed: Array<{ itemId: string; error: string }> }>("POST", `${s(id)}/analyze`, body),
  patchItem: (id: string, itemId: string, body: Record<string, unknown>) =>
    request<{ session: ApiSession }>("PATCH", `${s(id)}/items/${encodeURIComponent(itemId)}`, body),
  split: (id: string, itemId: string, body: { atSec?: number; atFrameIndex?: number }) =>
    request<{ session: ApiSession; itemIds: string[] }>("POST", `${s(id)}/items/${encodeURIComponent(itemId)}/split`, body),
  merge: (id: string, itemIds: [string, string]) => request<{ session: ApiSession }>("POST", `${s(id)}/items/merge`, { itemIds }),
  exportApproved: (id: string) => request<{ session: ApiSession; results: ListerResult[]; outDir: string }>("POST", `${s(id)}/export`, {}),
  list: (id: string, body: { mode: string; domain?: string }) =>
    request<{ session?: ApiSession; results?: ListerResult[]; job?: ListJob }>("POST", `${s(id)}/list`, body),
  job: (jobId: string) => request<{ job: ListJob }>("GET", `/api/jobs/${encodeURIComponent(jobId)}`),
  reextract: (id: string, body: { options?: Partial<ExtractOptions>; itemIds?: string[]; force?: boolean }) =>
    request<ReextractResult>("POST", `${s(id)}/reextract`, body),
  ingestBatch: (body: FormData | Record<string, unknown>) => request<BatchView>("POST", "/api/batches", body),
  batch: (batchId: string) => request<BatchView>("GET", `/api/batches/${encodeURIComponent(batchId)}`),
  batches: () => request<{ batches: Batch[] }>("GET", "/api/batches"),
  patchSession: (id: string, body: { name?: string; locale?: { domain?: string | null; language?: string | null; currency?: string | null } }) =>
    request<{ session: ApiSession }>("PATCH", s(id), body),
  taxonomy: (language: string) => request<{ taxonomy: TaxonomyCatalog }>("GET", `/api/taxonomy?language=${encodeURIComponent(language)}`),
  priceComps: (id: string, itemId: string) =>
    request<{ session: ApiSession; suggestion: PriceSuggestion }>("POST", `${s(id)}/items/${encodeURIComponent(itemId)}/price-comps`, {}),
  sessionPriceComps: (id: string, body: { itemIds?: string[]; apply?: boolean } = {}) =>
    request<{ session: ApiSession; suggestions: Array<{ itemId: string; suggestion: PriceSuggestion | null; applied: boolean; note?: string }> }>("POST", `${s(id)}/price-comps`, body),
  triage: (id: string, body: { itemId: string; action: "approve" | "reject" | "pending"; fields?: Record<string, unknown> }) =>
    request<{ session: ApiSession; itemId: string; nextItemId: string | null; progress: TriageProgress }>("POST", `${s(id)}/triage`, body),
  picker: (id: string, itemId: string) => request<{ picker: FramePickerView }>("GET", `${s(id)}/items/${encodeURIComponent(itemId)}/frames`),
  selectFrames: (id: string, itemId: string, body: { frameIds: string[]; reorder?: boolean }) =>
    request<{ session: ApiSession; picker: FramePickerView }>("POST", `${s(id)}/items/${encodeURIComponent(itemId)}/frames/select`, body),
  preview: (id: string, body: { itemIds?: string[]; domain?: string } = {}) => request<{ preview: ApiPreview; htmlUrl: string }>("POST", `${s(id)}/preview`, body),
  frameUrl: (id: string, filename: string) => `${s(id)}/frames/${encodeURIComponent(filename)}`,
  // Safe pacing
  listingStatus: () => request<ListingStatusView>("GET", "/api/listing/status"),
  stopListing: () => request<{ status: PacingStatus }>("POST", "/api/listing/stop", {}),
  resumeListing: () => request<{ status: PacingStatus }>("POST", "/api/listing/resume", {}),
  decideListing: (itemId: string, decision: ListingDecision) => request<{ status: PacingStatus }>("POST", "/api/listing/decision", { itemId, decision }),
  pacingConfig: () => request<PacingConfigView>("GET", "/api/pacing/config"),
  savePacingConfig: (config: Record<string, unknown>, replace = false) => request<PacingConfigView>("PUT", "/api/pacing/config", { config, replace }),
  queue: (id: string) => request<{ queue: ListingQueueData; recovered?: string[] }>("GET", `${s(id)}/queue`),
  resolveQueue: (id: string, itemId: string, resolution: QueueResolution) =>
    request<{ entry: QueueEntry; queue: ListingQueueData; session: ApiSession }>("POST", `${s(id)}/queue/${encodeURIComponent(itemId)}/resolve`, { resolution }),
};
