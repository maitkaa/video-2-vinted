import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { Hono, type Context } from "hono";
import { z } from "zod";
import {
  ConditionSchema,
  DEFAULT_PACING_CONFIG,
  ExtractOptionsSchema,
  ListingLanguageSchema,
  PACING_LIMITS,
  QueueResolutionSchema,
  type PacingStatus,
  ProviderHintsSchema,
  canonicalDomain,
  resolveLocale,
  type Batch,
  type Item,
  type ListerResult,
  type Session,
} from "../types/index.js";
import {
  ItemPatchSchema,
  MergeSchema,
  SplitSchema,
  applyItemPatch,
  approvalProblems,
  effectiveListing,
  itemTaxonomy,
  mergeItems,
  photoCap,
  selectApprovedItems,
  sessionLocale,
  splitItem,
} from "../store/operations.js";
import { TriageRequestSchema, applyTriage, triageProgress } from "../store/triage.js";
import { FrameSelectionSchema, applyFrameSelection, framePickerView } from "../store/picker.js";
import { buildListingPreview, renderPreviewHtml, type ListingPreview } from "../listers/preview.js";
import { mapListingTaxonomy, taxonomyCatalog } from "../taxonomy/map.js";
import { createPriceCompsProvider, priceCompsRequest, priceCompsStatus, type PriceCompsProvider } from "../pricing/index.js";
import { suggestItemPrice, suggestSessionPrices } from "../pricing/session.js";
import { summarizeSession, type WorkspaceStore } from "../store/store.js";
import { ingestVideo } from "../pipeline/ingest.js";
import { createBatch, runBatch } from "../pipeline/batch.js";
import { ReextractRequestSchema, reextractSession } from "../pipeline/reextract.js";
import { AnalyzeRequestSchema, analyzeSession, applySessionLocale, explicitLocale } from "../providers/analyze.js";
import { PROVIDER_NAMES, createProvider, resolveProviderName } from "../providers/factory.js";
import { ExportAdapter } from "../listers/export.js";
import { VINTED_LIST_MODES, VintedPlaywrightLister, type VintedListMode } from "../listers/vinted.js";
import { detectBrowser } from "../listers/browser.js";
import { runLister } from "../listers/run.js";
import type { ListingAdapter } from "../listers/types.js";
import { ListingRunController, idlePacingStatus } from "../listers/controller.js";
import { idlePacingSnapshot, loadPacingConfig, pacingConfigPath, readPacingConfigFile, savePacingConfig } from "../listers/pacing.js";
import { ListingQueue, acquireListingLock, loadQueueForReview } from "../listers/queue.js";
import { AppError, errorMessage } from "../util/errors.js";
import { nowIso, sessionId as newSessionId, shortId } from "../util/misc.js";
import { VERSION } from "../version.js";

export interface AppOptions {
  store: WorkspaceStore;
  env?: NodeJS.ProcessEnv;
  /** Directory with the built React UI (index.html). Auto-detected if omitted. */
  uiDir?: string | null;
  exportDir?: string;
  /**
   * Override how Vinted listers are created (tests, custom adapters). Browser modes get the run controller that the
   * pacing endpoints (status / stop / resume / decision) talk to.
   */
  listerFactory?: (mode: VintedListMode, domain: string | undefined, extras: { controller: ListingRunController }) => ListingAdapter;
  /** Override the price-comps helper (tests). Default: from env (offline, or external with offline fallback). */
  priceComps?: PriceCompsProvider;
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
  /** Live pacing status of browser runs. */
  pacing?: PacingStatus;
}

const ListDecisionSchema = z.object({ itemId: z.string().min(1), decision: z.enum(["approve", "clicked", "skip", "stop"]) }).strict();
const QueueResolveSchema = z.object({ resolution: QueueResolutionSchema }).strict();
const PacingConfigPutSchema = z.object({ config: z.record(z.string(), z.unknown()), replace: z.boolean().default(false) }).strict();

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
 * Session as returned by the API: each item gets its effective listing, approval blockers and taxonomy mapping
 * (labelled in the session's language); the session reports its per-item photo cap (`photoCap` =
 * `options.maxFrames`) and its effective locale (`resolvedLocale`).
 */
