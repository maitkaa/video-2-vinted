import type { FrameRole, Item } from "./session.js";

/* Review-UI view types (no runtime code: shared with the web bundle). */

/** Review progress of a session (what the keyboard triage UI shows). */
export interface TriageProgress {
  total: number;
  pending: number;
  approved: number;
  rejected: number;
  /** Listed + exported. */
  done: number;
  /** Items no longer pending (approved, rejected, listed or exported). */
  triaged: number;
}

/** One candidate in the side-by-side frame picker. */
export interface PickerCandidate {
  id: string;
  role: FrameRole;
  /** Position in photo order (0-based). */
  order: number;
  /** 1-based position among the selected photos (what gets uploaded first), or null if not selected. */
  photoNumber: number | null;
  selected: boolean;
  timestampSec: number;
  sharpness: number;
  /** 1 = sharpest of the item's photo frames (label crops are ranked among label crops). */
  sharpnessRank: number;
  /** Sharpness relative to the sharpest frame of the same role (0..1). */
  sharpnessRelative: number;
  /** Short badge text, e.g. "sharpest", "#2 of 5", "soft". */
  sharpnessLabel: string;
  isSharpest: boolean;
  /** Label/tag crop (OCR aid) — not a listing photo unless selected. */
  isLabelCrop: boolean;
  /** File currently used (processed variant if active). */
  filename: string;
  /** Untouched frame from the video. */
  originalFilename: string;
  /** Auto-processed (crop / straighten / normalize) variant, if one exists. */
  processedFilename: string | null;
  activeVariant: "processed" | "original";
  processingNotes: string[];
  /** Photo frame a label crop was cut from. */
  sourceFrameId: string | null;
  /** Whether a "keep" on this frame is currently allowed (false at the photo cap). */
  canSelect: boolean;
}

export interface FramePickerView {
  itemId: string;
  status: Item["status"];
  cap: number;
  selectedCount: number;
  atCap: boolean;
  overCap: boolean;
  /** Item is listed/exported: read-only until set back to pending. */
  locked: boolean;
  candidates: PickerCandidate[];
}

