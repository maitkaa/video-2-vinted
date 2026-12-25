import path from "node:path";
import { rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import type { ExtractOptionsInput, Item, Session } from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { AppError } from "../util/errors.js";
import { nowIso, sessionId as newSessionId, shortId } from "../util/misc.js";
import { extractItems, type ExtractedItem } from "./extract.js";

/** A fresh pending item from an extracted segment. */
export function newItemFromExtracted(it: Pick<ExtractedItem, "startSec" | "endSec" | "frames">, index: number, now = nowIso()): Item {
  return {
    id: shortId("it-"),
    index,
    startSec: it.startSec,
    endSec: it.endSec,
    status: "pending",
    frames: it.frames,
    draft: null,
    edits: {},
    aiProvider: null,
    analyzedAt: null,
    error: null,
    results: [],
    updatedAt: now,
  };
}

export interface IngestInput {
  /** Path of the video on disk (uploaded copy or user-provided local path). */
  videoPath: string;
  originalName?: string;
  name?: string;
  options?: ExtractOptionsInput;
  /** Pre-allocated session id (used by uploads that already wrote into the session dir). */
  sessionId?: string;
  /** Batch this session belongs to (multi-video ingest). */
  batchId?: string;
  onProgress?: (msg: string) => void;
}

/** Run the video → items pipeline and persist a new session in the store. */
export async function ingestVideo(store: WorkspaceStore, input: IngestInput): Promise<Session> {
  const videoPath = path.resolve(input.videoPath);
  if (!existsSync(videoPath)) throw new AppError(`Video not found: ${videoPath}`, 400, "invalid_video");
  const id = input.sessionId ?? newSessionId();
  await store.init();
  try {
    const result = await extractItems(videoPath, store.framesDir(id), input.options ?? {}, input.onProgress);
    const now = nowIso();
    const items: Item[] = result.items.map((it, index) => newItemFromExtracted(it, index, now));
    const enhanced = items.reduce((n, it) => n + it.frames.filter((f) => f.processedFilename).length, 0);
    const labels = items.reduce((n, it) => n + it.frames.filter((f) => f.role === "label").length, 0);
    const originalName = input.originalName ?? path.basename(videoPath);
    const session: Session = {
      version: 1,
      id,
      name: input.name?.trim() || originalName.replace(/\.[^.]+$/, ""),
      ...(input.batchId ? { batchId: input.batchId } : {}),
      createdAt: now,
      updatedAt: now,
      video: {
        path: videoPath,
        originalName,
        durationSec: result.probe.durationSec,
        fps: Math.round(result.probe.fps * 1000) / 1000,
        width: result.probe.width,
        height: result.probe.height,
        codec: result.probe.codec,
        sizeBytes: result.probe.sizeBytes,
      },
      options: result.options,
      items,
      logs: [
        {
          at: now,
          level: "info",
          event: "ingest",
          message: `Detected ${items.length} item(s) in ${result.probe.durationSec.toFixed(1)}s of video (${enhanced} frame(s) enhanced, ${labels} label crop(s))`,
        },
        ...result.items.flatMap((it) => it.notes.map((message) => ({ at: now, level: "warn" as const, event: "extract", message }))),
      ],
    };
    return await store.create(session);
  } catch (err) {
    // Don't leave half-written sessions behind (but never delete a user's original video).
    if (!(await store.exists(id))) await rm(store.framesDir(id), { recursive: true, force: true });
    throw err;
  }
}