export function serializeSession(session: Session, env: NodeJS.ProcessEnv = process.env) {
  const cap = photoCap(session);
  const resolvedLocale = sessionLocale(session, { env });
  return {
    ...session,
    photoCap: cap,
    resolvedLocale,
    /** Review progress (pending / approved / rejected / done counts) for the triage UI. */
    progress: triageProgress(session),
    items: session.items.map((item: Item) => {
      let listing = null;
      let listingError: string | null = null;
      let taxonomy = null;
      try {
        listing = effectiveListing(item);
        taxonomy = itemTaxonomy(item, resolvedLocale.taxonomyLanguage);
      } catch (err) {
        listingError = errorMessage(err);
      }
      return { ...item, listing, listingError, taxonomy, approvalProblems: approvalProblems(item, cap) };
    }),
  };
}

const NullableLocaleSchema = z
  .object({
    domain: z.string().min(1).max(200).nullable().optional(),
    language: ListingLanguageSchema.nullable().optional(),
    currency: z.string().regex(/^[A-Za-z]{3}$/, "ISO 4217 currency code, e.g. EUR").nullable().optional(),
  })
  .strict();

const SessionPatchSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    /** Explicit locale choices; `null` clears a field (back to the domain default). */
    locale: NullableLocaleSchema.optional(),
  })
  .strict();

const TaxonomyMapSchema = z.object({
  category: z.string().max(200).nullable().optional(),
  brand: z.string().max(80).nullable().optional(),
  size: z.string().max(40).nullable().optional(),
  condition: ConditionSchema.optional(),
  language: ListingLanguageSchema.optional(),
  domain: z.string().optional(),
});

const PriceCompsSchema = z.object({
  category: z.string().max(200).nullable().optional(),
  brand: z.string().max(80).nullable().optional(),
  size: z.string().max(40).nullable().optional(),
  condition: ConditionSchema.default("good"),
  currency: z.string().regex(/^[A-Za-z]{3}$/).optional(),
  language: ListingLanguageSchema.optional(),
  domain: z.string().optional(),
  title: z.string().max(200).optional(),
});

const SessionPriceCompsSchema = z.object({
  itemIds: z.array(z.string()).optional(),
  /** Write suggestions into prices of items whose price you haven't edited (never overwrites your edits). */
  apply: z.boolean().default(false),
});

