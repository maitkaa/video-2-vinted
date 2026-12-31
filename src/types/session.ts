import { z } from "zod";
import { ListingDraftSchema, ListingEditsSchema, ListingLanguageSchema, PriceSuggestionSchema, VINTED_LIMITS } from "./listing.js";

export const REVIEW_STATUSES = ["pending", "approved", "rejected", "listed", "exported"] as const;
export const ReviewStatusSchema = z.enum(REVIEW_STATUSES);
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>;

/** Statuses a human can set directly via the review UI / API. */
export const USER_SETTABLE_STATUSES = ["pending", "approved", "rejected"] as const;
export const UserStatusSchema = z.enum(USER_SETTABLE_STATUSES);

/** Default maximum number of listing photos per item. */
export const DEFAULT_MAX_PHOTOS_PER_ITEM = 5;
/** Upper bound for the per-item photo cap: Vinted accepts at most 20 photos per listing. */
export const MAX_PHOTOS_PER_ITEM_LIMIT = VINTED_LIMITS.maxPhotos;

export const ExtractOptionsSchema = z.object({
  /** Minimum duration (seconds) a low-motion interval must last to count as an item. */
  minStableSec: z.number().positive().max(600).default(1.5),
  /** Normalized mean-absolute frame difference (0..1) below which a sample is "still". */
  motionThreshold: z.number().positive().max(1).default(0.06),
  /** Max drift (0..1) from the first frame of a stable run before the run is split. */
  driftThreshold: z.number().positive().max(1).default(0.12),
  /**
   * Max photos per item (the per-item listing photo cap, 1..20; 20 = Vinted's photo limit). Extraction keeps
   * at most this many sharpest frames, and an item can never have more than this many *selected* photos
   * (merge / re-extract / split / selection all enforce it; export and listing never send more).
   * Label crops (`role: "label"`) don't count unless the user selects one as a listing photo.
   */
  maxFrames: z.number().int().min(1).max(MAX_PHOTOS_PER_ITEM_LIMIT).default(DEFAULT_MAX_PHOTOS_PER_ITEM),
  /** Sampling rate (frames/s) used for motion analysis. */
  sampleFps: z.number().positive().max(30).default(4),
  /** Candidate frames evaluated per item before keeping the sharpest `maxFrames`. */
  candidatesPerItem: z.number().int().min(1).max(40).default(12),
  /** Width (px) of grayscale frames used for motion analysis. */
  analysisWidth: z.number().int().min(16).max(640).default(96),
  /** Width (px) of grayscale frames used for sharpness scoring. */
  sharpnessWidth: z.number().int().min(64).max(1920).default(480),
  /** Merge adjacent stable segments that look like the same item (e.g. a hand briefly passed over). */
  mergeSimilar: z.boolean().default(true),
  /** Auto-crop kept frames to the detected item (plain-table background vs. foreground). */
  crop: z.boolean().default(true),
  /** Margin around the detected item when cropping, as a fraction of the item's size. */
  cropMargin: z.number().min(0).max(1).default(0.08),
  /** Straighten slightly rotated items (minimum-area bounding box), bounded by `maxStraightenDeg`. */
  straighten: z.boolean().default(true),
  /** Largest correction angle (degrees) the straightener may apply. */
  maxStraightenDeg: z.number().min(0).max(30).default(15),
  /** Bounded exposure / white-balance / contrast normalization (never adds saturation). */
  normalize: z.boolean().default(true),
  /** Detect clothing labels / tags / barcodes and save zoomed crops for brand & size OCR. */
  labelCrops: z.boolean().default(true),
  /** Maximum label crops kept per item. */
  maxLabelCrops: z.number().int().min(0).max(6).default(2),
});
export type ExtractOptions = z.infer<typeof ExtractOptionsSchema>;

type ExtractShape = typeof ExtractOptionsSchema.shape;
/**
 * Same fields as `ExtractOptionsSchema`, all optional and WITHOUT defaults (so a partial override such as
 * `{ maxFrames: 2 }` doesn't silently reset every other option to its default).
 */
export const ExtractOptionsOverridesSchema = z
  .object(
    Object.fromEntries(Object.entries(ExtractOptionsSchema.shape).map(([k, v]) => [k, v.unwrap().optional()])) as {
      [K in keyof ExtractShape]: z.ZodOptional<ReturnType<ExtractShape[K]["unwrap"]>>;
    },
  )
  .strict();
