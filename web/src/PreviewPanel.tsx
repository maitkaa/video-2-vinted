import { useEffect, useRef } from "react";
import type { ApiPreview } from "./api";

const HOW: Record<string, string> = { upload: "upload", type: "typed", pick: "dropdown", manual: "you, by hand" };

/** Visual dry-run preview: what would be filled into the Vinted form for each approved item. Nothing is sent anywhere. */
export function PreviewPanel({ preview, htmlUrl, onClose }: { preview: ApiPreview; htmlUrl: string; onClose: () => void }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => ref.current?.scrollIntoView({ block: "start", behavior: "smooth" }), [preview]);
  return (
    <section className="panel preview" aria-label="Dry-run preview" ref={ref}>
      <header className="picker-head">
        <div>
          <h2>👁 Dry-run preview · {preview.items.length} approved item(s)</h2>
          <p className="muted">
            {preview.disclaimer} Would fill <code>{preview.formUrl}</code> (not opened) · labels in {preview.language}.
          </p>
        </div>
        <div className="row-end">
          <a className="btn ghost small" href={htmlUrl} target="_blank" rel="noreferrer">
            Open as page ↗
          </a>
          <button className="btn ghost small" onClick={onClose} aria-label="Close preview">
            ✕
          </button>
        </div>
      </header>
      {preview.items.map((it) => (
        <article key={it.itemId} className="preview-item">
          <h3>
            #{it.index + 1} {it.title} <span className={`badge ${it.ready ? "st-approved" : "st-failed"}`}>{it.ready ? "ready to fill" : "has problems"}</span>
          </h3>
          <div className="preview-photos">
            {it.photos.map((p) => (
              <figure key={p.n}>
                {p.exists ? <img src={p.url} alt={`Photo ${p.n}`} loading="lazy" /> : <div className="missing">missing</div>}
                <figcaption>{p.n}</figcaption>
              </figure>
            ))}
          </div>
          <table className="preview-fields">
            <tbody>
              {it.fields.map((f) => (
                <tr key={f.field} className={f.needsReview ? "review" : ""}>
                  <th>{f.label}</th>
                  <td className="value">
                    {f.value ?? <em>—</em>}
                    {f.note && <small className="muted"> · {f.note}</small>}
                  </td>
                  <td className="muted">{HOW[f.how] ?? f.how}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {it.warnings.length > 0 && (
            <ul className="notes">
              {it.warnings.map((w) => (
                <li key={w}>⚠ {w}</li>
              ))}
            </ul>
          )}
          <details>
            <summary className="muted">You still do by hand ({it.manualSteps.length})</summary>
            <ul className="notes">
              {it.manualSteps.map((m) => (
                <li key={m}>{m}</li>
              ))}
            </ul>
          </details>
        </article>
      ))}
    </section>
  );
}
