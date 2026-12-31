import { z } from "zod";

/*
 * Safe pacing for browser listing modes (assisted / draft).
 *
 * Protective pacing, NOT evasion: human-like gaps between actions, caps, backoff on errors / rate limits, and a hard
 * stop that hands control to the human on any CAPTCHA / verification / login page. Nothing here spoofs fingerprints,
 * hides automation or solves challenges.
 *
 * Shared with the web bundle (types only there): no Node types in this file.
 */

/** A [min, max] range in seconds; each wait picks a uniformly random value inside it. */
const range = (floor: number, ceiling: number) =>
  z
    .object({ min: z.number().min(floor).max(ceiling), max: z.number().min(floor).max(ceiling) })
    .strict()
    .refine((r) => r.min <= r.max, { message: "min must be ≤ max" });

export const PACING_LIMITS = {
  /** Floors keep "fast" configs protective: a step never takes < 0.2 s, a listing gap never < 10 s. */
  stepDelaySec: { floor: 0.2, ceiling: 60 },
  listingGapSec: { floor: 10, ceiling: 3600 },
  sessionCap: { min: 1, max: 200 },
  dailyCap: { min: 1, max: 500 },
} as const;

export const BackoffConfigSchema = z
  .object({
    /** First backoff wait (seconds). */
    baseSec: z.number().min(1).max(3600).default(60),
    /** Multiplier per consecutive failure. */
    factor: z.number().min(1).max(10).default(2),
    /** Upper bound for one backoff wait (seconds). */
    maxSec: z.number().min(1).max(7200).default(900),
    /** ± fraction of random jitter applied to each wait (0 = none, 0.3 = ±30 %). */
    jitter: z.number().min(0).max(1).default(0.3),
    /** Stop the run after this many consecutive failures. */
    maxConsecutiveFailures: z.number().int().min(1).max(20).default(3),
  })
  .strict();
export type BackoffConfig = z.infer<typeof BackoffConfigSchema>;

export const DEFAULT_CAPTCHA_SELECTORS = [
  'iframe[src*="captcha" i]',
  'iframe[title*="captcha" i]',
  'iframe[src*="datadome" i]',
  'iframe[src*="challenges.cloudflare.com"]',
  "#challenge-form",
  '[id*="captcha" i]',
  '[class*="captcha" i]',
] as const;

/**
 * Detection heuristics. Patterns are case-insensitive regular expression sources unless noted otherwise.
 * All of them are only ever used to STOP and hand over to the human, never to interact with a challenge.
 */