function safeDomain(domain: string | undefined): string | undefined {
  if (!domain) return undefined;
  try {
    return canonicalDomain(domain);
  } catch {
    throw new AppError(`Invalid Vinted domain: ${domain}`, 400, "validation_error");
  }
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

const PreviewRequestSchema = z.object({
  itemIds: z.array(z.string()).optional(),
  domain: z.string().optional(),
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
    opts.listerFactory ??
    ((mode: VintedListMode, domain: string | undefined, extras: { controller: ListingRunController }) =>
      // The review server never auto-submits: each listing is confirmed in the browser or approved in the queue UI.
      new VintedPlaywrightLister({ mode, domain, controller: extras.controller }));
  /** The browser listing run currently / last driven by this server (status, stop, hand-offs). */
  let activeRun: { controller: ListingRunController; jobId: string } | null = null;
  const isRunning = () => !!activeRun && jobs.get(activeRun.jobId)?.status === "running";
  /** Live status while a run is active; otherwise recomputed fresh (settings, today's count, persisted waits). */
  const pacingStatus = async (): Promise<PacingStatus> => {
    if (activeRun && isRunning()) return activeRun.controller.status();
    const last = activeRun?.controller.status();
    const lastRun = last ? { state: last.state, message: last.message, stopReason: last.stopReason ?? (last.state === "stopped" ? last.message : null), sessionId: last.sessionId } : null;
    return idlePacingSnapshot(store.dataDir, Date.now(), idlePacingStatus(Date.now()), lastRun);
  };
  const runningController = () => {
    if (!activeRun || jobs.get(activeRun.jobId)?.status !== "running") throw new AppError("No browser listing run is active", 409, "not_running");
    return activeRun.controller;
  };
  const priceComps = () => opts.priceComps ?? createPriceCompsProvider({ env });
  const serialize = (s: Session) => serializeSession(s, env);
  /** Persist explicit locale hints (language / domain / currency) on a freshly ingested session. */
  const persistLocale = async (id: string, hints: z.infer<typeof ProviderHintsSchema>) => {
    const chosen = explicitLocale(hints);
    if (Object.keys(chosen).length === 0) return store.get(id);
    return store.update(id, (s) => void applySessionLocale(s, chosen));
  };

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
      defaultLocale: resolveLocale({}, {}, env),
      priceComps: priceCompsStatus(env),
      browser: detectBrowser(env),
      ui: !!uiDir,
    }),
  );

  app.get("/api/sessions", async (c) => c.json({ sessions: await store.summaries() }));

  app.get("/api/sessions/:id", async (c) => c.json({ session: serialize(await store.get(c.req.param("id"))) }));

  /** Rename a session and/or set its listing locale (domain, language, currency). */
  app.patch("/api/sessions/:id", async (c) => {
    const patch = SessionPatchSchema.parse(await jsonBody(c));
    const domain = patch.locale?.domain ? safeDomain(patch.locale.domain) : patch.locale?.domain;
    const session = await store.update(c.req.param("id"), (s) => {
      if (patch.name) s.name = patch.name;
      if (patch.locale) {
        const next: Record<string, string> = { ...s.locale };
        const fields = { domain, language: patch.locale.language, currency: patch.locale.currency?.toUpperCase() ?? patch.locale.currency };
        for (const [k, v] of Object.entries(fields)) {
          if (v === null) delete next[k];
          else if (v !== undefined) next[k] = v;
        }
        s.locale = Object.keys(next).length ? (next as Session["locale"]) : undefined;
      }
    });
    return c.json({ session: serialize(session) });
  });

  /** Built-in taxonomy (supported languages/domains, localized categories, conditions, size systems, brands). */
  app.get("/api/taxonomy", (c) => {
    const langParam = c.req.query("language");
    const language = langParam ? ListingLanguageSchema.parse(langParam) : resolveLocale({ domain: safeDomain(c.req.query("domain")) }, {}, env).taxonomyLanguage;
    return c.json({ taxonomy: taxonomyCatalog(language) });
  });

  /** Map free-text category / brand / size / condition onto the built-in taxonomy. */
  app.post("/api/taxonomy/map", async (c) => {
    const req = TaxonomyMapSchema.parse(await jsonBody(c));
    const locale = resolveLocale({ domain: safeDomain(req.domain), language: req.language }, {}, env);
    const mapping = mapListingTaxonomy({ category: req.category ?? null, brand: req.brand ?? null, size: req.size ?? null, condition: req.condition ?? "good" }, locale.taxonomyLanguage);
    if (!req.condition) mapping.condition = { ...mapping.condition, status: "empty", original: null, key: null, label: null, confidence: 0, method: null };
    return c.json({ taxonomy: mapping, locale });
  });

  /** Free-form price suggestion (no session needed). */
  app.post("/api/price-comps", async (c) => {
    const req = PriceCompsSchema.parse(await jsonBody(c));
    const locale = resolveLocale({ domain: safeDomain(req.domain), language: req.language, currency: req.currency }, {}, env);
    const request = priceCompsRequest(
      { category: req.category ?? null, brand: req.brand ?? null, size: req.size ?? null, condition: req.condition, title: req.title ?? "", currency: locale.currency },
      locale,
    );
    return c.json({ suggestion: await priceComps().suggest(request), locale });
  });

  /** Suggest (and store as `priceComps`) prices for a session's items; `apply` never overwrites a price you edited. */
  app.post("/api/sessions/:id/price-comps", async (c) => {
    const req = SessionPriceCompsSchema.parse(await jsonBody(c));
    const out = await suggestSessionPrices(store, c.req.param("id"), { itemIds: req.itemIds, apply: req.apply, provider: priceComps(), env });
    return c.json({ session: serialize(out.session), suggestions: out.suggestions });
  });

  /** Suggest a price for one item (stored as `priceComps`; the item's price is NOT changed). */
  app.post("/api/sessions/:id/items/:itemId/price-comps", async (c) => {
    const out = await suggestItemPrice(store, c.req.param("id"), c.req.param("itemId"), { provider: priceComps(), env });
    return c.json({ session: serialize(out.session), suggestion: out.suggestion, current: out.current });
  });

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
    session = await persistLocale(session.id, input.hints);
    let analysis = null;
    if (provider) {
      const outcome = await analyzeSession(store, session.id, provider, { scope: "pending", hints: input.hints }, log, { priceComps: priceComps() });
      session = outcome.session;
      analysis = { analyzed: outcome.analyzed.length, failed: outcome.failed };
    }
    return c.json({ session: serialize(session), analysis }, 201);
  });

  app.post("/api/sessions/:id/reextract", async (c) => {
    const id = c.req.param("id");
    await store.get(id);
    const req = ReextractRequestSchema.parse(await jsonBody(c));
    if (reextracting.has(id)) throw new AppError("A re-extraction is already running for this session", 409, "busy");
    reextracting.add(id);
    try {
      const out = await reextractSession(store, id, req, log);
      return c.json({ session: serialize(out.session), mode: out.mode, updated: out.updated, added: out.added, removed: out.removed, frozen: out.frozen, options: out.options });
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
      afterSession: async (s) => {
        await persistLocale(s.id, input.hints);
        if (provider) await analyzeSession(store, s.id, provider, { scope: "pending", hints: input.hints }, log, { priceComps: priceComps() });
      },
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
    const outcome = await analyzeSession(store, id, provider, req, log, { priceComps: priceComps() });
    return c.json({
      session: serialize(outcome.session),
      provider: `${provider.name}:${provider.model}`,
      analyzed: outcome.analyzed,
      failed: outcome.failed,
      skipped: outcome.skipped,
    });
  });

  app.patch("/api/sessions/:id/items/:itemId", async (c) => {
    const patch = ItemPatchSchema.parse(await jsonBody(c));
    const session = await store.update(c.req.param("id"), (s) => void applyItemPatch(s, c.req.param("itemId"), patch));
    return c.json({ session: serialize(session) });
  });

  /** Keyboard triage step: approve / reject / back to pending (same approval gate as PATCH), plus the next item to review. */
  app.post("/api/sessions/:id/triage", async (c) => {
    const req = TriageRequestSchema.parse(await jsonBody(c));
    let nextItemId: string | null = null;
    const session = await store.update(c.req.param("id"), (s) => void (nextItemId = applyTriage(s, req).nextItemId));
    return c.json({ session: serialize(session), itemId: req.itemId, nextItemId, progress: triageProgress(session) });
  });

  /** Side-by-side frame picker: candidates with sharpness rank/badge, original vs processed variant, label marker, cap state. */
  app.get("/api/sessions/:id/items/:itemId/frames", async (c) => {
    const session = await store.get(c.req.param("id"));
    return c.json({ picker: framePickerView(session, c.req.param("itemId")) });
  });

  /** Replace the item's photo selection in one step (`{ frameIds, reorder? }`); over the photo cap → 422 `photo_cap`. */
  app.post("/api/sessions/:id/items/:itemId/frames/select", async (c) => {
    const sel = FrameSelectionSchema.parse(await jsonBody(c));
    const itemId = c.req.param("itemId");
    const session = await store.update(c.req.param("id"), (s) => void applyFrameSelection(s, itemId, sel));
    return c.json({ session: serialize(session), picker: framePickerView(session, itemId) });
  });

  /** Visual dry-run preview for approved items (JSON). Never opens a browser or contacts Vinted; nothing is stored. */
  const previewFor = async (id: string, req: z.infer<typeof PreviewRequestSchema>): Promise<ListingPreview> => {
    const session = await store.get(id);
    return buildListingPreview(store, session, { itemIds: req.itemIds, domain: safeDomain(req.domain), env });
  };
  const frameUrl = (id: string, filename: string) => `/api/sessions/${encodeURIComponent(id)}/frames/${encodeURIComponent(filename)}`;

  app.post("/api/sessions/:id/preview", async (c) => {
    const id = c.req.param("id");
    const req = PreviewRequestSchema.parse(await jsonBody(c));
    const preview = await previewFor(id, req);
    const items = preview.items.map((it) => ({ ...it, photos: it.photos.map((p) => ({ ...p, url: frameUrl(id, p.filename) })) }));
    const query = new URLSearchParams();
    if (req.itemIds?.length) query.set("items", req.itemIds.join(","));
    if (req.domain) query.set("domain", req.domain);
    const qs = query.toString();
    return c.json({ preview: { ...preview, items }, htmlUrl: `/api/sessions/${encodeURIComponent(id)}/preview.html${qs ? `?${qs}` : ""}` });
  });

  /** Same preview as an HTML page (photos served by this local API). `?items=a,b&domain=…` */
  app.get("/api/sessions/:id/preview.html", async (c) => {
    const id = c.req.param("id");
    const items = c.req.query("items");
    const preview = await previewFor(id, { itemIds: items ? items.split(",").map((s) => s.trim()).filter(Boolean) : undefined, domain: c.req.query("domain") });
    const html = renderPreviewHtml(preview, { photoSrc: (p) => (p.exists ? frameUrl(id, p.filename) : null), imgSrc: "'self'" });
    return c.html(html);
  });

  app.post("/api/sessions/:id/items/merge", async (c) => {
    const { itemIds } = MergeSchema.parse(await jsonBody(c));
    let mergedId = "";
    const session = await store.update(c.req.param("id"), (s) => void (mergedId = mergeItems(s, itemIds[0], itemIds[1]).id));
    return c.json({ session: serialize(session), itemId: mergedId });
  });

  app.post("/api/sessions/:id/items/:itemId/split", async (c) => {
    const at = SplitSchema.parse(await jsonBody(c));
    let ids: string[] = [];
    const session = await store.update(c.req.param("id"), (s) => void (ids = splitItem(s, c.req.param("itemId"), at).map((i) => i.id)));
    return c.json({ session: serialize(session), itemIds: ids });
  });

  app.post("/api/sessions/:id/export", async (c) => {
    const id = c.req.param("id");
    const req = ExportRequestSchema.parse(await jsonBody(c));
    const adapter = new ExportAdapter({ outDir: opts.exportDir });
    const outcome = await runLister(store, id, adapter, { itemIds: req.itemIds, keepStatus: req.keepStatus, log });
    return c.json({ session: serialize(outcome.session), results: outcome.results, outDir: path.join(adapter.outDir, id) });
  });

  app.post("/api/sessions/:id/list", async (c) => {
    const id = c.req.param("id");
    const req = ListRequestSchema.parse(await jsonBody(c));
    // Gate before doing anything (also re-checked inside runLister and the adapter itself).
    const current = await store.get(id);
    selectApprovedItems(current, req.itemIds);
    if (req.mode !== "dry-run" && [...jobs.values()].some((j) => j.status === "running")) {
      throw new AppError("A browser listing job is already running (the browser profile can only be used once at a time)", 409, "busy");
    }
    const controller = new ListingRunController({ sessionId: id, mode: req.mode });
    // Default to the session's chosen domain (then $VINTED_DOMAIN inside the lister).
    const adapter = makeLister(req.mode, req.domain || current.locale?.domain, { controller });
    if (req.mode === "dry-run") {
      const outcome = await runLister(store, id, adapter, { itemIds: req.itemIds, log });
      return c.json({ session: serialize(outcome.session), results: outcome.results });
    }
    const job: ListJob = { id: shortId("job-"), sessionId: id, mode: req.mode, status: "running", startedAt: nowIso(), finishedAt: null, log: [], results: [], error: null };
    jobs.set(job.id, job);
    activeRun = { controller, jobId: job.id };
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
        if (controller.status().state !== "stopped" && controller.status().state !== "done") controller.finish("stopped", `Failed: ${job.error}`);
      })
      .finally(() => {
        job.finishedAt = nowIso();
        job.pacing = controller.status();
      });
    return c.json({ job: { ...job, pacing: controller.status() } }, 202);
  });

  app.get("/api/jobs/:jobId", (c) => {
    const job = jobs.get(c.req.param("jobId"));
    if (!job) throw new AppError("Job not found", 404, "not_found");
    const live = activeRun?.jobId === job.id ? activeRun.controller.status() : job.pacing;
    return c.json({ job: { ...job, ...(live ? { pacing: live } : {}) } });
  });

  /* ---------- Safe pacing: live status, stop, hand-offs ---------- */

  /** Pacing status of the active (or last) browser run; when idle: today's count vs. the caps. */
  app.get("/api/listing/status", async (c) => {
    const status = await pacingStatus();
    const running = isRunning();
    return c.json({
      status,
      jobId: activeRun?.jobId ?? null,
      running,
      awaitingDecisionFor: running ? activeRun!.controller.awaitingDecisionFor : null,
      waitingForHandover: running ? activeRun!.controller.waitingForHandover : false,
    });
  });

  /** Stop the run: interrupts any wait at once; queue state is preserved (nothing in flight is re-listed). */
  app.post("/api/listing/stop", (c) => {
    const ctl = runningController();
    ctl.stop("Stopped from the review UI");
    return c.json({ status: ctl.status() });
  });

  /** The user handled the CAPTCHA / verification / login in the browser: continue (detection re-checks first). */
  app.post("/api/listing/resume", (c) => {
    const ctl = runningController();
    if (!ctl.resume()) throw new AppError("The run is not waiting for a handover", 409, "not_waiting");
    return c.json({ status: ctl.status() });
  });

  /** Decide about the filled listing awaiting confirmation: approve (tool clicks Upload), clicked, skip, stop. */
  app.post("/api/listing/decision", async (c) => {
    const req = ListDecisionSchema.parse(await jsonBody(c));
    const ctl = runningController();
    if (!ctl.decide(req.itemId, req.decision)) throw new AppError(`Item ${req.itemId} is not awaiting confirmation`, 409, "not_waiting");
    return c.json({ status: ctl.status() });
  });

  app.get("/api/pacing/config", async (c) =>
    c.json({
      config: await loadPacingConfig(store.dataDir),
      stored: await readPacingConfigFile(pacingConfigPath(store.dataDir)),
      defaults: DEFAULT_PACING_CONFIG,
      limits: PACING_LIMITS,
      file: pacingConfigPath(store.dataDir),
    }),
  );

  /** Save pacing settings (merged over the stored file unless `replace`). Applies to the next run. */
  app.put("/api/pacing/config", async (c) => {
    const req = PacingConfigPutSchema.parse(await jsonBody(c));
    const config = await savePacingConfig(store.dataDir, req.config, { replace: req.replace });
    return c.json({ config, defaults: DEFAULT_PACING_CONFIG, limits: PACING_LIMITS, file: pacingConfigPath(store.dataDir) });
  });

  app.get("/api/sessions/:id/queue", async (c) => {
    const id = c.req.param("id");
    await store.get(id);
    // Entries left in flight by a crashed / killed run become "uncertain" (resolvable) as soon as no run is active.
    const { queue, recovered } = await loadQueueForReview(store, id);
    return c.json({ queue: queue.snapshot(), recovered });
  });

  /** Resolve a queue entry (typically `uncertain`): `listed` marks the item listed, `not-listed` re-queues it. */
  app.post("/api/sessions/:id/queue/:itemId/resolve", async (c) => {
    const id = c.req.param("id");
    const itemId = c.req.param("itemId");
    const req = QueueResolveSchema.parse(await jsonBody(c));
    const session = await store.get(id);
    if (!session.items.some((i) => i.id === itemId)) throw new AppError(`Item not found: ${itemId}`, 404, "not_found");
    // Never edit a queue that a running job (here or in a CLI) holds in memory.
    const lock = await acquireListingLock(store.dataDir, id);
    try {
      const queue = await ListingQueue.load(store, id);
      await queue.recover(); // we hold the lock: anything still in flight is from a dead run
      const entry = await queue.resolve(itemId, req.resolution);
      const next = await store.update(id, (s) => {
        const it = s.items.find((i) => i.id === itemId)!;
        if (req.resolution === "listed" && it.status === "approved") {
          it.status = "listed";
          it.updatedAt = nowIso();
        }
        s.logs.push({ at: nowIso(), level: "info", event: "queue:resolve", message: `Queue: ${itemId} marked ${req.resolution} by the user`, itemId });
      });
      return c.json({ entry, queue: queue.snapshot(), session: serialize(next) });
    } finally {
      await lock.release();
    }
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
