import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type ApiSession, type BatchView, type Health, type ListJob, type ListerResult, type ReviewStatus, type SessionSummary, type TaxonomyCatalog } from "./api";
import { LocaleBar } from "./LocaleBar";
import { IngestForm } from "./IngestForm";
import { ItemCard } from "./ItemCard";
import { ReextractPanel } from "./ReextractPanel";

type Filter = "all" | "pending" | "approved" | "rejected" | "done";
type Feedback = { kind: "info" | "ok" | "error"; title: string; lines?: string[]; results?: ListerResult[] } | null;

const FILTERS: Array<{ key: Filter; label: string; match: (s: ReviewStatus) => boolean }> = [
  { key: "all", label: "All", match: () => true },
  { key: "pending", label: "Pending", match: (s) => s === "pending" },
  { key: "approved", label: "Approved", match: (s) => s === "approved" },
  { key: "rejected", label: "Rejected", match: (s) => s === "rejected" },
  { key: "done", label: "Listed / exported", match: (s) => s === "listed" || s === "exported" },
];

export function App() {
  const [health, setHealth] = useState<Health | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(() => new URLSearchParams(location.search).get("session"));
  const [session, setSession] = useState<ApiSession | null>(null);
  const [showIngest, setShowIngest] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [busy, setBusy] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [provider, setProvider] = useState("mock");
  const [listMode, setListMode] = useState<"dry-run" | "assisted" | "draft">("dry-run");
  const [catalog, setCatalog] = useState<TaxonomyCatalog | null>(null);
  const [job, setJob] = useState<ListJob | null>(null);
  const [batchView, setBatchView] = useState<BatchView | null>(null);
  const [showReextract, setShowReextract] = useState(false);

  const refreshSessions = useCallback(async () => {
    const { sessions } = await api.sessions();
    setSessions(sessions);
    return sessions;
  }, []);

  useEffect(() => {
    void api.health().then((h) => {
      setHealth(h);
      setProvider(h.defaultProvider);
    });
    void refreshSessions().then((list) => {
      setSessionId((cur) => cur ?? list[0]?.id ?? null);
      if (list.length === 0) setShowIngest(true);
    });
  }, [refreshSessions]);

  useEffect(() => {
    if (!sessionId) return setSession(null);
    const url = new URL(location.href);
    url.searchParams.set("session", sessionId);
    history.replaceState(null, "", url);
    api.session(sessionId).then(
      ({ session }) => setSession(session),
      (err: Error) => setFeedback({ kind: "error", title: err.message }),
    );
  }, [sessionId]);

  // Built-in taxonomy (localized categories / conditions) for the session's label language.
  const taxLang = session?.resolvedLocale.taxonomyLanguage ?? health?.defaultLocale.taxonomyLanguage ?? null;
  useEffect(() => {
    if (!taxLang) return;
    api.taxonomy(taxLang).then(
      ({ taxonomy }) => setCatalog(taxonomy),
      () => setCatalog(null),
    );
  }, [taxLang]);

  // Poll a running browser listing job.
  useEffect(() => {
    if (!job || job.status !== "running") return;
    const t = setInterval(async () => {
      const { job: next } = await api.job(job.id);
      setJob(next);
      if (next.status !== "running") {
        if (sessionId) setSession((await api.session(sessionId)).session);
        void refreshSessions();
        setFeedback({
          kind: next.status === "done" && next.results.every((r) => r.ok) ? "ok" : "error",
          title: next.status === "failed" ? `Listing failed: ${next.error}` : `Listing (${next.mode}) finished`,
          lines: next.log,
          results: next.results,
        });
      }
    }, 1500);
    return () => clearInterval(t);
  }, [job, sessionId, refreshSessions]);

  // Poll a running multi-video batch (per-video progress + errors).
  useEffect(() => {
    if (!batchView || batchView.batch.status !== "running") return;
    const t = setInterval(async () => {
      try {
        const next = await api.batch(batchView.batch.id);
        setBatchView(next);
        void refreshSessions();
        if (next.batch.status !== "running" && next.sessions[0]) setSessionId((cur) => cur ?? next.sessions[0]!.id);
      } catch (err) {
        setFeedback({ kind: "error", title: (err as Error).message });
      }
    }, 1500);
    return () => clearInterval(t);
  }, [batchView, refreshSessions]);

  const onSession = useCallback(
    (s: ApiSession) => {
      setSession(s);
      void refreshSessions();
    },
    [refreshSessions],
  );

  const run = useCallback(async (label: string, fn: () => Promise<void>) => {
    setBusy(label);
    try {
      await fn();
    } catch (err) {
      setFeedback({ kind: "error", title: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }, []);

  const counts = useMemo(() => {
    const c: Record<ReviewStatus, number> = { pending: 0, approved: 0, rejected: 0, listed: 0, exported: 0 };
    session?.items.forEach((i) => c[i.status]++);
    return c;
  }, [session]);

  const visible = session?.items.filter((i) => FILTERS.find((f) => f.key === filter)!.match(i.status)) ?? [];

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">🎬</span>
          <div>
            <h1>video-2-vinted</h1>
            <small>review &amp; approve · nothing is listed without your approval</small>
          </div>
        </div>
        <div className="topbar-actions">
          <select value={sessionId ?? ""} onChange={(e) => setSessionId(e.target.value || null)} aria-label="Session">
            {sessions.length === 0 && <option value="">No sessions yet</option>}
            {sessions.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name} · {s.itemCount} items · {new Date(s.createdAt).toLocaleString()}
                {s.batchId ? ` · batch …${s.batchId.slice(-4)}` : ""}
              </option>
            ))}
          </select>
          <button className="btn" onClick={() => setShowIngest((v) => !v)}>
            {showIngest ? "Close" : "＋ New video"}
          </button>
        </div>
      </header>

      {showIngest && health && (
        <IngestForm
          health={health}
          onDone={(s, msg) => {
            setShowIngest(false);
            setSessionId(s.id);
            setSession(s);
            void refreshSessions();
            setFeedback({ kind: "ok", title: msg });
          }}
          onBatch={(view) => {
            setShowIngest(false);
            setBatchView(view);
            void refreshSessions();
          }}
          onError={(msg) => setFeedback({ kind: "error", title: msg })}
        />
      )}

      {batchView && (
        <section className={`feedback batch ${batchView.batch.status === "running" ? "info" : batchView.batch.entries.some((e) => e.status === "failed") ? "error" : "ok"}`}>
          <div className="feedback-head">
            <strong>
              {batchView.batch.name}: {batchView.batch.entries.filter((e) => e.status === "done").length}/{batchView.batch.entries.length} videos done
              {batchView.batch.status === "running" ? " (processing…)" : ""}
            </strong>
            <button className="btn ghost small" onClick={() => setBatchView(null)} aria-label="Dismiss">
              ✕
            </button>
          </div>
          <ul className="results">
            {batchView.batch.entries.map((e) => (
              <li key={e.sessionId} className={e.status === "failed" ? "bad" : e.status === "done" ? "ok" : ""}>
                <span className={`badge be-${e.status}`}>{e.status}</span> {e.originalName}
                {e.status === "done" && (
                  <>
                    {" "}
                    · {e.itemCount} item(s){" "}
                    <button className="btn ghost small" onClick={() => setSessionId(e.sessionId)}>
                      Open
                    </button>
                  </>
                )}
                {e.error && <code className="path">{e.error}</code>}
              </li>
            ))}
          </ul>
        </section>
      )}

      {feedback && (
        <section className={`feedback ${feedback.kind}`}>
          <div className="feedback-head">
            <strong>{feedback.title}</strong>
            <button className="btn ghost small" onClick={() => setFeedback(null)} aria-label="Dismiss">
              ✕
            </button>
          </div>
          {feedback.lines && feedback.lines.length > 0 && (
            <pre className="log">{feedback.lines.join("\n")}</pre>
          )}
          {feedback.results && feedback.results.length > 0 && (
            <ul className="results">
              {feedback.results.map((r, i) => (
                <li key={i} className={r.ok ? "ok" : "bad"}>
                  <span className={`badge st-${r.status}`}>{r.status}</span> <code>{r.itemId}</code> {r.message}
                  {r.outputDir && <code className="path">{r.outputDir}</code>}
                  {r.notes.length > 0 && (
                    <ul className="notes">
                      {r.notes.map((n, j) => (
                        <li key={j}>{n}</li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {job?.status === "running" && (
        <section className="feedback info">
          <strong>Browser listing in progress ({job.mode})…</strong> Review each filled form in the browser window and click Upload yourself.
          <pre className="log">{job.log.join("\n")}</pre>
        </section>
      )}

      {session && (
        <>
          <section className="toolbar">
            <div className="stats">
              <span className="badge st-pending">{counts.pending} pending</span>
              <span className="badge st-approved">{counts.approved} approved</span>
              <span className="badge st-rejected">{counts.rejected} rejected</span>
              <span className="badge st-listed">{counts.listed} listed</span>
              <span className="badge st-exported">{counts.exported} exported</span>
            </div>
            <div className="actions">
              <div className="group">
                <select value={provider} onChange={(e) => setProvider(e.target.value)} aria-label="Provider">
                  {health?.providers.map((p) => (
                    <option key={p.name} value={p.name} disabled={!p.configured}>
                      {p.name}
                      {p.configured ? "" : " (no key)"}
                    </option>
                  ))}
                </select>
                <button
                  className="btn"
                  disabled={!!busy}
                  onClick={() =>
                    run("analyze", async () => {
                      const r = await api.analyze(session.id, { provider, scope: "pending" });
                      onSession(r.session);
                      setFeedback({
                        kind: r.failed.length ? "error" : "ok",
                        title: `${r.provider}: analyzed ${r.analyzed.length} pending item(s)${r.failed.length ? `, ${r.failed.length} failed` : ""}`,
                        lines: r.failed.map((f) => `${f.itemId}: ${f.error}`),
                      });
                    })
                  }
                >
                  {busy === "analyze" ? "Analyzing…" : "✨ Analyze pending"}
                </button>
              </div>
              <LocaleBar session={session} catalog={catalog} busy={!!busy} onSession={onSession} onError={(msg) => setFeedback({ kind: "error", title: msg })} />
              <button
                className="btn"
                disabled={!!busy}
                title={`Suggest prices for all items (${health?.priceComps.external ? "external price-comps provider, offline fallback" : "offline reference table"}). Prices are not changed; apply per item.`}
                onClick={() =>
                  run("comps", async () => {
                    const r = await api.sessionPriceComps(session.id);
                    onSession(r.session);
                    const got = r.suggestions.filter((x) => x.suggestion);
                    const fell = got.filter((x) => x.suggestion!.fallbackReason);
                    setFeedback({
                      kind: "ok",
                      title: `💡 Price suggestions for ${got.length} item(s) — shown next to each price; nothing was changed`,
                      lines: [...r.suggestions.filter((x) => x.note).map((x) => `${x.itemId}: ${x.note}`), ...(fell.length ? [`Offline fallback used: ${fell[0]!.suggestion!.fallbackReason}`] : [])],
                    });
                  })
                }
              >
                {busy === "comps" ? "Pricing…" : "💡 Suggest prices"}
              </button>
              <button className="btn" disabled={!!busy} onClick={() => setShowReextract((v) => !v)} title="Re-run extraction with different options">
                ⟳ Re-extract…
              </button>
              <button
                className="btn primary"
                disabled={!!busy || counts.approved === 0}
                title={counts.approved === 0 ? "Approve items first" : ""}
                onClick={() =>
                  run("export", async () => {
                    const r = await api.exportApproved(session.id);
                    onSession(r.session);
                    setFeedback({ kind: r.results.every((x) => x.ok) ? "ok" : "error", title: `Exported to ${r.outDir}`, results: r.results });
                  })
                }
              >
                {busy === "export" ? "Exporting…" : `⬇ Export approved (${counts.approved})`}
              </button>
              <div className="group">
                <select value={listMode} onChange={(e) => setListMode(e.target.value as typeof listMode)} aria-label="List mode">
                  <option value="dry-run">Dry-run (plan only)</option>
                  <option value="assisted">Assisted (you click Upload)</option>
                  <option value="draft">Save as Vinted draft</option>
                </select>
                <button
                  className="btn accent"
                  disabled={!!busy || counts.approved === 0 || job?.status === "running"}
                  onClick={() =>
                    run("list", async () => {
                      const r = await api.list(session.id, { mode: listMode, domain: session.resolvedLocale.domain });
                      if (r.job) {
                        setJob(r.job);
                        setFeedback({ kind: "info", title: "Browser opened — fill-in is running. Nothing is submitted without you." });
                      } else {
                        if (r.session) onSession(r.session);
                        setFeedback({ kind: r.results?.every((x) => x.ok) ? "ok" : "error", title: "Dry-run plan", results: r.results });
                      }
                    })
                  }
                >
                  {busy === "list" ? "Working…" : `🛍 List approved on ${session.resolvedLocale.domain.replace(/^https:\/\/www\./, "")}`}
                </button>
              </div>
            </div>
          </section>

          {showReextract && (
            <ReextractPanel
              key={session.id}
              session={session}
              onClose={() => setShowReextract(false)}
              onError={(msg) => setFeedback({ kind: "error", title: msg })}
              onDone={(r) => {
                setShowReextract(false);
                onSession(r.session);
                setFeedback({
                  kind: "ok",
                  title: `Re-extracted: ${r.updated.length} updated, ${r.added.length} added, ${r.removed.length} removed, ${r.frozen.length} approved/listed item(s) kept as-is`,
                });
              }}
            />
          )}

          <nav className="filters">
            {FILTERS.map((f) => (
              <button key={f.key} className={filter === f.key ? "active" : ""} onClick={() => setFilter(f.key)}>
                {f.label}
              </button>
            ))}
            <span className="muted">
              {session.video.originalName} · {session.video.durationSec.toFixed(1)}s · {session.video.width}×{session.video.height} · max{" "}
              {session.photoCap} photos per item
            </span>
          </nav>

          <datalist id="v2v-categories">
            {catalog?.categories.filter((c) => c.depth > 1).map((c) => <option key={c.key} value={c.label} />)}
          </datalist>
          <datalist id="v2v-brands">
            {catalog?.brands.map((b) => <option key={b} value={b} />)}
          </datalist>

          <main className="items">
            {visible.length === 0 && <p className="empty">No items in this view.</p>}
            {visible.map((item) => {
              const idx = session.items.indexOf(item);
              return (
                <ItemCard
                  key={item.id}
                  sessionId={session.id}
                  item={item}
                  next={session.items[idx + 1] ?? null}
                  photoCap={session.photoCap}
                  catalog={catalog}
                  onSession={onSession}
                  onError={(msg) => setFeedback({ kind: "error", title: msg })}
                />
              );
            })}
          </main>
        </>
      )}

      {!session && !showIngest && <p className="empty">Pick a session or ingest a new video to get started.</p>}

      <footer className="footer">
        {health && (
          <span>
            v{health.version} · data: <code>{health.dataDir}</code> · browser: {health.browser ? <code>{health.browser}</code> : "not found"}
          </span>
        )}
      </footer>
    </div>
  );
}
