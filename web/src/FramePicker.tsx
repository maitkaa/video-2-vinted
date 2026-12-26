import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ApiSession, type FramePickerView, type PickerCandidate } from "./api";
import { PICKER_SHORTCUTS, resolvePickerKey } from "./keyboard";

interface Props {
  sessionId: string;
  itemId: string;
  title: string;
  onClose: () => void;
  onSession: (s: ApiSession) => void;
  onError: (message: string) => void;
}

/**
 * Side-by-side frame picker: every candidate frame of an item, original vs auto-processed, with a sharpness badge
 * (score + rank), label-crop marker and selection state. "Keep" is disabled at the photo cap (the API refuses with
 * 422 `photo_cap` anyway). Frames are only selected / deselected / reordered — files are never deleted.
 */
export function FramePicker({ sessionId, itemId, title, onClose, onSession, onError }: Props) {
  const [view, setView] = useState<FramePickerView | null>(null);
  const [cursor, setCursor] = useState(0);
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setView((await api.picker(sessionId, itemId)).picker);
    } catch (err) {
      onError((err as Error).message);
      onClose();
    }
  }, [sessionId, itemId, onClose, onError]);

  useEffect(() => {
    void load();
    dialog.current?.focus();
  }, [load]);

  const run = useCallback(
    async (fn: () => Promise<{ session: ApiSession; picker?: FramePickerView }>) => {
      setBusy(true);
      try {
        const r = await fn();
        onSession(r.session);
        if (r.picker) setView(r.picker);
        else await load();
      } catch (err) {
        onError((err as Error).message); // e.g. 422 photo_cap — shown as the server worded it
      } finally {
        setBusy(false);
      }
    },
    [load, onError, onSession],
  );

  const toggle = useCallback(
    (c: PickerCandidate) => {
      if (!view || view.locked) return;
      if (!c.selected && !c.canSelect) {
        onError(`Max ${view.cap} photos per item reached — drop another photo first`);
        return;
      }
      const ids = view.candidates.filter((x) => (x.id === c.id ? !x.selected : x.selected)).map((x) => x.id);
      void run(() => api.selectFrames(sessionId, itemId, { frameIds: ids }));
    },
    [view, run, sessionId, itemId, onError],
  );

  const variant = useCallback(
    (c: PickerCandidate, to?: "original" | "processed") => {
      if (!view || view.locked || !c.processedFilename) return;
      const next = to ?? (c.activeVariant === "processed" ? "original" : "processed");
      if (next === c.activeVariant) return;
      void run(() => api.patchItem(sessionId, itemId, { frameVariants: [{ id: c.id, variant: next }] }));
    },
    [view, run, sessionId, itemId],
  );

  const move = useCallback(
    (c: PickerCandidate, delta: number) => {
      if (!view || view.locked) return;
      setCursor((i) => Math.max(0, Math.min(view.candidates.length - 1, i + delta)));
      void run(() => api.patchItem(sessionId, itemId, { moveFrame: { id: c.id, delta } }));
    },
    [view, run, sessionId, itemId],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = resolvePickerKey(e);
      if (!action || !view) return;
      e.preventDefault();
      e.stopPropagation();
      const current = view.candidates[cursor];
      if (action === "close") return onClose();
      if (action === "cursorPrev") return setCursor((i) => Math.max(0, i - 1));
      if (action === "cursorNext") return setCursor((i) => Math.min(view.candidates.length - 1, i + 1));
      if (busy || !current) return;
      if (action === "toggle") toggle(current);
      else if (action === "variant") variant(current);
      else if (action === "moveLeft") move(current, -1);
      else if (action === "moveRight") move(current, 1);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [view, cursor, busy, toggle, variant, move, onClose]);

  useEffect(() => {
    document.getElementById(`pick-${view?.candidates[cursor]?.id}`)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [cursor, view]);

  return (
    <div className="overlay" role="dialog" aria-modal="true" aria-label={`Frame picker: ${title}`} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="picker" ref={dialog} tabIndex={-1}>
        <header className="picker-head">
          <div>
            <h2>🖼 Pick photos — {title}</h2>
            {view && (
              <p className={`photo-count${view.overCap ? " over" : ""}`}>
                📷 {view.selectedCount}/{view.cap} photos selected
                {view.atCap && !view.overCap && " — max reached, drop one to keep another"}
                {view.overCap && ` — over the max; drop ${view.selectedCount - view.cap} to approve`}
                {view.locked && " · locked (listed/exported)"}
              </p>
            )}
          </div>
          <button className="btn ghost small" onClick={onClose} aria-label="Close picker">
            ✕ Esc
          </button>
        </header>
        <p className="hints">
          {PICKER_SHORTCUTS.map((s) => (
            <span key={s.action}>
              {s.keys.map((k) => (
                <kbd key={k}>{k}</kbd>
              ))}{" "}
              {s.action.split(" (")[0]}
            </span>
          ))}
        </p>
        {!view && <p className="empty">Loading frames…</p>}
        <div className="pick-grid">
          {view?.candidates.map((c, i) => (
            <figure
              key={c.id}
              id={`pick-${c.id}`}
              className={`pick${c.selected ? " selected" : ""}${i === cursor ? " cursor" : ""}${c.isLabelCrop ? " label" : ""}`}
              onClick={() => setCursor(i)}
            >
              <div className={`variants${c.processedFilename ? " two" : ""}`}>
                <button
                  type="button"
                  className={`variant-img${c.activeVariant === "original" ? " active" : ""}`}
                  disabled={busy || view.locked || !c.processedFilename}
                  onClick={() => variant(c, "original")}
                  title={c.processedFilename ? "Use the original frame" : "Original frame (no processed variant)"}
                >
                  <img src={api.frameUrl(sessionId, c.originalFilename)} alt={`Original frame at ${c.timestampSec}s`} loading="lazy" />
                  <span className="cap">{c.processedFilename ? "original" : c.isLabelCrop ? "label crop" : "frame"}</span>
                </button>
                {c.processedFilename && (
                  <button
                    type="button"
                    className={`variant-img${c.activeVariant === "processed" ? " active" : ""}`}
                    disabled={busy || view.locked}
                    onClick={() => variant(c, "processed")}
                    title={`Use the auto-processed variant\n\n${c.processingNotes.join("\n")}`}
                  >
                    <img src={api.frameUrl(sessionId, c.processedFilename)} alt={`Processed frame at ${c.timestampSec}s`} loading="lazy" />
                    <span className="cap">✨ processed</span>
                  </button>
                )}
              </div>
              <figcaption>
                <div className="badges">
                  <span className={`sharp-badge${c.isSharpest ? " best" : c.sharpnessRelative < 0.5 ? " soft" : ""}`} title={`Sharpness (Laplacian variance) ${Math.round(c.sharpness)} · ${Math.round(c.sharpnessRelative * 100)}% of the sharpest ${c.isLabelCrop ? "label crop" : "frame"}`}>
                    ◆ {Math.round(c.sharpness)} · {c.sharpnessLabel}
                  </span>
                  {c.isLabelCrop && <span className="badge label-badge" title="Zoomed label/tag crop: sent to the AI for brand/size OCR. Not a listing photo unless you keep it.">🏷 label crop</span>}
                  {c.selected && <span className="badge st-approved">✓ photo {c.photoNumber}</span>}
                  <span className="muted">{c.timestampSec.toFixed(2)}s</span>
                </div>
                <div className="pick-actions">
                  <button className="icon" disabled={busy || view.locked || i === 0} onClick={() => move(c, -1)} title="Earlier in photo order (⇧←)">
                    ◀
                  </button>
                  <button
                    className={`icon toggle ${c.selected ? "on" : ""}`}
                    disabled={busy || view.locked || (!c.selected && !c.canSelect)}
                    onClick={() => toggle(c)}
                    title={!c.selected && !c.canSelect ? `Max ${view.cap} photos per item reached — drop another photo first` : c.selected ? "Drop (Space)" : "Keep (Space)"}
                  >
                    {c.selected ? "✓ keep" : c.isLabelCrop ? "+ photo" : "✗ drop"}
                  </button>
                  <button className="icon" disabled={busy || view.locked || i === view.candidates.length - 1} onClick={() => move(c, 1)} title="Later in photo order (⇧→)">
                    ▶
                  </button>
                </div>
              </figcaption>
            </figure>
          ))}
        </div>
      </div>
    </div>
  );
}
