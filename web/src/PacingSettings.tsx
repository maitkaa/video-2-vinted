import { useEffect, useState } from "react";
import { api, type PacingConfig, type PacingConfigView } from "./api";

type ListKey = "rateLimitTexts" | "verificationTexts" | "captchaSelectors" | "challengeFramePatterns" | "verificationUrlPatterns" | "loginUrlPatterns" | "ignoreUrlPatterns" | "firstPartyHosts" | "successUrlPatterns" | "successSelectors";

const LISTS: Array<{ key: ListKey; label: string; help: string }> = [
  { key: "rateLimitTexts", label: "Rate-limit messages", help: "Page text (regex, case-insensitive) that means 'back off'. Your own title/description never counts." },
  { key: "verificationTexts", label: "Verification / bot-check texts", help: "Page text that means a human must take over." },
  { key: "captchaSelectors", label: "CAPTCHA selectors", help: "CSS selectors of CAPTCHA widgets." },
  { key: "challengeFramePatterns", label: "Challenge iframe URLs", help: "Frame URL patterns of challenge iframes." },
  { key: "verificationUrlPatterns", label: "Verification / 2FA page URLs", help: "Page URL patterns." },
  { key: "loginUrlPatterns", label: "Login page URLs", help: "Page URL patterns." },
  { key: "firstPartyHosts", label: "First-party hosts", help: "Hostname parts whose HTTP errors count (the page's own host always does)." },
  { key: "ignoreUrlPatterns", label: "Ignored URLs", help: "First-party URLs whose errors are harmless (tracking, telemetry)." },
  { key: "successUrlPatterns", label: "Success URLs", help: "URL patterns that prove a listing was created." },
  { key: "successSelectors", label: "Success selectors", help: "Selectors of confirmation banners." },
];

