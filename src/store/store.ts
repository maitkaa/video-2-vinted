import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { BatchSchema, REVIEW_STATUSES, SessionSchema, type Batch, type Session, type SessionSummary, type ReviewStatus, type LogEntry } from "../types/index.js";
import { NotFoundError, AppError } from "../util/errors.js";
import { nowIso } from "../util/misc.js";

export const DEFAULT_DATA_DIR_NAME = ".video-2-vinted";

export function resolveDataDir(explicit?: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(explicit || env.VIDEO_2_VINTED_DATA_DIR || DEFAULT_DATA_DIR_NAME);
}

/** Write JSON atomically: write a temp file in the same directory, then rename over the target. */
export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

const SESSION_ID_RE = /^[\w-]{1,80}$/;

/**
 * Local JSON workspace store.
 *
 * Layout:
 *   <dataDir>/sessions/<sessionId>/session.json   – structured session state
 *   <dataDir>/sessions/<sessionId>/frames/*.jpg   – extracted candidate frames
 *   <dataDir>/sessions/<sessionId>/source.<ext>   – uploaded videos (path ingests are referenced in place)
 *   <dataDir>/batches/<batchId>.json              – multi-video batch records (one session per video)
 */
export class WorkspaceStore {
  readonly dataDir: string;
  private locks = new Map<string, Promise<unknown>>();

  constructor(dataDir?: string) {
    this.dataDir = resolveDataDir(dataDir);
  }

  get sessionsDir(): string {
    return path.join(this.dataDir, "sessions");
  }

  sessionDir(id: string): string {
    if (!SESSION_ID_RE.test(id)) throw new AppError(`Invalid session id: ${id}`);
    return path.join(this.sessionsDir, id);
  }

  framesDir(id: string): string {
    return path.join(this.sessionDir(id), "frames");
  }

  framePath(id: string, filename: string): string {
    if (!/^[\w.-]+\.jpg$/.test(filename) || filename.includes("..")) throw new AppError(`Invalid frame filename: ${filename}`);
    return path.join(this.framesDir(id), filename);
  }

  get batchesDir(): string {
    return path.join(this.dataDir, "batches");
  }

  private batchFile(id: string): string {
    if (!SESSION_ID_RE.test(id)) throw new AppError(`Invalid batch id: ${id}`);
    return path.join(this.batchesDir, `${id}.json`);
  }

  private sessionFile(id: string): string {
    return path.join(this.sessionDir(id), "session.json");
  }

  async init(): Promise<void> {
    await mkdir(this.sessionsDir, { recursive: true });
  }

  async exists(id: string): Promise<boolean> {
    return existsSync(this.sessionFile(id));
  }

  async get(id: string): Promise<Session> {
    let raw: string;
    try {
      raw = await readFile(this.sessionFile(id), "utf8");
    } catch {
      throw new NotFoundError(`Session not found: ${id}`);
    }
    return SessionSchema.parse(JSON.parse(raw));
  }

  async save(session: Session): Promise<Session> {
    const valid = SessionSchema.parse({ ...session, updatedAt: nowIso() });
    await writeJsonAtomic(this.sessionFile(valid.id), valid);
    return valid;
  }

  async create(session: Session): Promise<Session> {
    if (await this.exists(session.id)) throw new AppError(`Session already exists: ${session.id}`, 409, "conflict");
    return this.withLock(session.id, () => this.save(session));
  }

  /** Read-modify-write a session under an in-process lock (serializes concurrent API calls). */
  async update(id: string, fn: (session: Session) => Session | void | Promise<Session | void>): Promise<Session> {
    return this.withLock(id, async () => {
      const session = await this.get(id);
      const result = (await fn(session)) ?? session;
      return this.save(result);
    });
  }

  async log(id: string, entry: Omit<LogEntry, "at">): Promise<void> {
    await this.update(id, (s) => {
      s.logs.push({ at: nowIso(), ...entry });
      if (s.logs.length > 1000) s.logs.splice(0, s.logs.length - 1000);
    });
  }

  async delete(id: string): Promise<void> {
    await this.withLock(id, () => rm(this.sessionDir(id), { recursive: true, force: true }));
  }

  async list(): Promise<Session[]> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.sessionsDir);
    } catch {
      return [];
    }
    const sessions: Session[] = [];
    for (const id of entries) {
      if (!SESSION_ID_RE.test(id)) continue;
      try {
        sessions.push(await this.get(id));
      } catch {
        // Skip unreadable / partially written sessions.
      }
    }
    return sessions.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async summaries(): Promise<SessionSummary[]> {
    return (await this.list()).map(summarizeSession);
  }

  /** Resolve an explicit id, or fall back to the most recently created session. */
  async resolveSessionId(id?: string): Promise<string> {
    if (id) {
      if (!(await this.exists(id))) throw new NotFoundError(`Session not found: ${id}`);
      return id;
    }
    const [latest] = await this.list();
    if (!latest) throw new NotFoundError("No sessions yet. Run `video-2-vinted ingest <video>` first.");
    return latest.id;
  }

  async createBatch(batch: Batch): Promise<Batch> {
    if (existsSync(this.batchFile(batch.id))) throw new AppError(`Batch already exists: ${batch.id}`, 409, "conflict");
    return this.withLock(`batch:${batch.id}`, () => this.saveBatch(batch));
  }

  async getBatch(id: string): Promise<Batch> {
    let raw: string;
    try {
      raw = await readFile(this.batchFile(id), "utf8");
    } catch {
      throw new NotFoundError(`Batch not found: ${id}`);
    }
    return BatchSchema.parse(JSON.parse(raw));
  }

  private async saveBatch(batch: Batch): Promise<Batch> {
    const valid = BatchSchema.parse({ ...batch, updatedAt: nowIso() });
    await writeJsonAtomic(this.batchFile(valid.id), valid);
    return valid;
  }

  async updateBatch(id: string, fn: (batch: Batch) => Batch | void | Promise<Batch | void>): Promise<Batch> {
    return this.withLock(`batch:${id}`, async () => {
      const batch = await this.getBatch(id);
      return this.saveBatch((await fn(batch)) ?? batch);
    });
  }

  async listBatches(): Promise<Batch[]> {
    let entries: string[] = [];
    try {
      entries = await readdir(this.batchesDir);
    } catch {
      return [];
    }
    const batches: Batch[] = [];
    for (const f of entries) {
      if (!f.endsWith(".json")) continue;
      try {
        batches.push(await this.getBatch(f.slice(0, -5)));
      } catch {
        // skip unreadable batch records
      }
    }
    return batches.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const settled = run.catch(() => undefined);
    this.locks.set(id, settled);
    try {
      return await run;
    } finally {
      if (this.locks.get(id) === settled) this.locks.delete(id);
    }
  }
}

export function summarizeSession(s: Session): SessionSummary {
  const counts = Object.fromEntries(REVIEW_STATUSES.map((st) => [st, 0])) as Record<ReviewStatus, number>;
  for (const item of s.items) counts[item.status]++;
  return {
    id: s.id,
    name: s.name,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    videoName: s.video.originalName,
    durationSec: s.video.durationSec,
    itemCount: s.items.length,
    counts,
    batchId: s.batchId ?? null,
  };
}