export const DetectionConfigSchema = z
  .object({
    /** Watch HTTP responses seen by the page (first-party document / XHR / fetch only). */
    responses: z.boolean().default(true),
    /** Status codes that count as "back off" (in addition to 5xx when `serverErrors`). */
    statusCodes: z.array(z.number().int().min(100).max(599)).default([403, 429]),
    /** Treat first-party 5xx responses as failures. */
    serverErrors: z.boolean().default(true),
    /** Hostname substrings that count as first party (the listing page's own host always does). */
    firstPartyHosts: z.array(z.string().min(1)).default(["vinted."]),
    /** URLs to ignore even if first party (tracking / telemetry endpoints that fail harmlessly). */
    ignoreUrlPatterns: z
      .array(z.string().min(1))
      .default(["analytics", "tracking", "telemetry", "beacon", "/collect\\b", "sentry", "/events?\\b", "/pixel", "/log(s|ging)?\\b"]),
    /** Rate-limit / "too many requests" messages on the page (text the user wrote in the listing is ignored). */
    rateLimitTexts: z
      .array(z.string().min(1))
      .default([
        "too many requests",
        "rate limit",
        "slow down",
        "try again later",
        "zu viele anfragen",
        "trop de requ[eê]tes",
        "per daug užklausų",
        "liiga palju päringuid",
        "troppe richieste",
        "demasiadas solicitudes",
        "zbyt wiele (żądań|zapytań)",
      ]),
    /** CSS selectors of CAPTCHA / bot-check widgets. */
    captchaSelectors: z.array(z.string().min(1)).default([...DEFAULT_CAPTCHA_SELECTORS]),
    /** Frame URL patterns of challenge iframes (checked on every frame of the page). */
    challengeFramePatterns: z
      .array(z.string().min(1))
      .default(["captcha", "datadome", "challenges\\.cloudflare\\.com", "hcaptcha", "recaptcha", "arkoselabs", "funcaptcha", "captcha-delivery"]),
    /** Page URL patterns of verification / 2FA pages. */
    verificationUrlPatterns: z.array(z.string().min(1)).default(["/verif(y|ication)", "two[-_]?factor", "/2fa\\b", "/challenge", "captcha"]),
    /** Page URL patterns of login pages. */
    loginUrlPatterns: z.array(z.string().min(1)).default(["/member/(login|signup)", "/signup\\b", "/login\\b", "/oauth"]),
    /** Visible-text patterns of verification / 2FA / bot checks. */
    verificationTexts: z
      .array(z.string().min(1))
      .default([
        "verify (that )?you('| a)re (a )?human",
        "are you a robot",
        "i'?m not a robot",
        "two[- ]factor",
        "2-step verification",
        "verification code",
        "enter the code (we|that we) sent",
        "confirm it'?s (really )?you",
        "security check",
      ]),
    /** URL patterns that prove a listing was created (the page left /items/new for the new item). */
    successUrlPatterns: z.array(z.string().min(1)).default(["/items/\\d+"]),
    /** Selectors that prove a listing was created (confirmation banners). */
    successSelectors: z.array(z.string().min(1)).default(['[data-testid*="upload-success" i]', '[data-testid*="item-uploaded" i]']),
  })
  .strict();
export type DetectionConfig = z.infer<typeof DetectionConfigSchema>;

export const PacingConfigSchema = z
  .object({
    version: z.literal(1).default(1),
    /** Random delay between form steps (seconds). */
    stepDelaySec: range(PACING_LIMITS.stepDelaySec.floor, PACING_LIMITS.stepDelaySec.ceiling).default({ min: 0.6, max: 2.5 }),
    /** Random gap between two listings (seconds). */
    listingGapSec: range(PACING_LIMITS.listingGapSec.floor, PACING_LIMITS.listingGapSec.ceiling).default({ min: 60, max: 180 }),
    /** Max listings (submitted or saved as draft) per run. */
    sessionCap: z.number().int().min(PACING_LIMITS.sessionCap.min).max(PACING_LIMITS.sessionCap.max).default(20),
    /** Max listings per local calendar day, across runs and sessions (persisted). */
    dailyCap: z.number().int().min(PACING_LIMITS.dailyCap.min).max(PACING_LIMITS.dailyCap.max).default(40),
    /** How long to wait for the human to confirm a filled listing before skipping it (minutes). */
    confirmTimeoutMin: z.number().min(1).max(24 * 60).default(30),
    /** How long to wait for the human to clear a CAPTCHA / verification before stopping the run (minutes). */
    handoverTimeoutMin: z.number().min(1).max(24 * 60).default(30),
    /** How long to wait for a success signal after Upload was clicked (seconds). */
    submitVerifySec: z.number().min(5).max(600).default(45),
    backoff: BackoffConfigSchema.default(BackoffConfigSchema.parse({})),
    detection: DetectionConfigSchema.default(DetectionConfigSchema.parse({})),
  })
  .strict();
export type PacingConfig = z.infer<typeof PacingConfigSchema>;

/** Built-in defaults (what you get with no config file and no flags). */
export const DEFAULT_PACING_CONFIG: PacingConfig = PacingConfigSchema.parse({});

/* ---------- Run status (shown in the review UI and terminal) ---------- */

