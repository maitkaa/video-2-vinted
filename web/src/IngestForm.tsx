import { useState, type FormEvent } from "react";
import { api, type ApiSession, type Health } from "./api";

interface Props {
  health: Health;
  onDone: (session: ApiSession, message: string) => void;
  onError: (message: string) => void;
}

export function IngestForm({ health, onDone, onError }: Props) {
  const [source, setSource] = useState<"upload" | "path">("upload");
  const [file, setFile] = useState<File | null>(null);
  const [localPath, setLocalPath] = useState("");
  const [name, setName] = useState("");
  const [analyze, setAnalyze] = useState(true);
  const [provider, setProvider] = useState(health.defaultProvider);
  const [language, setLanguage] = useState("");
  const [currency, setCurrency] = useState("");
  const [minStableSec, setMinStableSec] = useState(1.5);
  const [motionThreshold, setMotionThreshold] = useState(0.06);
  const [maxFrames, setMaxFrames] = useState(4);
  const [sampleFps, setSampleFps] = useState(4);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const options = { minStableSec, motionThreshold, maxFrames, sampleFps };
    const hints = {
      ...(language && { language }),
      ...(currency && { currency: currency.toUpperCase() }),
      domain: health.vintedDomain,
    };
    setBusy(true);
    try {
      let res;
      if (source === "upload") {
        if (!file) throw new Error("Choose a video file first");
        const form = new FormData();
        form.set("video", file);
        form.set("options", JSON.stringify(options));
        form.set("hints", JSON.stringify(hints));
        form.set("analyze", String(analyze));
        form.set("provider", provider);
        if (name) form.set("name", name);
        res = await api.ingest(form);
      } else {
        if (!localPath.trim()) throw new Error("Enter a local video path");
        res = await api.ingest({ path: localPath.trim(), name: name || undefined, options, hints, analyze, provider });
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
      <h2>Ingest a video</h2>
      <p className="muted">One continuous video: place an item on the table, hold still ~2 s, swap to the next.</p>
      <div className="seg">
        <button type="button" className={source === "upload" ? "active" : ""} onClick={() => setSource("upload")}>
          Upload file
        </button>
        <button type="button" className={source === "path" ? "active" : ""} onClick={() => setSource("path")}>
          Local path
        </button>
      </div>
      <div className="grid">
        {source === "upload" ? (
          <label className="wide">
            Video file
            <input type="file" accept="video/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
        ) : (
          <label className="wide">
            Local path (on this machine)
            <input value={localPath} onChange={(e) => setLocalPath(e.target.value)} placeholder="/home/me/Videos/haul.mp4" />
          </label>
        )}
        <label>
          Session name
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
          Language
          <input value={language} onChange={(e) => setLanguage(e.target.value)} placeholder="auto from domain" />
        </label>
        <label>
          Currency
          <input value={currency} onChange={(e) => setCurrency(e.target.value)} placeholder="auto from domain" />
        </label>
      </div>
      <details>
        <summary>Extraction options</summary>
        <div className="grid">
          <label>
            Min still seconds
            <input type="number" step="0.1" min="0.2" value={minStableSec} onChange={(e) => setMinStableSec(Number(e.target.value))} />
          </label>
          <label>
            Motion threshold (0–1)
            <input type="number" step="0.005" min="0.005" max="1" value={motionThreshold} onChange={(e) => setMotionThreshold(Number(e.target.value))} />
          </label>
          <label>
            Frames per item
            <input type="number" min="1" max="10" value={maxFrames} onChange={(e) => setMaxFrames(Number(e.target.value))} />
          </label>
          <label>
            Sample fps
            <input type="number" step="0.5" min="0.5" max="30" value={sampleFps} onChange={(e) => setSampleFps(Number(e.target.value))} />
          </label>
        </div>
      </details>
      <div className="row-end">
        <button className="btn primary" disabled={busy}>
          {busy ? "Processing video…" : "Extract items"}
        </button>
      </div>
    </form>
  );
}
