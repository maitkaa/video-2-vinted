import { z } from "zod";
import { ProviderHintsSchema, localeForDomain, type Item, type ProviderHints, type Session } from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { listingFrames, orderedFrames, photoCap } from "../store/operations.js";
import { errorMessage } from "../util/errors.js";
import { mapLimit, nowIso } from "../util/misc.js";
import type { VisionProvider } from "./types.js";

export const AnalyzeScopeSchema = z.enum(["unanalyzed", "pending", "all"]);
export type AnalyzeScope = z.infer<typeof AnalyzeScopeSchema>;

export const AnalyzeRequestSchema = z.object({
  provider: z.string().optional(),
  model: z.string().optional(),
  scope: AnalyzeScopeSchema.default("pending"),
  itemIds: z.array(z.string()).optional(),
  hints: ProviderHintsSchema.default({}),
  concurrency: z.number().int().min(1).max(8).default(2),
});
export type AnalyzeRequest = z.input<typeof AnalyzeRequestSchema>;

export interface AnalyzeOutcome {
  session: Session;
  analyzed: string[];
  failed: Array<{ itemId: string; error: string }>;
  skipped: string[];
}

/** Fill language/currency defaults from the Vinted domain when not given explicitly. */
export function resolveHints(hints: ProviderHints = {}): ProviderHints {
  const locale = localeForDomain(hints.domain ?? process.env.VINTED_DOMAIN);
  return {
    ...hints,
    language: hints.language ?? locale?.language ?? "en",
    currency: hints.currency ?? locale?.currency ?? "EUR",
  };
}

function inScope(item: Item, scope: AnalyzeScope): boolean {
  if (item.status === "listed" || item.status === "exported") return false;
  if (scope === "unanalyzed") return item.status === "pending" && !item.draft;
  if (scope === "pending") return item.status === "pending";
  return true;
}

/**
 * Run a vision provider over a session's items. Provider calls happen outside the store lock;
 * each result is written back as it arrives. Analyzing an approved item (scope "all") sends it back
 * to `pending` so a human re-reviews the new draft.
 */
export async function analyzeSession(
  store: WorkspaceStore,
  sessionId: string,
  provider: VisionProvider,
  request: AnalyzeRequest = {},
  onProgress?: (msg: string) => void,
): Promise<AnalyzeOutcome> {
  const req = AnalyzeRequestSchema.parse(request);
  const hints = resolveHints(req.hints);
  const session = await store.get(sessionId);
  const wanted = req.itemIds?.length ? new Set(req.itemIds) : null;
  const targets = session.items.filter((i) => (wanted ? wanted.has(i.id) && i.status !== "listed" && i.status !== "exported" : inScope(i, req.scope)));
  const skipped = session.items.filter((i) => !targets.includes(i)).map((i) => i.id);
  const analyzed: string[] = [];
  const failed: AnalyzeOutcome["failed"] = [];

  await mapLimit(targets, req.concurrency, async (item) => {
    // The listing photos (never more than the photo cap) ...
    const frames = listingFrames(item, photoCap(session)).filter((f) => f.role !== "label");
    // Label/tag crops always go along as OCR aids (after the photos), selected as listing photos or not.
    const labels = orderedFrames(item).filter((f) => f.role === "label");
    let update: (it: Item) => void;
    if (frames.length === 0) {
      failed.push({ itemId: item.id, error: "no selected frames" });
      update = (it) => void (it.error = "No selected frames to analyze");
    } else {
      try {
        const draft = await provider.analyze({
          images: [...frames, ...labels].map((f) => ({
            path: store.framePath(sessionId, f.filename),
            timestampSec: f.timestampSec,
            sharpness: f.sharpness,
            role: f.role,
          })),
          hints,
          itemKey: item.id,
          itemIndex: item.index,
        });
        analyzed.push(item.id);
        update = (it) => {
          it.draft = draft;
          it.aiProvider = `${provider.name}:${provider.model}`;
          it.analyzedAt = nowIso();
          it.error = null;
          if (it.status === "approved" || it.status === "rejected") it.status = "pending";
        };
        onProgress?.(`Analyzed item ${item.index + 1}: ${draft.title}`);
      } catch (err) {
        const msg = errorMessage(err);
        failed.push({ itemId: item.id, error: msg });
        update = (it) => void (it.error = msg);
        onProgress?.(`Item ${item.index + 1} failed: ${msg}`);
      }
    }
    await store.update(sessionId, (s) => {
      const it = s.items.find((x) => x.id === item.id);
      if (!it) return;
      update(it);
      it.updatedAt = nowIso();
    });
  });

  const final = await store.update(sessionId, (s) => {
    s.logs.push({
      at: nowIso(),
      level: failed.length ? "warn" : "info",
      event: "analyze",
      message: `${provider.name}:${provider.model} analyzed ${analyzed.length} item(s), ${failed.length} failed, ${skipped.length} skipped`,
    });
  });
  return { session: final, analyzed, failed, skipped };
}
