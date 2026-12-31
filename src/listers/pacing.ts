import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { DEFAULT_PACING_CONFIG, PacingConfigSchema, type BackoffConfig, type PacingConfig } from "../types/index.js";
import { writeJsonAtomic } from "../store/store.js";
import { AppError } from "../util/errors.js";

/* ---------- Clock (injectable so tests run on fake timers / instantly) ---------- */

export interface PacingClock {
  now(): number;
  /** Resolve after `ms`, or reject with RunStoppedError as soon as `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** Uniform [0, 1). */
  random(): number;
}

/** Thrown out of waits when the run is stopped (stop button / Ctrl+C / cap / too many failures). */
export class RunStoppedError extends AppError {
  constructor(reason = "Stopped") {
    super(reason, 409, "run_stopped");
    this.name = "RunStoppedError";
  }
}

export function stopReasonOf(signal: AbortSignal | undefined): string {
  const r: unknown = signal?.reason;
  return r instanceof Error ? r.message : typeof r === "string" ? r : "Stopped";
}

/** setTimeout-based sleep that ends promptly when `signal` aborts (works with vitest fake timers). */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(new RunStoppedError(stopReasonOf(signal)));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new RunStoppedError(stopReasonOf(signal)));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const systemClock: PacingClock = { now: () => Date.now(), sleep: abortableSleep, random: Math.random };

/* ---------- Pure helpers ---------- */

/** Uniform random milliseconds inside a [min, max] seconds range. */
export function pickDelayMs(range: { min: number; max: number }, random: () => number = Math.random): number {
  return Math.round((range.min + (range.max - range.min) * random()) * 1000);
}

/**
 * Exponential backoff with jitter for the n-th consecutive failure (n ≥ 1):
 * `min(maxSec, baseSec · factor^(n-1))`, then ± `jitter` randomisation, never above `maxSec`.
 */
export function backoffDelayMs(failures: number, cfg: BackoffConfig, random: () => number = Math.random): number {
  const n = Math.max(1, Math.floor(failures));
  const raw = Math.min(cfg.maxSec, cfg.baseSec * cfg.factor ** (n - 1));
  const jittered = raw * (1 + cfg.jitter * (2 * random() - 1));
  return Math.round(Math.max(0, Math.min(cfg.maxSec, jittered)) * 1000);
}

/** Local calendar day (YYYY-MM-DD) of a timestamp: the daily cap resets at local midnight. */
export function localDayKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/* ---------- Config file (<dataDir>/pacing.json) ---------- */

export const PACING_CONFIG_FILE = "pacing.json";
export const PACING_LEDGER_FILE = "pacing-state.json";

export const pacingConfigPath = (dataDir: string) => path.join(dataDir, PACING_CONFIG_FILE);

type Plain = Record<string, unknown>;
const isPlain = (v: unknown): v is Plain => typeof v === "object" && v !== null && !Array.isArray(v);

/** Deep merge of plain objects (arrays and scalars replace; `undefined` is ignored). */
export function mergeDeep<T>(base: T, ...overrides: unknown[]): T {
  let out: unknown = structuredClone(base);
  for (const o of overrides) {
    if (o === undefined) continue;
    if (!isPlain(o) || !isPlain(out)) {
      out = structuredClone(o);
      continue;
    }
    const next: Plain = { ...out };
    for (const [k, v] of Object.entries(o)) {
      if (v === undefined) continue;
      next[k] = isPlain(v) && isPlain(next[k]) ? mergeDeep(next[k], v) : structuredClone(v);
    }
    out = next;
  }
  return out as T;
}

/**
 * Validate a full config: built-in defaults ← partial layers (deep merge, so `{ stepDelaySec: { min: 1 } }` keeps the
 * default max; zod `.partial()` would not help here).
 */
export function resolvePacingConfig(...layers: unknown[]): PacingConfig {
  const merged = mergeDeep<unknown>(DEFAULT_PACING_CONFIG, ...layers);
  const parsed = PacingConfigSchema.safeParse(merged);
  if (!parsed.success) throw new AppError(`Invalid pacing config: ${z.prettifyError(parsed.error)}`, 400, "validation_error", parsed.error.issues);
  return parsed.data;
}

