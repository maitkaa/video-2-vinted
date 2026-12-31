import { readFile, rm, writeFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  IN_FLIGHT_QUEUE_STATES,
  ListingQueueSchema,
  type ListingQueueData,
  type QueueEntry,
  type QueueResolution,
  type QueueState,
} from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { writeJsonAtomic } from "../store/store.js";
import { AppError } from "../util/errors.js";
import { nowIso } from "../util/misc.js";

export const QUEUE_FILE = "listing-queue.json";
export const LISTING_LOCK_FILE = "listing.lock";

/** States a run may (re)process automatically. Everything else is either done or needs the user. */
export const RUNNABLE_QUEUE_STATES: readonly QueueState[] = ["pending", "failed", "skipped"];

/**
 * Persistent per-session listing queue (`<dataDir>/sessions/<id>/listing-queue.json`).
 *
 * Every transition is written atomically BEFORE the action it describes (e.g. `submitting` is persisted before the
 * tool clicks Upload), so after a crash / Ctrl+C / restart the queue tells exactly what may have happened:
 *  - `listed` items are never processed again;
 *  - in-flight states (`filling`, `filled`, `awaiting-confirm`, `submitting`) become `uncertain` on the next run;
 *  - `uncertain` items are never retried automatically: the user marks them listed / not listed.
 * Sessions without a queue file (older data) simply start with an empty queue.
 */
export class ListingQueue {
  private constructor(
    readonly file: string,
    private data: ListingQueueData,
  ) {}

  static fileFor(store: WorkspaceStore, sessionId: string): string {
    return path.join(store.sessionDir(sessionId), QUEUE_FILE);
  }

  static async load(store: WorkspaceStore, sessionId: string): Promise<ListingQueue> {
    const file = ListingQueue.fileFor(store, sessionId);
    let raw: string | null = null;
    try {
      raw = await readFile(file, "utf8");
    } catch (err) {
      // Only a missing file means "no queue yet"; anything else (permissions, EISDIR, I/O) must not reset it.
      if ((err as NodeJS.ErrnoException).code !== "ENOENT")
        throw new AppError(`Listing queue ${file} cannot be read (${(err as Error).message}). Fix it before listing again.`, 500, "queue_corrupt");
    }
    if (raw === null) return new ListingQueue(file, { version: 1, sessionId, updatedAt: nowIso(), entries: {} });
    try {
      return new ListingQueue(file, ListingQueueSchema.parse(JSON.parse(raw)));
    } catch (err) {
      // Never silently drop a queue that may hold "listed" / "uncertain" records.
      throw new AppError(`Listing queue ${file} is unreadable (${(err as Error).message}). Fix or move it away before listing again.`, 500, "queue_corrupt");
    }
  }

  get sessionId(): string {
    return this.data.sessionId;
  }

  entries(): QueueEntry[] {
    return Object.values(this.data.entries);
  }

  get(itemId: string): QueueEntry | undefined {
    return this.data.entries[itemId];
  }

  snapshot(): ListingQueueData {
    return structuredClone(this.data);
  }

  private async save(): Promise<void> {
    this.data.updatedAt = nowIso();
    await writeJsonAtomic(this.file, this.data);
  }

  /** Record a state transition (persisted before returning). */
  async set(itemId: string, state: QueueState, patch: Partial<Omit<QueueEntry, "itemId" | "state" | "history">> = {}): Promise<QueueEntry> {
    const at = nowIso();
    const prev = this.data.entries[itemId];
    const entry: QueueEntry = {
      itemId,
      state,
      attempts: prev?.attempts ?? 0,
      submitIntentAt: prev?.submitIntentAt ?? null,
      listedAt: prev?.listedAt ?? null,
      listedUrl: prev?.listedUrl ?? null,
      note: patch.note === undefined ? (prev?.note ?? null) : patch.note,
      ...patch,
      updatedAt: at,
      history: [...(prev?.history ?? []), { at, state, note: patch.note ?? null }].slice(-30),
    };
    this.data.entries[itemId] = entry;
    await this.save();
    return entry;
  }

