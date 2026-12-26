/**
 * Keyboard-first review triage: pure key → action mapping (no DOM / React), unit-tested in tests/keyboard.test.ts.
 *
 * Rules:
 *  - never fire while typing (input, textarea, select, contenteditable),
 *  - never steal browser / OS combos (Ctrl, Meta/Cmd or Alt held),
 *  - ignore auto-repeat for actions that change data (holding A must not approve ten items).
 */

export type ShortcutAction =
  | "approve"
  | "reject"
  | "pending"
  | "split"
  | "mergeNext"
  | "mergePrev"
  | "next"
  | "prev"
  | "picker"
  | "help"
  | "close";

export type PickerAction = "cursorPrev" | "cursorNext" | "toggle" | "variant" | "moveLeft" | "moveRight" | "close";

/** Structural subset of a KeyboardEvent (keeps this module testable in Node). */
export interface KeyLike {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  target?: unknown;
}

interface ElementLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?: (name: string) => string | null;
  closest?: (selector: string) => unknown;
}

/** True if the event target is somewhere the user types (shortcuts must not fire there). */
export function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== "object") return false;
  const el = target as ElementLike;
  const tag = (el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  const ce = el.getAttribute?.("contenteditable");
  if (ce !== undefined && ce !== null && ce !== "false") return true;
  if (typeof el.closest === "function" && el.closest('[contenteditable]:not([contenteditable="false"])')) return true;
  return false;
}

/** Ctrl / Meta / Alt held → leave it to the browser / OS (Shift is fine: `?` and `⇧M` need it). */
export function hasSystemModifier(e: KeyLike): boolean {
  return !!(e.ctrlKey || e.metaKey || e.altKey);
}

const MUTATING: ReadonlySet<ShortcutAction> = new Set(["approve", "reject", "pending", "split", "mergeNext", "mergePrev"]);

export type ShortcutMode = "list" | "help" | "picker";

/**
 * Map a key press to a triage action. In `help` mode only `?` / `Esc` (close) work; in `picker` mode the frame
 * picker handles keys itself (see `resolvePickerKey`), so this returns null.
 */
export function resolveShortcut(e: KeyLike, mode: ShortcutMode = "list"): ShortcutAction | null {
  if (e.isComposing || hasSystemModifier(e) || isEditableTarget(e.target)) return null;
  if (mode === "help") return e.key === "Escape" || e.key === "?" ? "close" : null;
  if (mode === "picker") return null;
  let action: ShortcutAction | null = null;
  switch (e.key) {
    case "ArrowRight":
    case "ArrowDown":
      action = e.shiftKey ? null : "next";
      break;
    case "ArrowLeft":
    case "ArrowUp":
      action = e.shiftKey ? null : "prev";
      break;
    case "?":
      action = "help";
      break;
    case "Escape":
      action = "close";
      break;
    default: {
      const k = e.key.length === 1 ? e.key.toLowerCase() : "";
      if (k === "a" && !e.shiftKey) action = "approve";
      else if (k === "r" && !e.shiftKey) action = "reject";
      else if (k === "u" && !e.shiftKey) action = "pending";
      else if (k === "s" && !e.shiftKey) action = "split";
      else if (k === "m") action = e.shiftKey ? "mergePrev" : "mergeNext";
      else if (k === "j" && !e.shiftKey) action = "next";
      else if (k === "k" && !e.shiftKey) action = "prev";
      else if (k === "p" && !e.shiftKey) action = "picker";
    }
  }
  if (action && e.repeat && MUTATING.has(action)) return null;
  return action;
}

/** Keys inside the frame picker. */
export function resolvePickerKey(e: KeyLike): PickerAction | null {
  if (e.isComposing || hasSystemModifier(e) || isEditableTarget(e.target)) return null;
  switch (e.key) {
    case "Escape":
      return "close";
    case "ArrowLeft":
      return e.shiftKey ? "moveLeft" : "cursorPrev";
    case "ArrowRight":
      return e.shiftKey ? "moveRight" : "cursorNext";
    case " ":
    case "Enter":
      return e.repeat ? null : "toggle";
    default: {
      const k = e.key.length === 1 ? e.key.toLowerCase() : "";
      if (k === "h") return e.shiftKey ? "moveLeft" : "cursorPrev";
      if (k === "l") return e.shiftKey ? "moveRight" : "cursorNext";
      if (k === "x") return e.repeat ? null : "toggle";
      if (k === "o") return e.repeat ? null : "variant";
      return null;
    }
  }
}

/** Move within a list of ids (clamped, no wrap). Unknown/null current → first (delta > 0) or last (delta < 0). */
export function stepId(ids: readonly string[], current: string | null, delta: number): string | null {
  if (ids.length === 0) return null;
  const i = current ? ids.indexOf(current) : -1;
  if (i < 0) return delta >= 0 ? ids[0]! : ids[ids.length - 1]!;
  return ids[Math.max(0, Math.min(ids.length - 1, i + delta))]!;
}

/** Index (time order) at which `S` splits an item: the middle frame, so both halves keep frames; null if < 2 frames. */
export function splitFrameIndex(frameCount: number): number | null {
  return frameCount >= 2 ? Math.floor(frameCount / 2) : null;
}

/** Shortcut table (help overlay, hints and README). */
export const SHORTCUTS: ReadonlyArray<{ keys: string[]; action: string }> = [
  { keys: ["A"], action: "Approve the current item (same checks as the ✓ Approve button), then jump to the next pending one" },
  { keys: ["R"], action: "Reject the current item, then jump to the next pending one" },
  { keys: ["U"], action: "Set the current item back to pending" },
  { keys: ["S"], action: "Split the current item in the middle (later frames become a new item)" },
  { keys: ["M"], action: "Merge the current item with the next one" },
  { keys: ["⇧ M"], action: "Merge the current item with the previous one" },
  { keys: ["→", "J"], action: "Next item" },
  { keys: ["←", "K"], action: "Previous item" },
  { keys: ["P"], action: "Open the frame picker for the current item" },
  { keys: ["?"], action: "Show / hide this help" },
  { keys: ["Esc"], action: "Close help / frame picker" },
];

export const PICKER_SHORTCUTS: ReadonlyArray<{ keys: string[]; action: string }> = [
  { keys: ["←", "→"], action: "Move the cursor between frames" },
  { keys: ["Space", "Enter"], action: "Keep / drop the frame under the cursor (keep is disabled at the photo cap)" },
  { keys: ["O"], action: "Switch between the original and the auto-processed variant" },
  { keys: ["⇧ ←", "⇧ →"], action: "Move the frame earlier / later in photo order" },
  { keys: ["Esc"], action: "Close the picker" },
];
