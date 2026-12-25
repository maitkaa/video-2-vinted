import { useState, type FormEvent } from "react";
import { LISTING_LANGUAGES, api, type ApiSession, type BatchView, type Health } from "./api";

/** Mirrors SUPPORTED_DOMAINS in src/types/locale.ts. */
const DOMAINS = ["vinted.lt", "vinted.ee", "vinted.de", "vinted.fr", "vinted.co.uk", "vinted.it", "vinted.es", "vinted.pl", "vinted.com"];
import { DEFAULT_UI_OPTIONS, ExtractOptionsFields, type UiExtractOptions } from "./ExtractOptionsFields";

interface Props {
  health: Health;
  onDone: (session: ApiSession, message: string) => void;
  /** Several videos were submitted as a batch (processed in the background). */
  onBatch: (view: BatchView) => void;
  onError: (message: string) => void;
}

export function IngestForm({ health, onDone, onBatch, onError }: Props) {
  const [source, setSource] = useState<"upload" | "path">("upload");
  const [files, setFiles] = useState<File[]>([]);
  const [localPaths, setLocalPaths] = useState("");
  const [name, setName] = useState("");
  const [analyze, setAnalyze] = useState(true);
  const [provider, setProvider] = useState(health.defaultProvider);
  const [language, setLanguage] = useState("");
  const [currency, setCurrency] = useState("");
  const [domain, setDomain] = useState("");
  const [options, setOptions] = useState<UiExtractOptions>(DEFAULT_UI_OPTIONS);
  const [busy, setBusy] = useState(false);

  const paths = localPaths.split(/\r?\n/).map((p) => p.trim()).filter(Boolean);
  const count = source === "upload" ? files.length : paths.length;

  async function submit(e: FormEvent) {
    e.preventDefault();
    const hints = {
      ...(language && { language }),
      ...(currency && { currency: currency.toUpperCase() }),
      // Only an explicit choice is stored on the session; otherwise the server default ($VINTED_DOMAIN) applies.
      ...(domain && { domain: `https://www.${domain}` }),
    };
    setBusy(true);
    try {
      if (count === 0) throw new Error(source === "upload" ? "Choose one or more video files first" : "Enter at least one local video path");
      if (count > 1) {
        let view: BatchView;
        if (source === "upload") {
          const form = new FormData();
          for (const f of files) form.append("video", f);
          form.set("options", JSON.stringify(options));
          form.set("hints", JSON.stringify(hints));
          form.set("analyze", String(analyze));
          form.set("provider", provider);
          if (name) form.set("name", name);
          view = await api.ingestBatch(form);
        } else {
          view = await api.ingestBatch({ paths, name: name || undefined, options, hints, analyze, provider });
        }
        onBatch(view);
        return;
      }
      let res;
      if (source === "upload") {
        const form = new FormData();
        form.set("video", files[0]!);
        form.set("options", JSON.stringify(options));
        form.set("hints", JSON.stringify(hints));
        form.set("analyze", String(analyze));
        form.set("provider", provider);
        if (name) form.set("name", name);
        res = await api.ingest(form);
      } else {
        res = await api.ingest({ path: paths[0], name: name || undefined, options, hints, analyze, provider });
      }
      const a = res.analysis;
      onDone(res.session, `Detected ${res.session.items.length} item(s)${a ? `, analyzed ${a.analyzed}${a.failed.length ? ` (${a.failed.length} failed)` : ""}` : ""}`);
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="panel ingest" onSubmit={submit}>
      <h2>Ingest video(s)</h2>
      <p className="muted">
        One continuous video per batch of items: place an item on the table, hold still ~2 s, swap to the next. Select several videos to ingest them as a
        batch (one session per video).
      </p>
      <div className="seg">
        <button type="button" className={source === "upload" ? "active" : ""} onClick={() => setSource("upload")}>
          Upload files
        </button>
        <button type="button" className={source === "path" ? "active" : ""} onClick={() => setSource("path")}>
          Local paths
        </button>
      </div>
      <div className="grid">
        {source === "upload" ? (
          <label className="wide">
            Video file(s)
            <input type="file" accept="video/*" multiple onChange={(e) => setFiles(Array.from(e.target.files ?? []))} />
            {files.length > 1 && <small className="muted">{files.length} videos → batch</small>}
          </label>
        ) : (
          <label className="wide">
            Local path(s) on this machine, one per line
            <textarea rows={Math.min(6, Math.max(2, paths.length + 1))} value={localPaths} onChange={(e) => setLocalPaths(e.target.value)} placeholder="/home/me/Videos/haul.mp4" />
            {paths.length > 1 && <small className="muted">{paths.length} videos → batch</small>}
          </label>
        )}
        <label>
          {count > 1 ? "Batch name" : "Session name"}
          <input value={name} onChange={(e) => setName(e.target.value)} placeholder="optional" />
        </label>
        <label>
          Provider
          <select value={provider} onChange={(e) => setProvider(e.target.value)}>
            {health.providers.map((p) => (
              <option key={p.name} value={p.name} disabled={!p.configured}>
                {p.name}
                {p.configured ? "" : " (no key)"}
              </option>
            ))}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={analyze} onChange={(e) => setAnalyze(e.target.checked)} /> Analyze right away
        </label>
        <label>
          Vinted domain
          <select value={domain} onChange={(e) => setDomain(e.target.value)}>
            <option value="">{health.defaultLocale.domain.replace(/^https:\/\/www\./, "")} (default)</option>
            {DOMAINS.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </label>
        <label>
          Listing language
          <select value={language} onChange={(e) => setLanguage(e.target.value)}>
            <option value="">auto from domain</option>
            {LISTING_LANGUAGES.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
          </select>
        </label>
        <label>
          Currency
          <input value={currency} onChange={(e) => setCurrency(e.target.value)} placeholder="auto from domain" />
        </label>
      </div>
      <details>
        <summary>Extraction &amp; photo processing options</summary>
        <ExtractOptionsFields value={options} onChange={setOptions} />
      </details>
      <div className="row-end">
        <button className="btn primary" disabled={busy}>
          {busy ? (count > 1 ? "Uploading…" : "Processing video…") : count > 1 ? `Extract items from ${count} videos` : "Extract items"}
        </button>
      </div>
    </form>
  );
}
