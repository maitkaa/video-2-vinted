import path from "node:path";
import { rm } from "node:fs/promises";
import { ExtractOptionsSchema, type Batch, type ExtractOptionsInput, type Session } from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { AppError, errorMessage } from "../util/errors.js";
import { nowIso, sessionId as newSessionId, shortId } from "../util/misc.js";
import { ingestVideo } from "./ingest.js";

export interface BatchVideoInput {
  videoPath: string;
  originalName?: string;
  /** Pre-allocated session id (uploads already wrote their video into this session's directory). */
  sessionId?: string;
  /** The video was uploaded into the session dir (deleted again if its ingest fails). */
  uploaded?: boolean;
}

export interface BatchInput {
  videos: BatchVideoInput[];
  name?: string;
  options?: ExtractOptionsInput;
  batchId?: string;
}

export interface BatchRunHooks {
  onProgress?: (msg: string) => void;
  /** Runs after each successful ingest (e.g. auto-analyze). Errors are logged, not fatal for the batch. */
  afterSession?: (session: Session) => Promise<unknown>;
}

export function batchId(date = new Date()): string {
  return `b-${date.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-")}-${shortId().slice(0, 4)}`;
}

/** Create the batch record with every video `queued` (no extraction yet). */
export async function createBatch(store: WorkspaceStore, input: BatchInput): Promise<Batch> {
  if (input.videos.length === 0) throw new AppError("A batch needs at least one video");
  await store.init();
  const now = nowIso();
  const id = input.batchId ?? batchId();
  return store.createBatch({
    version: 1,
    id,
    name: input.name?.trim() || `Batch of ${input.videos.length} video(s)`,
    createdAt: now,
    updatedAt: now,
    status: "running",
    options: ExtractOptionsSchema.parse(input.options ?? {}),
    entries: input.videos.map((v) => ({
      videoPath: path.resolve(v.videoPath),
      originalName: v.originalName ?? path.basename(v.videoPath),
      sessionId: v.sessionId ?? newSessionId(),
      status: "queued",
      itemCount: null,
      error: null,
      uploaded: !!v.uploaded,
      startedAt: null,
      finishedAt: null,
    })),
  });
}

/**
 * Ingest every queued video of a batch, one at a time (ffmpeg is CPU-heavy). One failing video never stops
 * the others: its entry records the error and the batch carries on. Each video becomes its own session
 * tagged with `batchId`.
 */
export async function runBatch(store: WorkspaceStore, id: string, hooks: BatchRunHooks = {}): Promise<Batch> {
  const batch = await store.getBatch(id);
  for (const [i, entry] of batch.entries.entries()) {
    if (entry.status !== "queued") continue;
    const label = `[${i + 1}/${batch.entries.length}] ${entry.originalName}`;
    await store.updateBatch(id, (b) => {
      b.entries[i]!.status = "running";
      b.entries[i]!.startedAt = nowIso();
    });
    hooks.onProgress?.(`${label}: extracting…`);
    try {
      const session = await ingestVideo(store, {
        videoPath: entry.videoPath,
        originalName: entry.originalName,
        sessionId: entry.sessionId,
        batchId: id,
        options: batch.options,
        onProgress: (m) => hooks.onProgress?.(`${label}: ${m}`),
      });
      if (hooks.afterSession) {
        try {
          await hooks.afterSession(session);
        } catch (err) {
          await store.log(session.id, { level: "warn", event: "batch", message: `Post-ingest step failed: ${errorMessage(err)}` });
          hooks.onProgress?.(`${label}: post-ingest step failed: ${errorMessage(err)}`);
        }
      }
      await store.updateBatch(id, (b) => {
        Object.assign(b.entries[i]!, { status: "done", itemCount: session.items.length, finishedAt: nowIso() });
      });
      hooks.onProgress?.(`${label}: ✔ ${session.items.length} item(s)`);
    } catch (err) {
      const message = errorMessage(err);
      if (entry.uploaded && !(await store.exists(entry.sessionId))) await rm(store.sessionDir(entry.sessionId), { recursive: true, force: true });
      await store.updateBatch(id, (b) => {
        Object.assign(b.entries[i]!, { status: "failed", error: message, finishedAt: nowIso() });
      });
      hooks.onProgress?.(`${label}: ✖ ${message}`);
    }
  }
  return store.updateBatch(id, (b) => {
    b.status = b.entries.every((e) => e.status === "failed") ? "failed" : "done";
  });
}

/** Create + run a batch synchronously. */
export async function ingestBatch(store: WorkspaceStore, input: BatchInput, hooks: BatchRunHooks = {}): Promise<Batch> {
  const batch = await createBatch(store, input);
  return runBatch(store, batch.id, hooks);
}