/** Raw (partial) user config stored in <dataDir>/pacing.json, or {} if there is none. */
export async function readPacingConfigFile(file: string): Promise<Plain> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return {};
  }
  try {
    const json: unknown = JSON.parse(raw);
    if (!isPlain(json)) throw new Error("not an object");
    return json;
  } catch (err) {
    throw new AppError(`Pacing config ${file} is not valid JSON (${(err as Error).message})`, 400, "validation_error");
  }
}

/** Effective config: built-in defaults ← <dataDir>/pacing.json ← explicit overrides (e.g. CLI flags). */
export async function loadPacingConfig(dataDir: string, ...overrides: unknown[]): Promise<PacingConfig> {
  return resolvePacingConfig(await readPacingConfigFile(pacingConfigPath(dataDir)), ...overrides);
}

/**
 * Validate and persist settings. Only the user's (partial) layer is stored, merged over the current file, so partial
 * updates keep other stored values and unchanged fields keep following the built-in defaults. Returns the effective
 * config.
 */
export async function savePacingConfig(dataDir: string, patch: unknown, { replace = false } = {}): Promise<PacingConfig> {
  const file = pacingConfigPath(dataDir);
  const stored = mergeDeep<Plain>(replace ? {} : await readPacingConfigFile(file), patch);
  const next = resolvePacingConfig(stored); // throws before anything is written
  await writeJsonAtomic(file, stored);
  return next;
}

/* ---------- Daily ledger (<dataDir>/pacing-state.json) ---------- */

const LedgerSchema = z.object({ version: z.literal(1), days: z.record(z.string(), z.number().int().nonnegative()).default({}) });

/** Persistent per-day listing counter for the daily cap (kept for 14 days). */
export class PacingLedger {
  readonly file: string;
  constructor(dataDir: string) {
    this.file = path.join(dataDir, PACING_LEDGER_FILE);
  }

  private async read(): Promise<z.infer<typeof LedgerSchema>> {
    try {
      const parsed = LedgerSchema.safeParse(JSON.parse(await readFile(this.file, "utf8")));
      if (parsed.success) return parsed.data;
    } catch {
      // missing / unreadable: start fresh
    }
    return { version: 1, days: {} };
  }

  async count(nowMs: number): Promise<number> {
    return (await this.read()).days[localDayKey(nowMs)] ?? 0;
  }

  async increment(nowMs: number, by = 1): Promise<number> {
    const data = await this.read();
    const key = localDayKey(nowMs);
    data.days[key] = (data.days[key] ?? 0) + by;
    const keep = new Set(Array.from({ length: 14 }, (_, i) => localDayKey(nowMs - i * 86_400_000)));
    for (const k of Object.keys(data.days)) if (!keep.has(k)) delete data.days[k];
    await writeJsonAtomic(this.file, data);
    return data.days[key]!;
  }
}

/* ---------- Scheduler ---------- */

/** Where the scheduler reports waits and counters (the run controller). */
export interface PacingReporter {
  readonly signal: AbortSignal;
  /** Sleep `ms` (with the scheduler's `sleep`) while showing `state` + `reason` (and a countdown) in the status. */
  wait(ms: number, state: "running" | "waiting" | "backoff", reason: string, sleep?: PacingClock["sleep"]): Promise<void>;
  counters(patch: { sessionCount?: number; todayCount?: number; consecutiveFailures?: number }): void;
}

export interface FailureOutcome {
  /** True when `maxConsecutiveFailures` is reached: the run must stop. */
  stop: boolean;
  consecutiveFailures: number;
  /** Backoff before the next listing (ms). */
  backoffMs: number;
}

/**
 * Human pacing, caps and backoff for one run.
 *  - `step()` between form steps (random `stepDelaySec`)
 *  - `beforeListing()` before each listing: checks the session/daily caps, then waits until both the random
 *    `listingGapSec` since the previous listing ended and any pending backoff have passed
 *  - `recordListing()` after a submit / draft save (counts toward both caps, persisted for the daily cap)
 *  - `recordFailure()` after an error / rate-limit signal (exponential backoff with jitter; stop after N in a row)
 */