/** Only the values that differ from the defaults (so untouched settings keep following future defaults). */
function diffFromDefaults(value: unknown, def: unknown): unknown {
  if (value && def && typeof value === "object" && typeof def === "object" && !Array.isArray(value) && !Array.isArray(def)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      const d = diffFromDefaults(v, (def as Record<string, unknown>)[k]);
      if (d !== undefined) out[k] = d;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return JSON.stringify(value) === JSON.stringify(def) ? undefined : value;
}

const numOr = (v: string, fallback: number) => (v.trim() === "" || !Number.isFinite(Number(v)) ? fallback : Number(v));

/** Pacing / backoff / detection settings (stored in <dataDir>/pacing.json; applies to the next run). */
export function PacingSettings({ disabled, onError, onSaved }: { disabled: boolean; onError: (m: string) => void; onSaved: () => void }) {
  const [view, setView] = useState<PacingConfigView | null>(null);
  const [cfg, setCfg] = useState<PacingConfig | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.pacingConfig().then(
      (v) => {
        setView(v);
        setCfg(v.config);
      },
      (err: Error) => onError(err.message),
    );
  }, [onError]);

  if (!cfg || !view) return <p className="muted">Loading pacing settings…</p>;
  const d = view.defaults;
  const set = (patch: Partial<PacingConfig>) => setCfg({ ...cfg, ...patch });
  const setBackoff = (patch: Partial<PacingConfig["backoff"]>) => setCfg({ ...cfg, backoff: { ...cfg.backoff, ...patch } });
  const setDet = (patch: Partial<PacingConfig["detection"]>) => setCfg({ ...cfg, detection: { ...cfg.detection, ...patch } });
  const numField = (label: string, value: number, onChange: (n: number) => void, opts: { step?: number; min?: number; max?: number; def: number; unit?: string }) => (
    <label>
      {label}
      <input type="number" value={value} step={opts.step ?? 1} min={opts.min} max={opts.max} onChange={(e) => onChange(numOr(e.target.value, value))} />
      <small className="muted">
        {opts.unit ? `${opts.unit} · ` : ""}default {opts.def}
      </small>
    </label>
  );

  const save = async (replace = false) => {
    setSaving(true);
    setStatus(null);
    try {
      const changes = replace ? {} : ((diffFromDefaults(cfg, view.defaults) as Record<string, unknown> | undefined) ?? {});
      const v = await api.savePacingConfig(changes, true);
      setView(v);
      setCfg(v.config);
      setStatus(replace ? "Reset to defaults." : "Saved. Applies to the next listing run.");
      onSaved();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="pacing-settings">
      <p className="muted">
        Protective pacing — not evasion. You stay in control: each listing waits for you before Upload. Stored in <code>{view.file}</code>; CLI flags on <code>list</code> override it per run.
      </p>
      <div className="grid">
        {numField("Step delay min", cfg.stepDelaySec.min, (n) => set({ stepDelaySec: { ...cfg.stepDelaySec, min: n } }), { step: 0.1, min: view.limits.stepDelaySec.floor, def: d.stepDelaySec.min, unit: "s" })}
        {numField("Step delay max", cfg.stepDelaySec.max, (n) => set({ stepDelaySec: { ...cfg.stepDelaySec, max: n } }), { step: 0.1, min: view.limits.stepDelaySec.floor, def: d.stepDelaySec.max, unit: "s" })}
        {numField("Gap between listings min", cfg.listingGapSec.min, (n) => set({ listingGapSec: { ...cfg.listingGapSec, min: n } }), { min: view.limits.listingGapSec.floor, def: d.listingGapSec.min, unit: "s" })}
        {numField("Gap between listings max", cfg.listingGapSec.max, (n) => set({ listingGapSec: { ...cfg.listingGapSec, max: n } }), { min: view.limits.listingGapSec.floor, def: d.listingGapSec.max, unit: "s" })}
        {numField("Cap per run (session)", cfg.sessionCap, (n) => set({ sessionCap: n }), { min: view.limits.sessionCap.min, max: view.limits.sessionCap.max, def: d.sessionCap })}
        {numField("Cap per day", cfg.dailyCap, (n) => set({ dailyCap: n }), { min: view.limits.dailyCap.min, max: view.limits.dailyCap.max, def: d.dailyCap })}
        {numField("Backoff base", cfg.backoff.baseSec, (n) => setBackoff({ baseSec: n }), { def: d.backoff.baseSec, unit: "s" })}
        {numField("Backoff factor", cfg.backoff.factor, (n) => setBackoff({ factor: n }), { step: 0.5, min: 1, def: d.backoff.factor })}
        {numField("Backoff max", cfg.backoff.maxSec, (n) => setBackoff({ maxSec: n }), { def: d.backoff.maxSec, unit: "s" })}
        {numField("Backoff jitter", cfg.backoff.jitter, (n) => setBackoff({ jitter: n }), { step: 0.05, min: 0, max: 1, def: d.backoff.jitter, unit: "±fraction" })}
        {numField("Stop after failures in a row", cfg.backoff.maxConsecutiveFailures, (n) => setBackoff({ maxConsecutiveFailures: n }), { min: 1, max: 20, def: d.backoff.maxConsecutiveFailures })}
        {numField("Confirm timeout", cfg.confirmTimeoutMin, (n) => set({ confirmTimeoutMin: n }), { min: 1, def: d.confirmTimeoutMin, unit: "min" })}
        {numField("Handover timeout", cfg.handoverTimeoutMin, (n) => set({ handoverTimeoutMin: n }), { min: 1, def: d.handoverTimeoutMin, unit: "min" })}
        {numField("Verify after Upload", cfg.submitVerifySec, (n) => set({ submitVerifySec: n }), { min: 5, def: d.submitVerifySec, unit: "s" })}
      </div>
      <details>
        <summary>Detection (advanced, heuristic)</summary>
        <div className="grid">
          <label className="check">
            <input type="checkbox" checked={cfg.detection.responses} onChange={(e) => setDet({ responses: e.target.checked })} /> Back off on first-party HTTP errors
          </label>
          <label className="check">
            <input type="checkbox" checked={cfg.detection.serverErrors} onChange={(e) => setDet({ serverErrors: e.target.checked })} /> …including 5xx
          </label>
          <label>
            Status codes
            <input
              value={cfg.detection.statusCodes.join(", ")}
              onChange={(e) =>
                setDet({
                  statusCodes: e.target.value
                    .split(/[\s,]+/)
                    .filter(Boolean)
                    .map(Number)
                    .filter((n) => Number.isInteger(n)),
                })
              }
            />
            <small className="muted">default {d.detection.statusCodes.join(", ")}</small>
          </label>
          {LISTS.map((l) => (
            <label key={l.key} className="wide">
              {l.label}
              <textarea rows={3} value={cfg.detection[l.key].join("\n")} onChange={(e) => setDet({ [l.key]: e.target.value.split("\n").map((x) => x.trim()).filter(Boolean) })} />
              <small className="muted">{l.help} One per line.</small>
            </label>
          ))}
        </div>
      </details>
      <div className="row-end">
        {status && <span className="muted">{status}</span>}
        <button className="btn ghost small" disabled={saving || disabled} onClick={() => void save(true)}>
          Reset to defaults
        </button>
        <button className="btn primary small" disabled={saving || disabled} onClick={() => void save()} title={disabled ? "Stop the running job to change settings" : ""}>
          {saving ? "Saving…" : "Save pacing settings"}
        </button>
      </div>
    </div>
  );
}