export type ExtractOptionsOverrides = z.infer<typeof ExtractOptionsOverridesSchema>;
export type ExtractOptionsInput = z.input<typeof ExtractOptionsSchema>;

export const VideoInfoSchema = z.object({
  path: z.string(),
  originalName: z.string(),
  durationSec: z.number().nonnegative(),
  fps: z.number().nonnegative(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  codec: z.string().nullable(),
  sizeBytes: z.number().int().nonnegative().nullable(),
});
export type VideoInfo = z.infer<typeof VideoInfoSchema>;

const FrameFilenameSchema = z.string().regex(/^[\w.-]+\.jpg$/);

export const FRAME_ROLES = ["photo", "label"] as const;
export const FrameRoleSchema = z.enum(FRAME_ROLES);
export type FrameRole = z.infer<typeof FrameRoleSchema>;

export const RectSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});
export type Rect = z.infer<typeof RectSchema>;

/** Bounded tone adjustment applied to a frame (values are what was actually applied). */
export const ToneAdjustmentSchema = z.object({
  /** Black point (0..255, luma) mapped to the output floor. */
  blackPoint: z.number(),
  /** Linear contrast/exposure gain (1 = none). */
  gain: z.number(),
  /** Per-channel white-balance multipliers [r, g, b] (1 = none). */
  whiteBalance: z.tuple([z.number(), z.number(), z.number()]),
  /** Gamma (1 = none, > 1 brightens mid-tones). */
  gamma: z.number(),
  meanLumaBefore: z.number(),
  meanLumaAfter: z.number(),
});
export type ToneAdjustment = z.infer<typeof ToneAdjustmentSchema>;

/** What the auto-crop / straighten / normalize step did to a frame (and why it skipped things). */
export const FrameProcessingSchema = z.object({
  /** Crop rectangle in source-frame pixels (after rotation), or null if not cropped. */
  crop: RectSchema.nullable().default(null),
  /** Rotation applied in degrees (positive = clockwise); 0 if not straightened. */
  angleDeg: z.number().default(0),
  /** Background colour used for rotation fill, e.g. "#d8d4cc". */
  background: z.string().nullable().default(null),
  tone: ToneAdjustmentSchema.nullable().default(null),
  /** Human-readable notes, including why a step was skipped. */
  notes: z.array(z.string()).default([]),
});
export type FrameProcessing = z.infer<typeof FrameProcessingSchema>;

export const FrameSchema = z.object({
  id: z.string(),
  /** File currently used for review / export / listing (processed variant if one exists and is active). */
  filename: FrameFilenameSchema,
  timestampSec: z.number().nonnegative(),
  sharpness: z.number().nonnegative(),
  selected: z.boolean(),
  order: z.number().int().nonnegative(),
  /** `photo` = listing photo; `label` = zoomed label/tag crop used for brand/size OCR. */
  role: FrameRoleSchema.default("photo"),
  /** Untouched frame as extracted from the video (always kept on disk). */
  originalFilename: FrameFilenameSchema.optional(),
  /** Auto-cropped / straightened / normalized variant, if processing changed anything. */
  processedFilename: FrameFilenameSchema.optional(),
  processing: FrameProcessingSchema.optional(),
  /** For label crops: the photo frame they were cut from, and the region in that frame's pixels. */
  sourceFrameId: z.string().optional(),
  region: RectSchema.optional(),
});
export type Frame = z.infer<typeof FrameSchema>;

export const LISTER_RESULT_STATUSES = [
  "planned",
  "filled",
  "draft_saved",
  "submitted_by_user",
  /** Upload clicked by the tool (after explicit approval in the UI, or --auto-submit) and success verified. */
  "submitted_auto",
  /** Outcome unknown (e.g. Upload clicked but no success signal): resolve it in the listing queue. */
  "uncertain",
  "skipped",
  "exported",
  "refused",
  "failed",
] as const;

