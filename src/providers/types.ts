import type { FrameRole, ListingDraft, ProviderHints } from "../types/index.js";

export interface VisionImage {
  path: string;
  /** Frame metadata (lets the mock provider be deterministic; real providers ignore it). */
  timestampSec?: number;
  sharpness?: number;
  /** `label` = zoomed label/tag crop for OCR (sent after the photos). Defaults to `photo`. */
  role?: FrameRole;
}

export interface VisionInput {
  /** Selected photos of one item in photo order, followed by any label/tag crops (`role: "label"`). */
  images: VisionImage[];
  hints?: ProviderHints;
  /** Stable identifier of the item (used for logging and deterministic mocks). */
  itemKey?: string;
  itemIndex?: number;
}

/** A BYOK vision model adapter that turns item photos into a validated Vinted listing draft. */
export interface VisionProvider {
  readonly name: string;
  readonly model: string;
  analyze(input: VisionInput): Promise<ListingDraft>;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export class ProviderError extends Error {
  constructor(
    readonly provider: string,
    message: string,
    readonly status?: number,
  ) {
    super(`[${provider}] ${message}`);
    this.name = "ProviderError";
  }
}
