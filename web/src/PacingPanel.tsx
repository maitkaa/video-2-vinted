import { useCallback, useEffect, useRef, useState } from "react";
import { api, type ApiSession, type ListingDecision, type ListingStatusView, type QueueEntry, type QueueState } from "./api";
import { PacingSettings } from "./PacingSettings";

const STATE_LABEL: Record<string, string> = {
  idle: "idle",
  starting: "starting",
  running: "running",
  waiting: "waiting",
  backoff: "backing off",
  handover: "paused — your turn",
  "awaiting-confirm": "waiting for your confirmation",
  submitting: "verifying upload",
  stopping: "stopping",
  stopped: "stopped",
  done: "done",
};

const QUEUE_LABEL: Record<QueueState, string> = {
  pending: "pending",
  filling: "filling",
  filled: "filled",
  "awaiting-confirm": "awaiting confirm",
  submitting: "submitting",
  listed: "listed",
  failed: "failed",
  skipped: "skipped",
  uncertain: "uncertain",
};

function fmtCountdown(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m` : `${m}:${String(s % 60).padStart(2, "0")}`;
}

/**
 * Safe-pacing status of browser listing runs: next-action countdown, today's count vs. the daily cap, paused /
 * backoff state, the human hand-offs (handover confirm, per-listing approval), a stop button, and the persistent
 * listing queue of the session (resolve uncertain items).
 */
export function PacingPanel({
  session,
  jobRunning,
  onSession,
  onError,
}: {
  session: ApiSession;
  jobRunning: boolean;
  onSession: (s: ApiSession) => void;
  onError: (message: string) => void;
}) {
  const [view, setView] = useState<ListingStatusView | null>(null);
  const [queue, setQueue] = useState<QueueEntry[]>([]);
  const [showSettings, setShowSettings] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const fetchedAt = useRef(Date.now());
  const sessionRef = useRef(session.id);
  sessionRef.current = session.id;

  // Status is recomputed by the server on every poll while idle (settings, today's count across midnight, persisted
  // waits); the queue is always the CURRENT session's (responses for a previously shown session are dropped).
  const refresh = useCallback(async () => {
    const sid = session.id;
    try {
      const [v, q] = await Promise.all([api.listingStatus(), api.queue(sid)]);
      if (sessionRef.current !== sid) return;
      fetchedAt.current = Date.now();
      setView(v);
      setQueue(Object.values(q.queue.entries));
    } catch (err) {
      if (sessionRef.current === sid) onError((err as Error).message);
    }
  }, [session.id, onError]);

  // Never show the previous session's queue while the new one loads.
  useEffect(() => setQueue([]), [session.id]);

  const running = jobRunning || !!view?.running;
  useEffect(() => {
    void refresh();
    const t = setInterval(() => void refresh(), running ? 1000 : 15000);
    return () => clearInterval(t);
  }, [refresh, running]);

  // Smooth countdown between polls.
  useEffect(() => {
    if (!view?.status.nextActionAt) return;
    const t = setInterval(() => setTick((x) => x + 1), 500);
    return () => clearInterval(t);
  }, [view?.status.nextActionAt]);

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label);
    try {
      await fn();
      await refresh();
    } catch (err) {
      onError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const st = view?.status;
  void tick;
  const remaining = st?.nextActionAt ? Date.parse(st.nextActionAt) - (Date.parse(st.now) + (Date.now() - fetchedAt.current)) : null;
  const titleOf = (itemId: string) => {
    const it = session.items.find((i) => i.id === itemId);
    return it ? `#${it.index + 1} ${it.listing?.title ?? itemId}` : itemId;
  };
  const decide = (decision: ListingDecision) => act(decision, () => api.decideListing(view!.awaitingDecisionFor!, decision));
  const uncertain = queue.filter((e) => e.state === "uncertain");
  const cls = st?.state === "handover" || st?.state === "backoff" ? "error" : st?.state === "awaiting-confirm" ? "info" : running ? "info" : "";

  return (
    <section className={`feedback pacing ${cls}`} aria-label="Safe pacing">
      <div className="pacing-head">
        <strong>🛡 Safe pacing</strong>
        {st && (
          <>
            <span className={`badge pstate pstate-${st.state}`}>{STATE_LABEL[st.state] ?? st.state}</span>
            <span className="badge" title="Listings submitted / saved today vs. the daily cap (persisted, resets at local midnight)">
              today {st.todayCount}/{st.dailyCap}
            </span>
            {running && (
              <span className="badge" title="Listings in this run vs. the per-run (session) cap">
                this run {st.sessionCount}/{st.sessionCap}
              </span>
            )}
            {running && st.consecutiveFailures > 0 && (
              <span className="badge st-failed" title="Consecutive failures; the run stops at the maximum">
                failures {st.consecutiveFailures}/{st.maxConsecutiveFailures}
              </span>
            )}
            {st.autoSubmit && <span className="badge st-failed">auto-submit (CLI)</span>}
          </>
        )}
        <span className="spacer" />
        {running && (
          <button className="btn danger small" disabled={busy === "stop" || st?.state === "stopping"} onClick={() => act("stop", () => api.stopListing())} title="Interrupts any wait at once; queue state is kept and nothing in flight is re-listed">
            ⏹ Stop
          </button>
        )}
        <button className="btn ghost small" onClick={() => setShowSettings((v) => !v)} aria-expanded={showSettings}>
          ⚙ Pacing settings
        </button>
      </div>

      {st && (running || st.state === "stopped" || st.state === "done" || !!st.nextActionAt || st.message !== "No listing run") && (
        <p className="pacing-msg">
          {st.currentItemTitle && <strong>{st.currentItemTitle}: </strong>}
          {st.message}
          {remaining !== null && remaining > 0 && (
            <>
              {" "}
              · <strong className="countdown">{running ? "next action in" : "next listing allowed in"} {fmtCountdown(remaining)}</strong>
              {st.waitReason && !st.message.includes(st.waitReason) ? ` (${st.waitReason})` : ""}
            </>
          )}
          {!running && st.stopReason && !st.message.includes(st.stopReason) && <> — {st.stopReason}</>}
        </p>
      )}

      {running && st?.state === "handover" && view?.waitingForHandover && (
        <div className="handover">
          ⚠ Handle the {st.handover?.kind ?? "check"} yourself in the open browser window (video-2-vinted never solves or bypasses it), then:
          <button className="btn primary small" disabled={!!busy} onClick={() => act("resume", () => api.resumeListing())}>
            I've handled it — continue
          </button>
        </div>
      )}

      {running && view?.awaitingDecisionFor && (
        <div className="handover">
          <span>
            <strong>{titleOf(view.awaitingDecisionFor)}</strong> is filled. Review it in the browser and click Upload there yourself — or:
          </span>
          <button className="btn success small" disabled={!!busy} onClick={() => decide("approve")} title="The tool clicks Upload for this one listing (paced) and verifies the result">
            ✔ Approve: click Upload for me
          </button>
          <button className="btn small" disabled={!!busy} onClick={() => decide("clicked")} title="You already clicked Upload in the browser: verify it">
            I clicked Upload
          </button>
          <button className="btn ghost small" disabled={!!busy} onClick={() => decide("skip")}>
            Skip
          </button>
        </div>
      )}

      {uncertain.length > 0 && (
        <div className="uncertain">
          <strong>⚠ {uncertain.length} listing(s) with an uncertain outcome</strong> — never re-listed automatically. Check your Vinted listings, then:
          <ul>
            {uncertain.map((e) => (
              <li key={e.itemId}>
                <span>{titleOf(e.itemId)}</span>
                {e.note && <small className="muted"> {e.note}</small>}
                <button
                  className="btn success small"
                  disabled={!!busy || running}
                  onClick={() => act(`res-${e.itemId}`, async () => onSession((await api.resolveQueue(session.id, e.itemId, "listed")).session))}
                >
                  It is listed
                </button>
                <button
                  className="btn small"
                  disabled={!!busy || running}
                  onClick={() => act(`res-${e.itemId}`, async () => onSession((await api.resolveQueue(session.id, e.itemId, "not-listed")).session))}
                >
                  Not listed — queue again
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {queue.length > 0 && (
        <details className="queue">
          <summary>
            Listing queue ({queue.filter((e) => e.state === "listed").length} listed · {queue.filter((e) => e.state === "failed").length} failed · {queue.filter((e) => e.state === "skipped" || e.state === "pending").length} to do)
          </summary>
          <ul>
            {queue.map((e) => (
              <li key={e.itemId}>
                <span className={`badge q-${e.state}`}>{QUEUE_LABEL[e.state]}</span> {titleOf(e.itemId)}
                {e.listedUrl && (
                  <small className="muted">
                    {" "}
                    · {e.listedUrl}
                  </small>
                )}
                {e.note && e.state !== "uncertain" && <small className="muted"> · {e.note}</small>}
              </li>
            ))}
          </ul>
        </details>
      )}

      {showSettings && <PacingSettings disabled={running} onError={onError} onSaved={() => void refresh()} />}
    </section>
  );
}