/** How one Vinted form field was handled by the browser filler (which selector matched, or why it wasn't filled). */
export const FieldFillSchema = z.object({
  field: z.string(),
  status: z.enum(["filled", "selected", "missing", "failed", "skipped"]),
  /** Strategy of the matching selector: testid, role, label, placeholder, name, id, text, css. */
  strategy: z.string().nullable().default(null),
  /** Human-readable description of the selector that matched. */
  selector: z.string().nullable().default(null),
  value: z.string().nullable().default(null),
  note: z.string().nullable().default(null),
});
export type FieldFill = z.infer<typeof FieldFillSchema>;

export const ListerResultSchema = z.object({
  itemId: z.string(),
  adapter: z.string(),
  mode: z.string(),
  ok: z.boolean(),
  status: z.enum(LISTER_RESULT_STATUSES),
  message: z.string(),
  notes: z.array(z.string()).default([]),
  outputDir: z.string().optional(),
  plan: z.unknown().optional(),
  /** Per-field fill report of browser modes (assisted / draft). */
  fields: z.array(FieldFillSchema).optional(),
  at: z.string(),
});
export type ListerResult = z.infer<typeof ListerResultSchema>;

export const ItemSchema = z.object({
  id: z.string(),
  index: z.number().int().nonnegative(),
  startSec: z.number().nonnegative(),
  endSec: z.number().nonnegative(),
  status: ReviewStatusSchema,
  frames: z.array(FrameSchema),
  /** Raw AI draft (already normalized/validated). */
  draft: ListingDraftSchema.nullable(),
  /** Human overrides layered on top of the AI draft. */
  edits: ListingEditsSchema.default({}),
  aiProvider: z.string().nullable().default(null),
  analyzedAt: z.string().nullable().default(null),
  error: z.string().nullable().default(null),
  results: z.array(ListerResultSchema).default([]),
  /** Last price-comps suggestion for this item (shown next to the price; only applied by an explicit user action). */
  priceComps: PriceSuggestionSchema.nullable().optional(),
  updatedAt: z.string(),
});
export type Item = z.infer<typeof ItemSchema>;

export const LogEntrySchema = z.object({
  at: z.string(),
  level: z.enum(["info", "warn", "error"]),
  event: z.string(),
  message: z.string(),
  itemId: z.string().optional(),
});
export type LogEntry = z.infer<typeof LogEntrySchema>;

/** Explicit locale choices for a session (optional; missing fields fall back to the domain / env defaults). */
export const SessionLocaleSchema = z
  .object({
    domain: z.string().min(1).max(200).optional(),
    language: ListingLanguageSchema.optional(),
    currency: z
      .string()
      .regex(/^[A-Za-z]{3}$/, "ISO 4217 currency code, e.g. EUR")
      .transform((c) => c.toUpperCase())
      .optional(),
  })
  .strict();

export const SessionSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  name: z.string(),
  /** Batch this session was ingested in (multi-video ingest), if any. */
  batchId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  video: VideoInfoSchema,
  options: ExtractOptionsSchema,
  /** Listing domain / language / currency chosen for this session (absent in older sessions). */
  locale: SessionLocaleSchema.optional(),
  items: z.array(ItemSchema),
  logs: z.array(LogEntrySchema).default([]),
});
export type Session = z.infer<typeof SessionSchema>;

export interface SessionSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  videoName: string;
  durationSec: number;
  itemCount: number;
  counts: Record<ReviewStatus, number>;
  batchId: string | null;
}

export const BATCH_ENTRY_STATUSES = ["queued", "running", "done", "failed"] as const;

export const BatchEntrySchema = z.object({
  /** Path of the video on disk (uploaded copy or user-provided path). */
  videoPath: z.string(),
  originalName: z.string(),
  /** Session id (pre-allocated; the session exists once status is `done`). */
  sessionId: z.string(),
  status: z.enum(BATCH_ENTRY_STATUSES),
  itemCount: z.number().int().nonnegative().nullable().default(null),
  error: z.string().nullable().default(null),
  /** True if the video was uploaded into the session directory (vs. referenced in place). */
  uploaded: z.boolean().default(false),
  startedAt: z.string().nullable().default(null),
  finishedAt: z.string().nullable().default(null),
});
export type BatchEntry = z.infer<typeof BatchEntrySchema>;

/** A group of sessions ingested together (one session per video). */
export const BatchSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  status: z.enum(["running", "done", "failed"]),
  options: ExtractOptionsSchema,
  entries: z.array(BatchEntrySchema),
});
export type Batch = z.infer<typeof BatchSchema>;
