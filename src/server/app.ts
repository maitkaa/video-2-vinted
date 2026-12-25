import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { ExtractOptionsSchema, ProviderHintsSchema, type Batch, type Item, type ListerResult, type Session } from "../types/index.js";
import {
  ItemPatchSchema,
  MergeSchema,
  SplitSchema,
  applyItemPatch,
  approvalProblems,
  effectiveListing,
  mergeItems,
  photoCap,
  selectApprovedItems,
  splitItem,
} from "../store/operations.js";
import { summarizeSession, type WorkspaceStore } from "../store/store.js";
import { ingestVideo } from "../pipeline/ingest.js";
import { createBatch, runBatch } from "../pipeline/batch.js";
import { ReextractRequestSchema, reextractSession } from "../pipeline/reextract.js";
import { AnalyzeRequestSchema, analyzeSession } from "../providers/analyze.js";
import { PROVIDER_NAMES, createProvider, resolveProviderName } from "../providers/factory.js";
import { ExportAdapter } from "../listers/export.js";
import { VINTED_LIST_MODES, VintedPlaywrightLister, type VintedListMode } from "../listers/vinted.js";
import { detectBrowser } from "../listers/browser.js";
import { runLister } from "../listers/run.js";
import type { ListingAdapter } from "../listers/types.js";
import { AppError, errorMessage } from "../util/errors.js";
import { nowIso, sessionId as newSessionId, shortId } from "../util/misc.js";
import { VERSION } from "../version.js";

export interface AppOptions {
  store: WorkspaceStore;
  env?: NodeJS.ProcessEnv;
  /** Directory with the built React UI (index.html). Auto-detected if omitted. */
  uiDir?: string | null;
  exportDir?: string;
  /** Override how Vinted listers are created (tests, custom adapters). */
  listerFactory?: (mode: VintedListMode, domain: string | undefined) => ListingAdapter;
  log?: (message: string) => void;
}

interface ListJob {
  id: string;
  sessionId: string;
  mode: string;
  status: "running" | "done" | "failed";
  startedAt: string;
  finishedAt: string | null;
  log: string[];
  results: ListerResult[];
  error: string | null;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

export function findUiDir(): string | null {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(here, "../web"), path.resolve(here, "../../dist/web")];
  return candidates.find((d) => existsSync(path.join(d, "index.html"))) ?? null;
}

/**
 * Session as returned by the API: each item gets its effective listing + approval blockers, and the session
 * reports its per-item photo cap (`photoCap` = `options.maxFrames`).
 */
export function serializeSession(session: Session) {
  const cap = photoCap(session);
  return {
    ...session,
    photoCap: cap,
    items: session.items.map((item: Item) => {
      let listing = null;
      let listingError: string | null = null;
      try {
        listing = effectiveListing(item);
      } catch (err) {
        listingError = errorMessage(err);
      }
      return { ...item, listing, listingError, approvalProblems: approvalProblems(item, cap) };
    }),
  };
}

const IngestJsonSchema = z.object({
  path: z.string().min(1),
  name: z.string().optional(),
  options: ExtractOptionsSchema.partial().default({}),
  analyze: z.boolean().default(false),
  provider: z.string().optional(),
  hints: ProviderHintsSchema.default({}),
});

const BatchJsonSchema = z.object({
  paths: z.array(z.string().min(1)).min(1),
  name: z.string().optional(),
  options: ExtractOptionsSchema.partial().default({}),
  analyze: z.boolean().default(false),
  provider: z.string().optional(),
  hints: ProviderHintsSchema.default({}),
  /** Wait for the whole batch before responding (default: respond 202 at once and poll GET /api/batches/:id). */
  wait: z.boolean().default(false),
});

const ListRequestSchema = z.object({
  mode: z.enum(VINTED_LIST_MODES).default("dry-run"),
  domain: z.string().optional(),
  itemIds: z.array(z.string()).optional(),
});

const ExportRequestSchema = z.object({
  itemIds: z.array(z.string()).optional(),
  keepStatus: z.boolean().default(false),
});

async function jsonBody(c: Context): Promise<unknown> {
  const text = await c.req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new AppError("Request body must be valid JSON");
  }
}

function formJson(value: File | string | null): unknown {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    throw new AppError("Form field must contain valid JSON");
  }
}

