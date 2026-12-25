import { useState } from "react";
import { ApiError, api, type ApiSession, type ReextractResult } from "./api";
import { ExtractOptionsFields, pickUiOptions, type UiExtractOptions } from "./ExtractOptionsFields";

interface Props {
  session: ApiSession;
  onDone: (r: ReextractResult) => void;
  onError: (message: string) => void;
  onClose: () => void;
}

interface Conflict {
  message: string;
  items: Array<{ id: string; index: number; status: string }>;
}

/** Re-run extraction for the whole session with changed options (review work is preserved; see README). */
export function ReextractPanel({ session, onDone, onError, onClose }: Props) {
  const [options, setOptions] = useState<UiExtractOptions>(() => pickUiOptions(session.options));
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState<Conflict | null>(null);

  async function go(force: boolean) {
    setBusy(true);
    try {
      const r = await api.reextract(session.id, { options, force });
      setConflict(null);
      onDone(r);
    } catch (err) {
      if (err instanceof ApiError && err.code === "reextract_conflict") {
        setConflict({ message: err.message, items: (err.details as Conflict["items"]) ?? [] });
      } else onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel reextract">
      <div className="feedback-head">
        <h2>Re-extract this session</h2>
        <button className="btn ghost small" onClick={onClose} aria-label="Close">
          ✕
        </button>
      </div>
      <p className="muted">
        Re-runs motion detection and photo processing on <code>{session.video.originalName}</code>. Approved, listed and exported items are kept
        exactly as they are. Other items matched by time keep their draft, edits and status; only their photos are replaced. Original frames are never
        modified; switch any photo back to its original in the item card.
      </p>
      <ExtractOptionsFields value={options} onChange={setOptions} />
      {conflict && (
        <div className="feedback error">
          <strong>{conflict.message}</strong>
          <ul className="notes">
            {conflict.items.map((i) => (
              <li key={i.id}>
                #{i.index + 1} <code>{i.id}</code> ({i.status})
              </li>
            ))}
          </ul>
          <button className="btn danger" disabled={busy} onClick={() => void go(true)}>
            Remove them and re-extract anyway
          </button>
        </div>
      )}
      <div className="row-end">
        <button className="btn primary" disabled={busy} onClick={() => void go(false)}>
          {busy ? "Re-extracting…" : "⟳ Re-extract"}
        </button>
      </div>
    </section>
  );
}
