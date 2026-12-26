import { useEffect, useMemo, useState } from "react";
import { CONDITION_LABELS, VINTED_CONDITIONS, VINTED_LIMITS, api, type ApiItem, type ApiSession, type Condition, type Frame, type TaxonomyCatalog, type TaxonomyMatch } from "./api";

/** Shows how a saved field value maps onto the built-in Vinted taxonomy (localized label + confidence). */
function TaxChip({ m }: { m: TaxonomyMatch | undefined }) {
  if (!m || m.status === "empty") return null;
  if (m.status === "unmapped") {
    return (
      <small className="tax unmapped" title={`${m.note ?? ""}${m.alternatives?.length ? `\nClosest: ${m.alternatives.map((a) => a.label).join(" · ")}` : ""}`}>
        ⚠ not in built-in taxonomy — kept as typed, check in Vinted
      </small>
    );
  }
  const tip = [`Built-in taxonomy key: ${m.key} (internal slug, not a Vinted id)`, `Match: ${m.method}, ${Math.round(m.confidence * 100)}%`, m.note, m.alternatives?.length ? `Also possible: ${m.alternatives.map((a) => a.label).join(" · ")}` : null]
    .filter(Boolean)
    .join("\n");
  return (
    <small className={`tax ${m.needsReview ? "review" : "ok"}`} title={tip}>
      {m.needsReview ? "≈" : "✓"} {m.label} <span className="muted">{Math.round(m.confidence * 100)}%</span>
    </small>
  );
}

function processingTitle(f: Frame): string {
  const notes = f.processing?.notes ?? [];
  if (f.role === "label") return "Zoomed label/tag crop: sent to the AI to read brand, size and materials. Not a listing photo unless you keep it.";
  return notes.length ? notes.join("\n") : "No processing recorded";
}

interface Props {
  sessionId: string;
  item: ApiItem;
  next: ApiItem | null;
  /** Max photos per item (session `photoCap`). */
  photoCap: number;
  /** Built-in taxonomy in the session's label language (localized categories / conditions). */
  catalog: TaxonomyCatalog | null;
  onSession: (s: ApiSession) => void;
  onError: (message: string) => void;
  /** Keyboard triage: this card is the current item. */
  focused?: boolean;
  /** Clicking a card makes it the current item. */
  onFocus?: (itemId: string) => void;
  /** Reports unsaved form edits (keyboard approve refuses to skip them). */
  onDirtyChange?: (itemId: string, dirty: boolean) => void;
  /** Open the side-by-side frame picker. */
  onPick?: (itemId: string) => void;
}

interface FormState {
  title: string;
  description: string;
  brand: string;
  category: string;
  size: string;
  condition: Condition;
  colors: string;
  materials: string;
  flaws: string;
  min: string;
  recommended: string;
  max: string;
  currency: string;
  priceReasoning: string;
}

function toForm(item: ApiItem): FormState {
  const l = item.listing;
  return {
    title: l?.title ?? "",
    description: l?.description ?? "",
    brand: l?.brand ?? "",
    category: l?.category ?? "",
    size: l?.size ?? "",
    condition: l?.condition ?? "good",
    colors: l?.colors.join(", ") ?? "",
    materials: l?.materials.join(", ") ?? "",
    flaws: l?.flaws.join("\n") ?? "",
    min: l ? String(l.proposedPrice.min) : "",
    recommended: l ? String(l.proposedPrice.recommended) : "",
    max: l ? String(l.proposedPrice.max) : "",
    currency: l?.proposedPrice.currency ?? "EUR",
    priceReasoning: l?.priceReasoning ?? "",
  };
}

const splitList = (v: string, sep: RegExp) => v.split(sep).map((s) => s.trim()).filter(Boolean);
const orNull = (v: string) => (v.trim() ? v.trim() : null);

function toFields(f: FormState) {
  return {
    title: f.title,
    description: f.description,
    brand: orNull(f.brand),
    category: orNull(f.category),
    size: orNull(f.size),
    condition: f.condition,
    colors: splitList(f.colors, /,/),
    materials: splitList(f.materials, /,/),
    flaws: splitList(f.flaws, /\n/),
    proposedPrice: { min: Number(f.min) || 0, recommended: Number(f.recommended) || 0, max: Number(f.max) || 0, currency: f.currency.toUpperCase() || "EUR" },
    priceReasoning: f.priceReasoning,
  };
}

function fmtTime(sec: number) {
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(1).padStart(4, "0");
  return `${m}:${s}`;
}

