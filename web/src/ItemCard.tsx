import { useEffect, useMemo, useState } from "react";
import { CONDITION_LABELS, VINTED_CONDITIONS, VINTED_LIMITS, api, type ApiItem, type ApiSession, type Condition } from "./api";

interface Props {
  sessionId: string;
  item: ApiItem;
  next: ApiItem | null;
  onSession: (s: ApiSession) => void;
  onError: (message: string) => void;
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

export function ItemCard({ sessionId, item, next, onSession, onError }: Props) {
  const [form, setForm] = useState<FormState>(() => toForm(item));
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);

  // Re-sync the form whenever the server copy changes (and the user has no unsaved edits).
  useEffect(() => {
    if (!dirty) setForm(toForm(item));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item.updatedAt]);

  const frames = useMemo(() => [...item.frames].sort((a, b) => a.order - b.order), [item.frames]);
  const byTime = useMemo(() => [...item.frames].sort((a, b) => a.timestampSec - b.timestampSec), [item.frames]);
  const maxSharp = Math.max(1, ...item.frames.map((f) => f.sharpness));
  const locked = item.status === "listed" || item.status === "exported";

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

  const price = Number(form.recommended);
  const priceOrdered = Number(form.min) <= price && price <= Number(form.max);

  return (
    <article className={`card status-${item.status}`}>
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

      <div className="card-body">
        <div className="photos">
          {frames.map((f, i) => {
            const timeIndex = byTime.indexOf(f);
            return (
              <figure key={f.id} className={f.selected ? "photo" : "photo dropped"}>
                <img src={api.frameUrl(sessionId, f.filename)} alt={`Frame at ${f.timestampSec}s`} loading="lazy" />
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
                    disabled={busy || locked}
                    onClick={() => patch({ frames: [{ id: f.id, selected: !f.selected }] }, true)}
                    title={f.selected ? "Drop this photo" : "Keep this photo"}
                  >
                    {f.selected ? "✓ keep" : "✗ drop"}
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
            <input value={form.brand} onChange={(e) => set("brand", e.target.value)} disabled={locked} />
          </label>
          <label>
            Size
            <input value={form.size} onChange={(e) => set("size", e.target.value)} disabled={locked} />
          </label>
          <label className="wide">
            Category
            <input value={form.category} onChange={(e) => set("category", e.target.value)} placeholder="Women > Clothing > Dresses" disabled={locked} />
          </label>
          <label>
            Condition
            <select value={form.condition} onChange={(e) => set("condition", e.target.value as Condition)} disabled={locked}>
              {VINTED_CONDITIONS.map((c) => (
                <option key={c} value={c}>
                  {CONDITION_LABELS[c]}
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
            <label className="wide">
              Price reasoning
              <textarea rows={2} value={form.priceReasoning} onChange={(e) => set("priceReasoning", e.target.value)} disabled={locked} />
            </label>
          </fieldset>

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
