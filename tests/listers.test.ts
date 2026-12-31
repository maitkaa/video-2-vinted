import { existsSync, readFileSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium } from "playwright-core";
import { ExportAdapter, VintedPlaywrightLister, abortableSleep, browserCandidates, buildListingPlan, detectBrowser, runLister, type PacingClock } from "../src/listers/index.js";
import { WorkspaceStore } from "../src/store/store.js";
import { applyItemPatch } from "../src/store/operations.js";
import { UnapprovedItemError } from "../src/util/errors.js";
import type { Session } from "../src/types/index.js";
import { seedSession, tempDir } from "./helpers/seed.js";

let dir: string;
let store: WorkspaceStore;
let session: Session;
const SID = "s-test-0001";
const noop = () => undefined;

async function approve(ids: string[]) {
  session = await store.update(SID, (s) => {
    for (const id of ids) applyItemPatch(s, id, { status: "approved" });
  });
}

beforeEach(async () => {
  dir = await tempDir("v2v-listers-");
  store = new WorkspaceStore(path.join(dir, "data"));
  session = await seedSession(store, { itemCount: 3, withDrafts: true });
});

describe("Export adapter", () => {
  it("exports approved items with numbered JPGs, listing.md and listing.json", async () => {
    // Item 0: drop one photo and reorder so the export order is f-0-2, f-0-0.
    await store.update(SID, (s) => {
      applyItemPatch(s, "it-0", { frames: [{ id: "f-0-1", selected: false }], frameOrder: ["f-0-2", "f-0-0", "f-0-1"], fields: { title: "Red summer dress" } });
    });
    await approve(["it-0", "it-2"]);
    const adapter = new ExportAdapter({ outDir: path.join(dir, "exports") });
    const { results, session: after } = await runLister(store, SID, adapter);

    expect(results).toHaveLength(2);
    expect(results.every((r) => r.ok && r.status === "exported")).toBe(true);
    const itemDir = path.join(dir, "exports", SID, "01-red-summer-dress");
    expect(results[0]!.outputDir).toBe(itemDir);
    expect(readdirSync(itemDir).sort()).toEqual(["01.jpg", "02.jpg", "listing.json", "listing.md"]);
    // Photos are copies of the selected frames, in the chosen order.
    expect(readFileSync(path.join(itemDir, "01.jpg"))).toEqual(readFileSync(store.framePath(SID, "frame-0-2.jpg")));
    expect(readFileSync(path.join(itemDir, "02.jpg"))).toEqual(readFileSync(store.framePath(SID, "frame-0-0.jpg")));

    const md = readFileSync(path.join(itemDir, "listing.md"), "utf8");
    expect(md).toMatch(/^# Red summer dress/);
    expect(md).toContain("**Price:** 10.00 EUR");
    expect(md).toContain("**Condition:** Very good");
    const json = JSON.parse(readFileSync(path.join(itemDir, "listing.json"), "utf8"));
    expect(json).toMatchObject({ sessionId: SID, itemId: "it-0", listing: { title: "Red summer dress", brand: "Acme", condition: "very_good" } });
    expect(json.photos.map((p: { file: string }) => p.file)).toEqual(["01.jpg", "02.jpg"]);

    expect(existsSync(path.join(dir, "exports", SID, "03-test-item-3"))).toBe(true);
    expect(existsSync(path.join(dir, "exports", SID, "02-test-item-2"))).toBe(false); // not approved
    expect(after.items.map((i) => i.status)).toEqual(["exported", "pending", "exported"]);
    expect(after.items[0]!.results.at(-1)).toMatchObject({ adapter: "export", status: "exported" });
    expect(after.logs.at(-1)!.event).toBe("list:export:export");
  });

  it("keepStatus leaves items approved", async () => {
    await approve(["it-1"]);
    const { session: after } = await runLister(store, SID, new ExportAdapter({ outDir: path.join(dir, "exports") }), { keepStatus: true });
    expect(after.items[1]!.status).toBe("approved");
  });

  it("hard-gates unapproved items at both the runner and the adapter level", async () => {
    await approve(["it-0"]);
    const adapter = new ExportAdapter({ outDir: path.join(dir, "exports") });
    await expect(runLister(store, SID, adapter, { itemIds: ["it-0", "it-1"] })).rejects.toBeInstanceOf(UnapprovedItemError);
    // Even if a caller bypasses the runner, the adapter itself refuses.
    const s = await store.get(SID);
    await expect(adapter.listItems({ session: s, store, log: noop }, s.items)).rejects.toThrow(/not approved: it-1 \(pending\), it-2 \(pending\)/);
    expect(existsSync(path.join(dir, "exports"))).toBe(false);
    // No approved items at all.
    await store.update(SID, (x) => void x.items.forEach((i) => (i.status = "rejected")));
    await expect(runLister(store, SID, adapter)).rejects.toThrow(/No approved items/);
  });
});

describe("Vinted Playwright lister — dry-run", () => {
  it("builds a fill plan for approved items without launching a browser", async () => {
    await approve(["it-0", "it-1"]);
    const lister = new VintedPlaywrightLister({
      mode: "dry-run",
      domain: "https://www.vinted.lt/",
      launch: () => {
        throw new Error("dry-run must not launch a browser");
      },
    });
    const { results, session: after } = await runLister(store, SID, lister);
    expect(results).toHaveLength(2);
    const r = results[0]!;
    expect(r).toMatchObject({ itemId: "it-0", adapter: "vinted-playwright", mode: "dry-run", ok: true, status: "planned" });
    const plan = r.plan as ReturnType<typeof buildListingPlan>;
    expect(plan.url).toBe("https://www.vinted.lt/items/new");
    expect(plan.fields).toMatchObject({ title: "Test item 1", price: "10.00", currency: "EUR", brand: "Acme", size: "M", condition: "very_good", conditionLabel: "Very good" });
    expect(plan.photos).toHaveLength(3);
    expect(plan.photos.every((p) => p.exists && path.isAbsolute(p.file))).toBe(true);
    expect(plan.manualSteps.join(" ")).toMatch(/click Upload yourself/);
    // Dry-run doesn't change statuses, but the plan is logged on the item.
    expect(after.items.map((i) => i.status)).toEqual(["approved", "approved", "pending"]);
    expect(after.items[0]!.results.at(-1)!.status).toBe("planned");
  });

  it("refuses unapproved items and flags missing photo files", async () => {
    const lister = new VintedPlaywrightLister({ mode: "dry-run" });
    await expect(runLister(store, SID, lister)).rejects.toThrow(/No approved items/);
    await approve(["it-0"]);
    await expect(runLister(store, SID, lister, { itemIds: ["it-0", "it-2"] })).rejects.toBeInstanceOf(UnapprovedItemError);
    const s = await store.get(SID);
    await expect(lister.listItems({ session: s, store, log: noop }, [s.items[1]!])).rejects.toBeInstanceOf(UnapprovedItemError);

    await rm(store.framePath(SID, "frame-0-1.jpg"));
    const { results } = await runLister(store, SID, lister);
    expect(results[0]).toMatchObject({ ok: false, status: "failed" });
    expect(results[0]!.notes.join(" ")).toMatch(/missing/);
  });

  it("detects browsers via env override and platform paths", () => {
    expect(detectBrowser({ BROWSER_EXECUTABLE_PATH: "/opt/my/chrome" }, "linux", (p) => p === "/opt/my/chrome")).toBe("/opt/my/chrome");
    expect(detectBrowser({}, "linux", (p) => p === "/usr/bin/chromium")).toBe("/usr/bin/chromium");
    expect(detectBrowser({}, "linux", () => false)).toBeNull();
    expect(browserCandidates("darwin", {})[0]).toMatch(/Google Chrome\.app/);
    expect(browserCandidates("win32", { PROGRAMFILES: "C:\\Program Files" })[0]).toBe("C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe");
  });
});

/** A tiny fake of Vinted's upload form, to exercise real Playwright filling in headless Chrome. */
const FAKE_FORM = `<!doctype html><html><body>
<form id="f" onsubmit="return false">
  <input type="file" accept="image/*" multiple data-testid="photos" style="display:none">
  <input data-testid="title--input" name="title">
  <textarea data-testid="description--input" name="description"></textarea>
  ${["catalog", "brand", "size", "condition"].map((k) => `<div class="dd"><input data-testid="${k}-select-dropdown-input" name="${k}" readonly><ul hidden></ul></div>`).join("")}
  <input data-testid="price-input--input" name="price">
  <button type="button" data-testid="upload-form-save-draft-button">Save draft</button>
  <button type="button" data-testid="upload-form-save-button" onclick="window.__published = true; location.href = '/items/4242-test-item'">Upload</button>
</form>
<script>
  const OPTIONS = { catalog: ["Women", "Clothing", "Dresses"], brand: ["Acme", "Zara"], size: ["S", "M", "L"], condition: ["New with tags", "Very good", "Good"] };
  document.querySelectorAll(".dd").forEach((dd) => {
    const input = dd.querySelector("input"), ul = dd.querySelector("ul"), key = input.name;
    input.addEventListener("click", () => {
      ul.innerHTML = OPTIONS[key].map((o) => '<li role="option">' + o + "</li>").join("");
      ul.hidden = false;
      ul.querySelectorAll("li").forEach((li) => li.addEventListener("click", () => {
        input.value = key === "catalog" && input.value ? input.value + " > " + li.textContent : li.textContent;
        if (key !== "catalog" || li.textContent === "Dresses") ul.hidden = true;
      }));
    });
  });
  document.querySelector('[data-testid="upload-form-save-draft-button"]').addEventListener("click", () => {
    const f = document.getElementById("f");
    const data = Object.fromEntries([...f.querySelectorAll("[name]")].map((el) => [el.name, el.value]));
    data.photoCount = f.querySelector('input[type=file]').files.length;
    fetch("/capture", { method: "POST", body: JSON.stringify(data) });
  });
</script></body></html>`;

const browserPath = detectBrowser();
/** Real time, but pacing waits (step delays, listing gaps, backoff) are capped at a few ms. */
const fastClock: PacingClock = { now: () => Date.now(), sleep: (ms, signal) => abortableSleep(Math.min(ms, 5), signal), random: Math.random };

describe.skipIf(!browserPath)("Vinted Playwright lister — real headless browser against a fake form", () => {
  let server: Server;
  let base: string;
  const captured: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      if (req.method === "POST" && req.url === "/capture") {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          captured.push(JSON.parse(body));
          res.end("ok");
        });
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end(FAKE_FORM);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const launch = async ({ profileDir }: { profileDir: string }) =>
    chromium.launchPersistentContext(path.join(dir, "profile", path.basename(profileDir)), { executablePath: browserPath!, headless: true });

  it("draft mode fills photos, text fields and dropdowns, then saves a draft (never publishes)", async () => {
    await approve(["it-0"]);
    const logs: string[] = [];
    const lister = new VintedPlaywrightLister({ mode: "draft", domain: base, profileDir: path.join(dir, "p1"), launch, clock: fastClock });
    const { results } = await runLister(store, SID, lister, { log: (m) => logs.push(m) });
    expect(results[0]).toMatchObject({ ok: true, status: "draft_saved" });
    await new Promise((r) => setTimeout(r, 200));
    expect(captured.at(-1)).toMatchObject({
      title: "Test item 1",
      description: "A lovely test item number 1.",
      price: "10.00",
      brand: "Acme",
      size: "M",
      condition: "Very good",
      catalog: "Women > Clothing > Dresses",
      photoCount: 3,
    });
    expect(logs.join("\n")).toContain('Filling "Test item 1"');
  });

  it("assisted mode pauses for the human; confirmation marks the item listed", async () => {
    await approve(["it-1", "it-2"]);
    const seen: Array<{ title: string; published: unknown }> = [];
    const lister = new VintedPlaywrightLister({
      mode: "assisted",
      domain: base,
      profileDir: path.join(dir, "p2"),
      launch,
      clock: fastClock,
      confirm: async (plan, page) => {
        // The form is filled but NOT submitted when we get control.
        seen.push({ title: await page.locator('[name="title"]').inputValue(), published: await page.evaluate(() => (globalThis as any).__published ?? false) });
        if (plan.itemId !== "it-1") return "skip";
        // The human clicks Upload; the lister only marks it listed after seeing the success page.
        await page.getByTestId("upload-form-save-button").click();
        return "submitted";
      },
    });
    const { results, session: after } = await runLister(store, SID, lister);
    expect(seen).toEqual([
      { title: "Test item 2", published: false },
      { title: "Test item 3", published: false },
    ]);
    expect(results.map((r) => r.status)).toEqual(["submitted_by_user", "skipped"]);
    expect(after.items.map((i) => i.status)).toEqual(["pending", "listed", "approved"]);
  });
});