export class PacingScheduler {
  sessionCount = 0;
  consecutiveFailures = 0;
  private lastListingEndedAt: number | null = null;
  private notBefore = 0;
  private notBeforeReason = "";

  constructor(
    readonly config: PacingConfig,
    private readonly ledger: PacingLedger,
    private readonly clock: PacingClock,
    private readonly reporter: PacingReporter,
  ) {}

  async todayCount(): Promise<number> {
    return this.ledger.count(this.clock.now());
  }

  /** Reason the run must stop because of a cap, or null. */
  async capReason(): Promise<string | null> {
    const today = await this.todayCount();
    this.reporter.counters({ todayCount: today, sessionCount: this.sessionCount });
    if (this.sessionCount >= this.config.sessionCap)
      return `Session cap reached: ${this.sessionCount}/${this.config.sessionCap} listings in this run. Start a new run later to continue (the queue is saved).`;
    if (today >= this.config.dailyCap)
      return `Daily cap reached: ${today}/${this.config.dailyCap} listings today. Continue tomorrow (the queue is saved).`;
    return null;
  }

  /** Random delay between two form steps. */
  async step(label = "next form step"): Promise<void> {
    await this.reporter.wait(pickDelayMs(this.config.stepDelaySec, this.clock.random), "running", label, this.clock.sleep);
  }

  /** Wait for the listing gap and any pending backoff. Returns a cap reason instead if a cap is reached. */
  async beforeListing(): Promise<string | null> {
    const cap = await this.capReason();
    if (cap) return cap;
    const now = this.clock.now();
    let until = 0;
    let state: "waiting" | "backoff" = "waiting";
    let reason = "";
    if (this.lastListingEndedAt !== null) {
      until = this.lastListingEndedAt + pickDelayMs(this.config.listingGapSec, this.clock.random);
      reason = "gap before the next listing";
    }
    // A pending backoff is always shown as "backoff" (even when the random gap happens to be longer).
    if (this.notBefore > now) {
      until = Math.max(until, this.notBefore);
      state = "backoff";
      reason = this.notBeforeReason;
    }
    if (until > now) await this.reporter.wait(until - now, state, reason, this.clock.sleep);
    return null;
  }

  /** Mark the end of a listing attempt that touched Vinted (starts the gap clock). */
  markListingEnded(): void {
    this.lastListingEndedAt = this.clock.now();
  }

  /** A submitted / draft-saved listing: counts toward the caps (daily count is persisted). */
  async recordListing(): Promise<void> {
    this.sessionCount++;
    const today = await this.ledger.increment(this.clock.now());
    this.reporter.counters({ sessionCount: this.sessionCount, todayCount: today });
  }

  /** An item went through without errors: resets the consecutive-failure counter. */
  recordOk(): void {
    this.consecutiveFailures = 0;
    this.reporter.counters({ consecutiveFailures: 0 });
  }

  /** Register a failure; schedules exponential backoff (at least `retryAfterMs` when the server sent Retry-After). */
  recordFailure(reason: string, retryAfterMs = 0): FailureOutcome {
    this.consecutiveFailures++;
    this.reporter.counters({ consecutiveFailures: this.consecutiveFailures });
    const backoffMs = Math.max(backoffDelayMs(this.consecutiveFailures, this.config.backoff, this.clock.random), Math.min(retryAfterMs, this.config.backoff.maxSec * 1000));
    this.notBefore = this.clock.now() + backoffMs;
    this.notBeforeReason = `backoff after failure ${this.consecutiveFailures}/${this.config.backoff.maxConsecutiveFailures}: ${reason}`;
    this.lastListingEndedAt = this.clock.now();
    return { stop: this.consecutiveFailures >= this.config.backoff.maxConsecutiveFailures, consecutiveFailures: this.consecutiveFailures, backoffMs };
  }
}
