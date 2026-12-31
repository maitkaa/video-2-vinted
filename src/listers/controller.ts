import { EventEmitter } from "node:events";
import type { HandoverKind, PacingState, PacingStatus } from "../types/index.js";
import { RunStoppedError, stopReasonOf, systemClock, type PacingClock, type PacingReporter } from "./pacing.js";

/** What the human decided about a filled listing. */
export type ListingDecision =
  /** "Click Upload for me" (queue UI approval / terminal `u`): the tool clicks Upload, paced, and verifies. */
  | "approve"
  /** "I clicked Upload myself": the tool verifies the success signal. */
  | "clicked"
  | "skip"
  | "stop";

export interface HandoverRequest {
  kind: HandoverKind;
  evidence: string;
  message: string;
  itemId: string | null;
  /** Aborts when this handover is over (resumed elsewhere, timed out or the run stopped). */
  signal: AbortSignal;
}

export interface DecisionRequest {
  itemId: string;
  title: string;
  /** Whether "approve" (tool clicks Upload) is offered. */
  canApprove: boolean;
  signal: AbortSignal;
}

export interface RunControllerEvents {
  status: [PacingStatus];
  log: [string];
  handover: [HandoverRequest];
  decision: [DecisionRequest];
}

const idleStatus = (now: number): PacingStatus => ({
  runId: null,
  sessionId: null,
  mode: null,
  state: "idle",
  message: "No listing run",
  nextActionAt: null,
  waitReason: null,
  now: new Date(now).toISOString(),
  currentItemId: null,
  currentItemTitle: null,
  handover: null,
  autoSubmit: false,
  sessionCount: 0,
  sessionCap: 0,
  todayCount: 0,
  dailyCap: 0,
  consecutiveFailures: 0,
  maxConsecutiveFailures: 0,
  stopReason: null,
});

/**
 * Live control of one listing run: status for the UI / terminal, a stop that interrupts every wait promptly, and the
 * human hand-offs (CAPTCHA / verification handover, per-listing confirmation). The CLI answers hand-offs in the
 * terminal, the review server through its API; either way the run only continues once the human said so.
 */
export class ListingRunController extends EventEmitter<RunControllerEvents> implements PacingReporter {
  private readonly abort = new AbortController();
  private current: PacingStatus;
  private resumeHandover: (() => void) | null = null;
  private pendingDecision: { itemId: string; resolve: (d: ListingDecision) => void } | null = null;

  constructor(
    init: Partial<PacingStatus> = {},
    readonly clock: PacingClock = systemClock,
  ) {
    super();
    this.current = { ...idleStatus(clock.now()), state: "starting", message: "Starting…", ...init };
  }

  get signal(): AbortSignal {
    return this.abort.signal;
  }

  get stopped(): boolean {
    return this.abort.signal.aborted;
  }

  status(): PacingStatus {
    return { ...this.current, now: new Date(this.clock.now()).toISOString() };
  }

  update(patch: Partial<PacingStatus>): void {
    this.current = { ...this.current, ...patch };
    this.emit("status", this.status());
  }

  log(message: string): void {
    this.emit("log", message);
  }

  counters(patch: { sessionCount?: number; todayCount?: number; consecutiveFailures?: number }): void {
    this.update(patch);
  }

  /** Throw RunStoppedError if the run was stopped. */
  check(): void {
    if (this.abort.signal.aborted) throw new RunStoppedError(stopReasonOf(this.abort.signal));
  }

  /** Stop the run: every wait / hand-off ends at once; the lister then persists state and closes the browser. */
  stop(reason = "Stopped by user"): boolean {
    if (this.abort.signal.aborted) return false;
    this.update({ state: "stopping", message: `${reason} — saving state…`, stopReason: reason, nextActionAt: null });
    this.abort.abort(new RunStoppedError(reason));
    return true;
  }

  async wait(ms: number, state: "running" | "waiting" | "backoff", reason: string, sleep: PacingClock["sleep"] = this.clock.sleep): Promise<void> {
    this.check();
    if (ms <= 0) return;
    const prev = { state: this.current.state, message: this.current.message };
    const showCountdown = state !== "running" || ms >= 5000;
    this.update({
      state,
      waitReason: reason,
      nextActionAt: showCountdown ? new Date(this.clock.now() + ms).toISOString() : null,
      message: state === "backoff" ? `Backing off: ${reason}` : state === "waiting" ? `Waiting: ${reason}` : this.current.message,
    });
    try {
      await sleep(ms, this.abort.signal);
    } finally {
      if (!this.stopped) this.update({ state: state === "running" ? prev.state : "running", nextActionAt: null, waitReason: null, message: state === "running" ? prev.message : "Running" });
    }
  }