export function createApp(opts: AppOptions): Hono {
  const { store } = opts;
  const env = opts.env ?? process.env;
  const log = opts.log ?? (() => undefined);
  const uiDir = opts.uiDir === undefined ? findUiDir() : opts.uiDir;
  const jobs = new Map<string, ListJob>();
  const reextracting = new Set<string>();
  const makeLister =
    opts.listerFactory ?? ((mode: VintedListMode, domain: string | undefined) => new VintedPlaywrightLister({ mode, domain }));

  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json({ error: { code: err.code, message: err.message, details: err.details ?? null } }, err.status as 400);
    }
    if (err instanceof z.ZodError) {
      return c.json({ error: { code: "validation_error", message: z.prettifyError(err), details: err.issues } }, 400);
    }
    log(`Unhandled error: ${errorMessage(err)}`);
    return c.json({ error: { code: "internal_error", message: errorMessage(err) } }, 500);
  });

  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      version: VERSION,
      dataDir: store.dataDir,
      defaultProvider: resolveProviderName(undefined, env),
      providers: PROVIDER_NAMES.map((name) => ({
        name,
        configured:
          name === "mock" || name === "ollama"
            ? true
            : !!env[{ openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", gemini: "GEMINI_API_KEY" }[name]],
      })),
      vintedDomain: env.VINTED_DOMAIN || "https://www.vinted.com",
      browser: detectBrowser(env),
      ui: !!uiDir,
    }),
  );

  app.get("/api/sessions", async (c) => c.json({ sessions: await store.summaries() }));

  app.get("/api/sessions/:id", async (c) => c.json({ session: serializeSession(await store.get(c.req.param("id"))) }));

  app.delete("/api/sessions/:id", async (c) => {
    const id = c.req.param("id");
    await store.get(id);
    await store.delete(id);
    return c.json({ ok: true });
  });

  app.post("/api/sessions/ingest", async (c) => {
    const contentType = c.req.header("content-type") ?? "";
    const id = newSessionId();
    let videoPath: string;
    let originalName: string | undefined;
    let input: z.infer<typeof IngestJsonSchema> | Omit<z.infer<typeof IngestJsonSchema>, "path">;
    let uploaded = false;

    if (contentType.includes("multipart/form-data")) {
      const form = await c.req.raw.formData();
      const file = form.get("video");
      const localPath = form.get("path");
      input = IngestJsonSchema.omit({ path: true }).parse({
        name: (form.get("name") as string | null) || undefined,
        options: formJson(form.get("options")) ?? {},
        analyze: form.get("analyze") === "true",
        provider: (form.get("provider") as string | null) || undefined,
        hints: formJson(form.get("hints")) ?? {},
      });
      if (file && typeof file !== "string") {
        const ext = (path.extname(file.name) || ".mp4").toLowerCase().replace(/[^.\w]/g, "");
        const dir = store.sessionDir(id);
        await mkdir(dir, { recursive: true });
        videoPath = path.join(dir, `source${ext}`);
        await pipeline(Readable.fromWeb(file.stream() as import("node:stream/web").ReadableStream), createWriteStream(videoPath));
        originalName = file.name;
        uploaded = true;
      } else if (typeof localPath === "string" && localPath.trim()) {
        videoPath = localPath.trim();
      } else {
        throw new AppError('Provide a "video" file or a local "path"');
      }
    } else {
      const parsed = IngestJsonSchema.parse(await jsonBody(c));
      input = parsed;
      videoPath = parsed.path;
    }

    const resolved = path.resolve(videoPath);
    if (!existsSync(resolved) || !(await stat(resolved)).isFile()) throw new AppError(`Video file not found: ${resolved}`, 400, "invalid_video");
    // Create the provider first so a missing API key fails fast (before a long extraction).
    const provider = input.analyze ? createProvider(input.provider, { env }) : null;
    let session: Session;
    try {
      session = await ingestVideo(store, { videoPath: resolved, originalName, name: input.name, options: input.options, sessionId: id, onProgress: log });
    } catch (err) {
      if (uploaded) await rm(store.sessionDir(id), { recursive: true, force: true });
      throw err;
    }
    let analysis = null;
    if (provider) {
      const outcome = await analyzeSession(store, session.id, provider, { scope: "pending", hints: input.hints }, log);
      session = outcome.session;
      analysis = { analyzed: outcome.analyzed.length, failed: outcome.failed };
    }
    return c.json({ session: serializeSession(session), analysis }, 201);
  });

  app.post("/api/sessions/:id/reextract", async (c) => {
    const id = c.req.param("id");
    await store.get(id);
    const req = ReextractRequestSchema.parse(await jsonBody(c));
    if (reextracting.has(id)) throw new AppError("A re-extraction is already running for this session", 409, "busy");
    reextracting.add(id);
    try {
      const out = await reextractSession(store, id, req, log);
      return c.json({ session: serializeSession(out.session), mode: out.mode, updated: out.updated, added: out.added, removed: out.removed, frozen: out.frozen, options: out.options });
    } finally {
      reextracting.delete(id);
    }
  });

  const batchView = async (batch: Batch) => {
    const sessions = [];
    for (const e of batch.entries) {
      if (e.status !== "done") continue;
      try {
        sessions.push(summarizeSession(await store.get(e.sessionId)));
      } catch {
        // session deleted since
      }
    }
    return { batch, sessions };
  };

  app.get("/api/batches", async (c) => c.json({ batches: await store.listBatches() }));

  app.get("/api/batches/:batchId", async (c) => c.json(await batchView(await store.getBatch(c.req.param("batchId")))));

  /** Multi-video ingest: one session per video, grouped in a batch. Multipart (`video` × n and/or `path` × n) or JSON `{ paths }`. */
  app.post("/api/batches", async (c) => {
    const contentType = c.req.header("content-type") ?? "";
    let input: Omit<z.infer<typeof BatchJsonSchema>, "paths">;
    const videos: Array<{ videoPath: string; originalName?: string; sessionId?: string; uploaded?: boolean }> = [];
    const written: string[] = [];
    try {
      if (contentType.includes("multipart/form-data")) {
        const form = await c.req.raw.formData();
        input = BatchJsonSchema.omit({ paths: true }).parse({
          name: (form.get("name") as string | null) || undefined,
          options: formJson(form.get("options")) ?? {},
          analyze: form.get("analyze") === "true",
          provider: (form.get("provider") as string | null) || undefined,
          hints: formJson(form.get("hints")) ?? {},
          wait: form.get("wait") === "true",
        });
        for (const value of form.getAll("video")) {
          if (typeof value === "string") continue;
          const sid = newSessionId();
          const ext = (path.extname(value.name) || ".mp4").toLowerCase().replace(/[^.\w]/g, "");
          const dir = store.sessionDir(sid);
          await mkdir(dir, { recursive: true });
          written.push(dir);
          const videoPath = path.join(dir, `source${ext}`);
          await pipeline(Readable.fromWeb(value.stream() as import("node:stream/web").ReadableStream), createWriteStream(videoPath));
          videos.push({ videoPath, originalName: value.name, sessionId: sid, uploaded: true });
        }
        for (const value of form.getAll("path")) {
          if (typeof value !== "string") continue;
          for (const p of value.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) videos.push({ videoPath: p });
        }
      } else {
        const parsed = BatchJsonSchema.parse(await jsonBody(c));
        input = parsed;
        videos.push(...parsed.paths.map((p) => ({ videoPath: p })));
      }
      if (videos.length === 0) throw new AppError('Provide one or more "video" files or "path" values');
      if (videos.length > 50) throw new AppError("At most 50 videos per batch");
    } catch (err) {
      await Promise.all(written.map((d) => rm(d, { recursive: true, force: true })));
      throw err;
    }
    const provider = input.analyze ? createProvider(input.provider, { env }) : null;
    const batch = await createBatch(store, { videos, name: input.name, options: input.options });
    const done = runBatch(store, batch.id, {
      onProgress: log,
      afterSession: provider ? (s) => analyzeSession(store, s.id, provider, { scope: "pending", hints: input.hints }, log) : undefined,
    });
    if (input.wait) return c.json(await batchView(await done), 201);
    done.catch((err) => log(`Batch ${batch.id} failed: ${errorMessage(err)}`));
    return c.json(await batchView(batch), 202);
  });

  app.post("/api/sessions/:id/analyze", async (c) => {
    const id = c.req.param("id");
    await store.get(id);
    const req = AnalyzeRequestSchema.parse(await jsonBody(c));
    const provider = createProvider(req.provider, { env, model: req.model });
    const outcome = await analyzeSession(store, id, provider, req, log);
    return c.json({
      session: serializeSession(outcome.session),
      provider: `${provider.name}:${provider.model}`,
      analyzed: outcome.analyzed,
      failed: outcome.failed,
      skipped: outcome.skipped,
    });
  });

  app.patch("/api/sessions/:id/items/:itemId", async (c) => {
    const patch = ItemPatchSchema.parse(await jsonBody(c));
    const session = await store.update(c.req.param("id"), (s) => void applyItemPatch(s, c.req.param("itemId"), patch));
    return c.json({ session: serializeSession(session) });
  });

  app.post("/api/sessions/:id/items/merge", async (c) => {
    const { itemIds } = MergeSchema.parse(await jsonBody(c));
    let mergedId = "";
    const session = await store.update(c.req.param("id"), (s) => void (mergedId = mergeItems(s, itemIds[0], itemIds[1]).id));
    return c.json({ session: serializeSession(session), itemId: mergedId });
  });

  app.post("/api/sessions/:id/items/:itemId/split", async (c) => {
    const at = SplitSchema.parse(await jsonBody(c));
    let ids: string[] = [];
    const session = await store.update(c.req.param("id"), (s) => void (ids = splitItem(s, c.req.param("itemId"), at).map((i) => i.id)));
    return c.json({ session: serializeSession(session), itemIds: ids });
  });

  app.post("/api/sessions/:id/export", async (c) => {
    const id = c.req.param("id");
    const req = ExportRequestSchema.parse(await jsonBody(c));
    const adapter = new ExportAdapter({ outDir: opts.exportDir });
    const outcome = await runLister(store, id, adapter, { itemIds: req.itemIds, keepStatus: req.keepStatus, log });
    return c.json({ session: serializeSession(outcome.session), results: outcome.results, outDir: path.join(adapter.outDir, id) });
  });

  app.post("/api/sessions/:id/list", async (c) => {
    const id = c.req.param("id");
    const req = ListRequestSchema.parse(await jsonBody(c));
    // Gate before doing anything (also re-checked inside runLister and the adapter itself).
    selectApprovedItems(await store.get(id), req.itemIds);
    const adapter = makeLister(req.mode, req.domain);
    if (req.mode === "dry-run") {
      const outcome = await runLister(store, id, adapter, { itemIds: req.itemIds, log });
      return c.json({ session: serializeSession(outcome.session), results: outcome.results });
    }
    if ([...jobs.values()].some((j) => j.status === "running")) {
      throw new AppError("A browser listing job is already running (the browser profile can only be used once at a time)", 409, "busy");
    }
    const job: ListJob = { id: shortId("job-"), sessionId: id, mode: req.mode, status: "running", startedAt: nowIso(), finishedAt: null, log: [], results: [], error: null };
    jobs.set(job.id, job);
    void runLister(store, id, adapter, {
      itemIds: req.itemIds,
      log: (m) => {
        job.log.push(m);
        log(m);
      },
    })
      .then((outcome) => {
        job.results = outcome.results;
        job.status = "done";
      })
      .catch((err) => {
        job.error = errorMessage(err);
        job.status = "failed";
      })
      .finally(() => (job.finishedAt = nowIso()));
    return c.json({ job }, 202);
  });

  app.get("/api/jobs/:jobId", (c) => {
    const job = jobs.get(c.req.param("jobId"));
    if (!job) throw new AppError("Job not found", 404, "not_found");
    return c.json({ job });
  });

  app.get("/api/sessions/:id/frames/:filename", async (c) => {
    const file = store.framePath(c.req.param("id"), c.req.param("filename"));
    if (!existsSync(file)) throw new AppError("Frame not found", 404, "not_found");
    const body = Readable.toWeb(createReadStream(file)) as ReadableStream;
    return new Response(body, { headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=3600" } });
  });

  app.all("/api/*", (c) => c.json({ error: { code: "not_found", message: `No route: ${c.req.method} ${c.req.path}` } }, 404));

  // Built React UI (SPA fallback to index.html).
  app.get("*", async (c) => {
    if (!uiDir) {
      return c.html(
        `<!doctype html><title>video-2-vinted</title><body style="font-family:system-ui;padding:2rem">` +
          `<h1>video-2-vinted API is running</h1><p>The web UI is not built yet. Run <code>pnpm build</code> (or <code>pnpm dev</code> for the Vite dev server).</p></body>`,
      );
    }
    const rel = decodeURIComponent(c.req.path).replace(/^\/+/, "");
    const candidate = path.resolve(uiDir, rel);
    const inside = candidate.startsWith(path.resolve(uiDir) + path.sep);
    const file = inside && existsSync(candidate) && (await stat(candidate)).isFile() ? candidate : path.join(uiDir, "index.html");
    const ext = path.extname(file);
    const headers: Record<string, string> = { "content-type": MIME[ext] ?? "application/octet-stream" };
    if (file.includes(`${path.sep}assets${path.sep}`)) headers["cache-control"] = "public, max-age=31536000, immutable";
    return new Response(new Uint8Array(await readFile(file)), { headers });
  });

  return app;
}