export function ItemCard({ sessionId, item, next, photoCap, catalog, onSession, onError, focused = false, onFocus, onDirtyChange, onPick }: Props) {
  const [form, setForm] = useState<FormState>(() => toForm(item));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);

  // Re-sync the form whenever the server copy changes (and the user has no unsaved edits).
  useEffect(() => {
    if (!dirty) setForm(toForm(item));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.updatedAt]);

  useEffect(() => {
    onDirtyChange?.(item.id, dirty);
  }, [dirty, item.id, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(item.id, false), [item.id, onDirtyChange]);

  const frames = useMemo(() => [...item.frames].sort((a, b) => a.order - b.order), [item.frames]);
  const byTime = useMemo(() => [...item.frames].sort((a, b) => a.timestampSec - b.timestampSec), [item.frames]);
  const maxSharp = Math.max(1, ...item.frames.map((f) => f.sharpness));
  const labelInfo = item.listing?.labelInfo ?? item.draft?.labelInfo ?? null;
  const locked = item.status === "listed" || item.status === "exported";
  const selectedCount = item.frames.filter((f) => f.selected).length;
  const atCap = selectedCount >= photoCap;

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) => {
    setForm((f) => ({ ...f, [key]: value }));
    setDirty(true);
  };

  async function call(fn: () => Promise<{ session: ApiSession }>, keepDirty = false) {
    setBusy(true);
    try {
      const r = await fn();
      if (!keepDirty) setDirty(false);
      onSession(r.session);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const patch = (body: Record<string, unknown>, keepDirty = false) => call(() => api.patchItem(sessionId, item.id, body), keepDirty);
  const withFields = (extra: Record<string, unknown>) => (dirty ? { fields: toFields(form), ...extra } : extra);

  const tax = item.taxonomy;
  const conditionLabel = (c: Condition) => catalog?.conditions.find((x) => x.key === c)?.label ?? CONDITION_LABELS[c];
  const comps = item.priceComps ?? null;
  const userPrice = item.edits.proposedPrice !== undefined;
  const applyComps = () => {
    if (!comps) return;
    setForm((f) => ({ ...f, min: String(comps.min), recommended: String(comps.recommended), max: String(comps.max), currency: comps.currency }));
    setDirty(true);
  };
  const price = Number(form.recommended);
  const priceOrdered = Number(form.min) <= price && price <= Number(form.max);

  return (
    <article id={`item-${item.id}`} className={`card status-${item.status}${focused ? " focused" : ""}`} onClickCapture={() => onFocus?.(item.id)} aria-current={focused ? "true" : undefined}>
      <header className="card-head">
        <div className="card-title">
          <span className="idx">#{item.index + 1}</span>
          <span className={`badge st-${item.status}`}>{item.status}</span>
          <span className="muted">
            {fmtTime(item.startSec)}–{fmtTime(item.endSec)}
          </span>
          {item.draft && (
            <span className="muted" title={item.aiProvider ?? ""}>
              · AI confidence {Math.round(item.draft.confidence * 100)}%
            </span>
          )}
          {dirty && <span className="badge unsaved">unsaved</span>}
        </div>
        <div className="card-tools">
          {onPick && (
            <button className="btn ghost small" disabled={busy} onClick={() => onPick(item.id)} title="Side-by-side frame picker: original vs processed, sharpness ranking, keep/drop (P)">
              🖼 Pick frames
            </button>
          )}
          <button
            className="btn ghost small"
            disabled={busy || locked}
            onClick={() => {
              if (item.status === "approved" && !confirm("Re-extracting replaces this item's photos and sends it back to pending. Continue?")) return;
              void call(() => api.reextract(sessionId, { itemIds: [item.id] }));
            }}
            title="Re-pick and re-process this item's photos (crop / straighten / normalize / label crops) using the session's options. Draft and edits are kept."
          >
            ⟳ Re-extract photos
          </button>
          <button
            className="btn ghost small"
            disabled={busy || !next || locked || next.status === "listed" || next.status === "exported"}
            onClick={() => next && call(() => api.merge(sessionId, [item.id, next.id]))}
            title="Merge this item with the next one (same physical item detected twice)"
          >
            ⤓ Merge with next
          </button>
        </div>
      </header>

      {item.error && <p className="error-line">⚠ {item.error}</p>}
      {item.listingError && <p className="error-line">⚠ {item.listingError}</p>}

      {labelInfo && (
        <p className="label-info" title="Read from zoomed label/tag crops">
          🏷 <strong>Label:</strong> {[labelInfo.brand, labelInfo.size && `size ${labelInfo.size}`, labelInfo.materials.join(", ") || null, labelInfo.barcode && `barcode ${labelInfo.barcode}`].filter(Boolean).join(" · ")}
          {labelInfo.text && <span className="muted"> · “{labelInfo.text}”</span>}
        </p>
      )}

      <p className={`photo-count${selectedCount > photoCap ? " over" : ""}`} title="Max photos per item: selected photos are what gets exported / uploaded to Vinted">
        📷 {selectedCount}/{photoCap} photos selected
        {selectedCount > photoCap && ` — over the max; only the first ${photoCap} are exported/listed. Drop ${selectedCount - photoCap} to approve.`}
        {selectedCount === photoCap && " (max reached — drop one to pick another)"}
      </p>

      <div className="card-body">
        <div className="photos">
          {frames.map((f, i) => {
            const timeIndex = byTime.indexOf(f);
            return (
              <figure key={f.id} className={`photo${f.role === "label" ? " label" : f.selected ? "" : " dropped"}`}>
                <img src={api.frameUrl(sessionId, f.filename)} alt={`${f.role === "label" ? "Label crop" : "Frame"} at ${f.timestampSec}s`} loading="lazy" title={processingTitle(f)} />
                {f.role === "label" && <span className="role">🏷 label</span>}
                {f.role === "photo" && f.processedFilename && (
                  <button
                    className={`variant ${f.filename === f.processedFilename ? "on" : ""}`}
                    disabled={busy || locked}
                    title={`${f.filename === f.processedFilename ? "Showing the auto-processed photo; click to use the original" : "Showing the original; click to use the auto-processed photo"}\n\n${processingTitle(f)}`}
                    onClick={() => patch({ frameVariants: [{ id: f.id, variant: f.filename === f.processedFilename ? "original" : "processed" }] }, true)}
                  >
                    {f.filename === f.processedFilename ? "✨ processed" : "◻ original"}
                  </button>
                )}
                <span className="sharp" title="Sharpness (Laplacian variance)" style={{ ["--q" as string]: f.sharpness / maxSharp }}>
                  ◆ {Math.round(f.sharpness)}
                </span>
                {f.selected && <span className="order">{frames.filter((x) => x.selected).indexOf(f) + 1}</span>}
                <figcaption>
                  <button className="icon" disabled={busy || locked || i === 0} onClick={() => patch({ moveFrame: { id: f.id, delta: -1 } }, true)} title="Move left">
                    ◀
                  </button>
                  <button
                    className={`icon toggle ${f.selected ? "on" : ""}`}
                    disabled={busy || locked || (!f.selected && atCap)}
                    onClick={() => patch({ frames: [{ id: f.id, selected: !f.selected }] }, true)}
                    title={
                      !f.selected && atCap
                        ? `Max ${photoCap} photos per item reached — drop another photo first`
                        : f.role === "label"
                        ? f.selected
                          ? "Don't upload this label crop as a listing photo (it's still sent to the AI)"
                          : "Also upload this label crop as a listing photo"
                        : f.selected
                          ? "Drop this photo"
                          : "Keep this photo"
                    }
                  >
                    {f.role === "label" ? (f.selected ? "✓ photo" : "+ photo") : f.selected ? "✓ keep" : "✗ drop"}
                  </button>
                  <button className="icon" disabled={busy || locked || i === frames.length - 1} onClick={() => patch({ moveFrame: { id: f.id, delta: 1 } }, true)} title="Move right">
                    ▶
                  </button>
                  <button
                    className="icon"
                    disabled={busy || locked || timeIndex === 0}
                    onClick={() => call(() => api.split(sessionId, item.id, { atFrameIndex: timeIndex }))}
                    title={`Split: frames from ${f.timestampSec.toFixed(2)}s onwards become a new item`}
                  >
                    ✂
                  </button>
                </figcaption>
              </figure>
            );
          })}
        </div>

        <form
          className="draft"
          onSubmit={(e) => {
            e.preventDefault();
            void patch({ fields: toFields(form) });
          }}
        >
          <label className="wide">
            Title <small className="muted">{form.title.length}/{VINTED_LIMITS.titleMaxLength}</small>
            <input value={form.title} maxLength={VINTED_LIMITS.titleMaxLength} onChange={(e) => set("title", e.target.value)} disabled={locked} />
          </label>
          <label className="wide">
            Description <small className="muted">{form.description.length}/{VINTED_LIMITS.descriptionMaxLength}</small>
            <textarea rows={5} value={form.description} maxLength={VINTED_LIMITS.descriptionMaxLength} onChange={(e) => set("description", e.target.value)} disabled={locked} />
          </label>
          <label>
            Brand
            <input value={form.brand} onChange={(e) => set("brand", e.target.value)} disabled={locked} list="v2v-brands" />
            <TaxChip m={tax?.brand} />
          </label>
          <label>
            Size
            <input value={form.size} onChange={(e) => set("size", e.target.value)} disabled={locked} />
            <TaxChip m={tax?.size} />
          </label>
          <label className="wide">
            Category
            <input
              value={form.category}
              onChange={(e) => set("category", e.target.value)}
              placeholder={catalog?.categories.find((c) => c.key === "women/clothing/dresses")?.label ?? "Women > Clothing > Dresses"}
              disabled={locked}
              list="v2v-categories"
            />
            <TaxChip m={tax?.category} />
          </label>
          <label>
            Condition
            <select value={form.condition} onChange={(e) => set("condition", e.target.value as Condition)} disabled={locked}>
              {VINTED_CONDITIONS.map((c) => (
                <option key={c} value={c}>
                  {conditionLabel(c)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Colours <small className="muted">comma-separated</small>
            <input value={form.colors} onChange={(e) => set("colors", e.target.value)} disabled={locked} />
          </label>
          <label>
            Materials <small className="muted">comma-separated</small>
            <input value={form.materials} onChange={(e) => set("materials", e.target.value)} disabled={locked} />
          </label>
          <label>
            Flaws <small className="muted">one per line</small>
            <textarea rows={2} value={form.flaws} onChange={(e) => set("flaws", e.target.value)} disabled={locked} />
          </label>

          <fieldset className="price wide">
            <legend>Price</legend>
            <label>
              Min
              <input type="number" step="0.5" min="0" value={form.min} onChange={(e) => set("min", e.target.value)} disabled={locked} />
            </label>
            <label className="rec">
              Recommended
              <input type="number" step="0.5" min="0" value={form.recommended} onChange={(e) => set("recommended", e.target.value)} disabled={locked} />
            </label>
            <label>
              Max
              <input type="number" step="0.5" min="0" value={form.max} onChange={(e) => set("max", e.target.value)} disabled={locked} />
            </label>
            <label className="cur">
              Currency
              <input value={form.currency} maxLength={3} onChange={(e) => set("currency", e.target.value)} disabled={locked} />
            </label>
            {!priceOrdered && <p className="hint">Prices will be re-ordered so min ≤ recommended ≤ max on save.</p>}
            <div className="comps wide">
              <button
                type="button"
                className="btn ghost small"
                disabled={busy || !item.listing}
                title={item.listing ? "Suggest a price range from comparable items (offline reference table, or your external provider). Your price is not changed." : "Analyze or fill the form first"}
                onClick={() => void call(() => api.priceComps(sessionId, item.id), true)}
              >
                💡 Suggest price
              </button>
              {comps && (
                <>
                  <span className="suggestion" title={`${comps.reasoning}${comps.fallbackReason ? `\n\nOffline fallback: ${comps.fallbackReason}` : ""}`}>
                    {comps.min.toFixed(2)} – <strong>{comps.recommended.toFixed(2)}</strong> – {comps.max.toFixed(2)} {comps.currency}{" "}
                    <span className="muted">
                      · {comps.source === "offline" ? "offline reference (rough guidance)" : comps.source}
                      {comps.comps !== null ? ` · ${comps.comps} comps` : ""}
                      {comps.fallbackReason ? " · fallback" : ""}
                    </span>
                  </span>
                  <button
                    type="button"
                    className="btn ghost small"
                    disabled={busy || locked}
                    title={userPrice ? "You set this price yourself: applying replaces it in the form (nothing is saved until you click Save)" : "Copy into the price fields (nothing is saved until you click Save)"}
                    onClick={applyComps}
                  >
                    Apply{userPrice ? " (replaces your price)" : ""}
                  </button>
                </>
              )}
            </div>
            <label className="wide">
              Price reasoning
              <textarea rows={2} value={form.priceReasoning} onChange={(e) => set("priceReasoning", e.target.value)} disabled={locked} />
            </label>
          </fieldset>

          {tax && tax.review.length > 0 && !locked && (
            <p className="hint wide">Check in Vinted: {tax.review.join(", ")} (not mapped or low confidence in the built-in taxonomy)</p>
          )}
          {item.approvalProblems.length > 0 && item.status !== "approved" && !locked && (
            <p className="hint wide">Before approving: {item.approvalProblems.join(" · ")}</p>
          )}

          <div className="buttons wide">
            {locked ? (
              <button type="button" className="btn ghost" disabled={busy} onClick={() => patch({ status: "pending" })}>
                ↺ Back to pending
              </button>
            ) : (
              <>
                <button type="submit" className="btn ghost" disabled={busy || !dirty}>
                  Save
                </button>
                <button type="button" className="btn danger" disabled={busy || item.status === "rejected"} onClick={() => patch(withFields({ status: "rejected" }))}>
                  ✕ Reject
                </button>
                {item.status !== "pending" && (
                  <button type="button" className="btn ghost" disabled={busy} onClick={() => patch(withFields({ status: "pending" }))}>
                    ↺ Pending
                  </button>
                )}
                <button
                  type="button"
                  className="btn success"
                  disabled={busy || (item.status === "approved" && !dirty)}
                  onClick={() => patch(withFields({ status: "approved" }))}
                >
                  ✓ Approve
                </button>
              </>
            )}
          </div>
        </form>
      </div>
    </article>
  );
}