export const PACING_STATES = [
  "idle",
  "starting",
  /** Filling / navigating (with step delays). */
  "running",
  /** Random gap before the next listing. */
  "waiting",
  /** Exponential backoff after a failure / rate-limit signal. */
  "backoff",
  /** CAPTCHA / verification / login showing: the human must handle it in the browser and confirm. */
  "handover",
  /** Form filled; waiting for the human to click Upload (or approve it in the UI). */
  "awaiting-confirm",
  /** Upload clicked (by the tool after approval / auto-submit); waiting for the success signal. */
  "submitting",
  "stopping",
  "stopped",
  "done",
] as const;
export type PacingState = (typeof PACING_STATES)[number];

export type HandoverKind = "captcha" | "verification" | "login";

export interface PacingStatus {
  runId: string | null;
  sessionId: string | null;
  mode: string | null;
  state: PacingState;
  /** Human-readable status line. */
  message: string;
  /** When the current wait ends (ISO), if waiting / backing off. */
  nextActionAt: string | null;
  /** What the current wait is for (e.g. "gap before next listing", "backoff after HTTP 429"). */
  waitReason: string | null;
  /** Server clock (ISO) when this snapshot was taken, so a UI countdown can correct for clock skew. */
  now: string;
  currentItemId: string | null;
  currentItemTitle: string | null;
  /** Set while state = handover. */
  handover: { kind: HandoverKind; evidence: string } | null;
  autoSubmit: boolean;
  sessionCount: number;
  sessionCap: number;
  todayCount: number;
  dailyCap: number;
  consecutiveFailures: number;
  maxConsecutiveFailures: number;
  /** Why the run stopped (cap reached, too many failures, user stop, …). */
  stopReason: string | null;
}

/* ---------- Persistent listing queue (per session) ---------- */

export const QUEUE_STATES = [
  "pending",
  /** Being filled right now (in-flight). */
  "filling",
  "filled",
  /** Filled, waiting for the human (in-flight). */
  "awaiting-confirm",
  /** Submission intent persisted, Upload about to be / being clicked (in-flight). */
  "submitting",
  "listed",
  "failed",
  "skipped",
  /** Outcome unknown (crash / error after a possible submit): never retried automatically; the user resolves it. */
  "uncertain",
] as const;
export const QueueStateSchema = z.enum(QUEUE_STATES);
export type QueueState = z.infer<typeof QueueStateSchema>;

/** States that mean "a run was working on this item": found on startup they become `uncertain`. */
export const IN_FLIGHT_QUEUE_STATES: readonly QueueState[] = ["filling", "filled", "awaiting-confirm", "submitting"];

export const QueueEntrySchema = z.object({
  itemId: z.string(),
  state: QueueStateSchema,
  attempts: z.number().int().nonnegative().default(0),
  updatedAt: z.string(),
  /** When submission intent was recorded (set before any Upload click by the tool). */
  submitIntentAt: z.string().nullable().default(null),
  listedAt: z.string().nullable().default(null),
  /** URL that proved the listing (e.g. the new item page). */
  listedUrl: z.string().nullable().default(null),
  note: z.string().nullable().default(null),
  history: z.array(z.object({ at: z.string(), state: QueueStateSchema, note: z.string().nullable().default(null) })).default([]),
});
export type QueueEntry = z.infer<typeof QueueEntrySchema>;

export const ListingQueueSchema = z.object({
  version: z.literal(1),
  sessionId: z.string(),
  updatedAt: z.string(),
  entries: z.record(z.string(), QueueEntrySchema).default({}),
});
export type ListingQueueData = z.infer<typeof ListingQueueSchema>;

/** How the user resolves an `uncertain` (or any non-in-flight) queue entry. */
export const QUEUE_RESOLUTIONS = ["listed", "not-listed"] as const;
export const QueueResolutionSchema = z.enum(QUEUE_RESOLUTIONS);
export type QueueResolution = z.infer<typeof QueueResolutionSchema>;