  /** Combine the run's stop signal with a local one. */
  private linked(): { signal: AbortSignal; done: () => void } {
    const local = new AbortController();
    const onStop = () => local.abort(this.abort.signal.reason);
    this.abort.signal.addEventListener("abort", onStop, { once: true });
    return { signal: local.signal, done: () => (this.abort.signal.removeEventListener("abort", onStop), local.abort(new RunStoppedError("done"))) };
  }

  /**
   * Pause until the human confirms they handled a CAPTCHA / verification / login in the browser (`resume()`).
   * Throws RunStoppedError on stop or after `timeoutMs`.
   */
  async handover(req: { kind: HandoverKind; evidence: string; itemId: string | null }, timeoutMs: number): Promise<void> {
    this.check();
    const what = req.kind === "login" ? "a login page" : req.kind === "verification" ? "a verification / 2FA page" : "a CAPTCHA / bot check";
    const message = `Paused: ${what} is showing (${req.evidence}). Handle it yourself in the open browser window, then confirm here to continue. video-2-vinted never solves or bypasses these.`;
    const prev = this.current.state;
    this.update({ state: "handover", handover: { kind: req.kind, evidence: req.evidence }, message, nextActionAt: new Date(this.clock.now() + timeoutMs).toISOString(), waitReason: "waiting for you (handover)" });
    const link = this.linked();
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.stop(`Stopped: the ${req.kind} handover was not confirmed within ${Math.round(timeoutMs / 60_000)} min`);
        }, timeoutMs);
        link.signal.addEventListener("abort", () => (clearTimeout(timer), reject(new RunStoppedError(stopReasonOf(this.abort.signal)))), { once: true });
        this.resumeHandover = () => (clearTimeout(timer), resolve());
        this.emit("handover", { ...req, message, signal: link.signal });
      });
    } finally {
      this.resumeHandover = null;
      link.done();
      if (!this.stopped) this.update({ state: prev === "handover" ? "running" : prev, handover: null, nextActionAt: null, waitReason: null, message: "Resumed after handover" });
    }
  }

  /** The human confirms the handover is done (UI button / terminal Enter). */
  resume(): boolean {
    if (!this.resumeHandover) return false;
    this.resumeHandover();
    return true;
  }

  get waitingForHandover(): boolean {
    return this.resumeHandover !== null;
  }

  /**
   * Ask the human what to do with a filled listing. Resolves with their decision, or rejects when `signal` aborts
   * (e.g. the page watcher saw the success signal first) or the run stops.
   */
  requestDecision(req: { itemId: string; title: string; canApprove: boolean }, signal: AbortSignal): Promise<ListingDecision> {
    this.check();
    const link = this.linked();
    const onOuter = () => link.done();
    signal.addEventListener("abort", onOuter, { once: true });
    return new Promise<ListingDecision>((resolve, reject) => {
      const cleanup = () => {
        if (this.pendingDecision?.itemId === req.itemId) this.pendingDecision = null;
        signal.removeEventListener("abort", onOuter);
      };
      link.signal.addEventListener("abort", () => (cleanup(), reject(new RunStoppedError(stopReasonOf(link.signal)))), { once: true });
      this.pendingDecision = {
        itemId: req.itemId,
        resolve: (d) => {
          cleanup();
          resolve(d); // before link.done(): its abort listener would otherwise reject first
          link.done();
        },
      };
      this.emit("decision", { ...req, signal: link.signal });
    });
  }

  /** Deliver a decision for the item currently awaiting confirmation. Returns false if it isn't awaiting one. */
  decide(itemId: string, decision: ListingDecision): boolean {
    if (!this.pendingDecision || this.pendingDecision.itemId !== itemId) return false;
    this.pendingDecision.resolve(decision);
    return true;
  }

  get awaitingDecisionFor(): string | null {
    return this.pendingDecision?.itemId ?? null;
  }

  finish(state: Extract<PacingState, "done" | "stopped">, message: string): void {
    this.update({ state, message, nextActionAt: null, waitReason: null, handover: null, currentItemId: null, currentItemTitle: null });
  }
}

export { RunStoppedError };
export type { PacingClock };
export const idlePacingStatus = idleStatus;
