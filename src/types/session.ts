import { z } from "zod";
import { ListingDraftSchema, ListingEditsSchema } from "./listing.js";

export const REVIEW_STATUSES = ["pending", "approved", "rejected", "listed", "exported"] as const;
export const ReviewStatusSchema = z.enum(REVIEW_STATUSES);
export type ReviewStatus = z.infer<typeof ReviewStatusSchema>;

/** Statuses a human can set directly via the review UI / API. */
export const USER_SETTABLE_STATUSES = ["pending", "approved", "rejected"] as const;
export const UserStatusSchema = z.enum(USER_SETTABLE_STATUSES);

export const ExtractOptionsSchema = z.object({
  /** Minimum duration (seconds) a low-motion interval must last to count as an item. */
  minStableSec: z.number().positive().max(600).default(1.5),
  /** Normalized mean-absolute frame difference (0..1) below which a sample is "still". */
  motionThreshold: z.number().positive().max(1).default(0.06),
  /** Max drift (0..1) from the first frame of a stable run before the run is split. */
  driftThreshold: z.number().positive().max(1).default(0.12),
  /** Number of sharpest frames to keep per item (1..10). */
  maxFrames: z.number().int().min(1).max(10).default(4),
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
});
export type ExtractOptions = z.infer<typeof ExtractOptionsSchema>;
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

export const FrameSchema = z.object({
  id: z.string(),
  filename: z.string().regex(/^[\w.-]+\.jpg$/),
  timestampSec: z.number().nonnegative(),
  sharpness: z.number().nonnegative(),
  selected: z.boolean(),
  order: z.number().int().nonnegative(),
});
export type Frame = z.infer<typeof FrameSchema>;

export const LISTER_RESULT_STATUSES = [
  "planned",
  "filled",
  "draft_saved",
  "submitted_by_user",
  "skipped",
  "exported",
  "refused",
  "failed",
] as const;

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

export const SessionSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  name: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  video: VideoInfoSchema,
  options: ExtractOptionsSchema,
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
}
