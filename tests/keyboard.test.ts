import { describe, expect, it } from "vitest";
import { PICKER_SHORTCUTS, SHORTCUTS, isEditableTarget, resolvePickerKey, resolveShortcut, splitFrameIndex, stepId, type KeyLike } from "../web/src/keyboard.js";
import { nextPendingItemId, triageProgress } from "../src/store/triage.js";

const key = (k: string, extra: Partial<KeyLike> = {}): KeyLike => ({ key: k, target: { tagName: "BODY" }, ...extra });

describe("keyboard triage: key → action", () => {
  it("maps the triage keys (case-insensitive) and navigation", () => {
    expect(resolveShortcut(key("a"))).toBe("approve");
    expect(resolveShortcut(key("A"))).toBe("approve");
    expect(resolveShortcut(key("r"))).toBe("reject");
    expect(resolveShortcut(key("u"))).toBe("pending");
    expect(resolveShortcut(key("s"))).toBe("split");
    expect(resolveShortcut(key("m"))).toBe("mergeNext");
    expect(resolveShortcut(key("M", { shiftKey: true }))).toBe("mergePrev");
    expect(resolveShortcut(key("ArrowRight"))).toBe("next");
    expect(resolveShortcut(key("j"))).toBe("next");
    expect(resolveShortcut(key("ArrowLeft"))).toBe("prev");
    expect(resolveShortcut(key("k"))).toBe("prev");
    expect(resolveShortcut(key("p"))).toBe("picker");
    expect(resolveShortcut(key("?", { shiftKey: true }))).toBe("help");
    expect(resolveShortcut(key("Escape"))).toBe("close");
    expect(resolveShortcut(key("z"))).toBeNull();
    expect(resolveShortcut(key("A", { shiftKey: true }))).toBeNull(); // ⇧A is not approve
  });

  it("never fires while typing in inputs, textareas, selects or contenteditable", () => {
    for (const tagName of ["INPUT", "TEXTAREA", "SELECT", "input"]) expect(resolveShortcut(key("a", { target: { tagName } }))).toBeNull();
    expect(resolveShortcut(key("a", { target: { tagName: "DIV", isContentEditable: true } }))).toBeNull();
    expect(resolveShortcut(key("r", { target: { tagName: "SPAN", getAttribute: (n: string) => (n === "contenteditable" ? "" : null) } }))).toBeNull();
    expect(resolveShortcut(key("r", { target: { tagName: "B", closest: () => ({}) } }))).toBeNull(); // inside a contenteditable
    expect(isEditableTarget({ tagName: "DIV", getAttribute: () => "false" })).toBe(false);
    expect(isEditableTarget({ tagName: "BUTTON" })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(resolveShortcut(key("a", { isComposing: true }))).toBeNull(); // IME composition
  });

  it("leaves browser / OS combos alone (Ctrl, Meta, Alt)", () => {
    expect(resolveShortcut(key("r", { ctrlKey: true }))).toBeNull(); // reload
    expect(resolveShortcut(key("a", { metaKey: true }))).toBeNull(); // select all
    expect(resolveShortcut(key("ArrowLeft", { altKey: true }))).toBeNull(); // history back
    expect(resolveShortcut(key("s", { ctrlKey: true }))).toBeNull(); // save page
    expect(resolvePickerKey(key("ArrowLeft", { altKey: true }))).toBeNull();
  });

  it("ignores auto-repeat for data-changing actions, not for navigation", () => {
    expect(resolveShortcut(key("a", { repeat: true }))).toBeNull();
    expect(resolveShortcut(key("m", { repeat: true }))).toBeNull();
    expect(resolveShortcut(key("j", { repeat: true }))).toBe("next");
  });

  it("help mode only closes; picker mode defers to the picker's own keys", () => {
    expect(resolveShortcut(key("a"), "help")).toBeNull();
    expect(resolveShortcut(key("Escape"), "help")).toBe("close");
    expect(resolveShortcut(key("?"), "help")).toBe("close");
    expect(resolveShortcut(key("a"), "picker")).toBeNull();
    expect(resolvePickerKey(key("ArrowRight"))).toBe("cursorNext");
    expect(resolvePickerKey(key("ArrowLeft"))).toBe("cursorPrev");
    expect(resolvePickerKey(key("ArrowRight", { shiftKey: true }))).toBe("moveRight");
    expect(resolvePickerKey(key(" "))).toBe("toggle");
    expect(resolvePickerKey(key("Enter"))).toBe("toggle");
    expect(resolvePickerKey(key(" ", { repeat: true }))).toBeNull();
    expect(resolvePickerKey(key("o"))).toBe("variant");
    expect(resolvePickerKey(key("Escape"))).toBe("close");
    expect(resolvePickerKey(key(" ", { target: { tagName: "INPUT" } }))).toBeNull();
  });

  it("navigation helpers clamp, and split picks the middle frame", () => {
    const ids = ["a", "b", "c"];
    expect(stepId(ids, "a", 1)).toBe("b");
    expect(stepId(ids, "c", 1)).toBe("c");
    expect(stepId(ids, "a", -1)).toBe("a");
    expect(stepId(ids, null, 1)).toBe("a");
    expect(stepId(ids, "gone", -1)).toBe("c");
    expect(stepId([], "a", 1)).toBeNull();
    expect(splitFrameIndex(1)).toBeNull();
    expect(splitFrameIndex(2)).toBe(1);
    expect(splitFrameIndex(5)).toBe(2);
  });

  it("documents every shortcut in the help tables", () => {
    const keys = SHORTCUTS.flatMap((s) => s.keys).join(" ");
    for (const k of ["A", "R", "S", "M", "⇧ M", "→", "←", "J", "K", "?", "Esc"]) expect(keys).toContain(k);
    expect(PICKER_SHORTCUTS.length).toBeGreaterThan(3);
  });
});

describe("triage helpers", () => {
  const items = (statuses: string[]) => statuses.map((status, i) => ({ id: `it-${i}`, status })) as Array<{ id: string; status: "pending" }>;

  it("next pending item wraps around and skips the current one", () => {
    expect(nextPendingItemId(items(["approved", "pending", "rejected", "pending"]), "it-1")).toBe("it-3");
    expect(nextPendingItemId(items(["pending", "approved", "approved", "approved"]), "it-2")).toBe("it-0");
    expect(nextPendingItemId(items(["approved", "rejected"]), "it-0")).toBeNull();
    expect(nextPendingItemId(items(["pending"]), "it-0")).toBe("it-0"); // only the current one is pending: stay
    expect(nextPendingItemId(items(["approved", "pending"]), null)).toBe("it-1");
    expect(nextPendingItemId([], null)).toBeNull();
  });

  it("progress counts", () => {
    const p = triageProgress({ items: items(["pending", "approved", "rejected", "listed", "exported", "approved"]) as never });
    expect(p).toEqual({ total: 6, pending: 1, approved: 2, rejected: 1, done: 2, triaged: 5 });
  });
});