  /**
   * Startup recovery (call while holding the listing lock, so no other run is active): anything a previous run left
   * in flight may or may not have been submitted → `uncertain`.
   */
  async recover(): Promise<string[]> {
    const recovered: string[] = [];
    for (const e of this.entries()) {
      if (!IN_FLIGHT_QUEUE_STATES.includes(e.state)) continue;
      const why =
        e.state === "submitting"
          ? "A previous run was interrupted after recording the intent to submit: the listing may or may not exist on Vinted."
          : `A previous run was interrupted while the item was "${e.state}" (the form was open in the browser, so Upload may have been clicked).`;
      recovered.push(e.itemId);
      this.data.entries[e.itemId] = {
        ...e,
        state: "uncertain",
        note: `${why} Check your Vinted listings, then mark it listed or not listed.`,
        updatedAt: nowIso(),
        history: [...e.history, { at: nowIso(), state: "uncertain" as const, note: "recovered after interruption" }].slice(-30),
      };
    }
    if (recovered.length) await this.save();
    return recovered;
  }

  /** User resolution of an entry that is not in flight (typically `uncertain`). */
  async resolve(itemId: string, resolution: QueueResolution): Promise<QueueEntry> {
    const e = this.get(itemId);
    if (e && IN_FLIGHT_QUEUE_STATES.includes(e.state)) throw new AppError(`Item ${itemId} is being processed by a running listing job`, 409, "busy");
    return resolution === "listed"
      ? this.set(itemId, "listed", { listedAt: e?.listedAt ?? nowIso(), note: "Marked listed by the user" })
      : this.set(itemId, "pending", { submitIntentAt: null, note: "Marked NOT listed by the user (will be listed again on the next run)" });
  }
}

/* ---------- Cross-process listing lock (<dataDir>/listing.lock) ---------- */

interface LockInfo {
  pid: number;
  host: string;
  startedAt: string;
  sessionId: string;
  token: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface ListingLock {
  readonly file: string;
  release(): Promise<void>;
}

/**
 * One browser listing run per workspace at a time (CLI and review server alike): protects the queues, the daily
 * ledger and the browser profile. A lock left by a dead process on this machine is taken over (its queue entries are
 * then recovered as `uncertain`). Locks from another host are never taken over automatically.
 */
export async function acquireListingLock(dataDir: string, sessionId: string): Promise<ListingLock> {
  const file = path.join(dataDir, LISTING_LOCK_FILE);
  mkdirSync(dataDir, { recursive: true });
  const info: LockInfo = { pid: process.pid, host: os.hostname(), startedAt: nowIso(), sessionId, token: `${process.pid}-${Math.random().toString(36).slice(2)}` };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await writeFile(file, JSON.stringify(info, null, 2) + "\n", { flag: "wx" });
      return {
        file,
        release: async () => {
          try {
            const cur = JSON.parse(await readFile(file, "utf8")) as LockInfo;
            if (cur.token === info.token) await rm(file, { force: true });
          } catch {
            // already gone
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let cur: LockInfo | null = null;
      try {
        cur = JSON.parse(await readFile(file, "utf8")) as LockInfo;
      } catch {
        cur = null; // half-written / corrupt lock: treat as stale
      }
      const stale = !cur || (cur.host === os.hostname() && !pidAlive(cur.pid));
      if (!stale) {
        throw new AppError(
          `Another listing run is active (pid ${cur!.pid} on ${cur!.host}, session ${cur!.sessionId}, since ${cur!.startedAt}). ` +
            `Only one run may use the queue at a time. If you are sure it is gone, delete ${file}.`,
          409,
          "busy",
        );
      }
      await rm(file, { force: true });
    }
  }
  throw new AppError(`Could not acquire the listing lock ${file}`, 409, "busy");
}

/**
 * Load a session's queue for display / resolution. If entries are still in flight (a run crashed or was killed) and
 * no listing run holds the lock, they are recovered as `uncertain` right away, so they can be resolved without
 * starting another listing run. While a run is active the queue is returned as is.
 */
export async function loadQueueForReview(store: WorkspaceStore, sessionId: string): Promise<{ queue: ListingQueue; recovered: string[] }> {
  const queue = await ListingQueue.load(store, sessionId);
  if (!queue.entries().some((e) => IN_FLIGHT_QUEUE_STATES.includes(e.state))) return { queue, recovered: [] };
  let lock: Awaited<ReturnType<typeof acquireListingLock>>;
  try {
    lock = await acquireListingLock(store.dataDir, sessionId);
  } catch (err) {
    if (err instanceof AppError && err.status === 409) return { queue, recovered: [] }; // a run is active
    throw err;
  }
  try {
    const fresh = await ListingQueue.load(store, sessionId);
    return { queue: fresh, recovered: await fresh.recover() };
  } finally {
    await lock.release();
  }
}
