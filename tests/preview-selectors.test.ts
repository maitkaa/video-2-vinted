import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chromium, type Browser } from "playwright-core";
import { createApp } from "../src/server/app.js";
import { WorkspaceStore } from "../src/store/store.js";
import { applyItemPatch } from "../src/store/operations.js";
import {
  buildListingPlan,
  buildListingPreview,
  detectBrowser,
  escapeHtml,
  fieldSelectors,
  fillListingForm,
  isPublishButtonText,
  labelPattern,
  loadMockForm,
  mockOptionsForPlan,
  mockVintedFormHtml,
  renderPreviewHtml,
  screenshotPreviewForms,
  writeListingPreview,
} from "../src/listers/index.js";
import { UnapprovedItemError } from "../src/util/errors.js";
import { seedSession, tempDir } from "./helpers/seed.js";

type Json = any;
const SID = "s-test-0001";
const ROOT = path.resolve(import.meta.dirname, "..");
let dir: string;
let store: WorkspaceStore;
let app: ReturnType<typeof createApp>;
let listerCalls = 0;

async function call(method: string, url: string, body?: unknown) {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  const res = await app.request(url, init);
  const text = await res.text();
  let json: Json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // HTML
  }
  return { status: res.status, json, text, type: res.headers.get("content-type") ?? "" };
}

async function approve(ids: string[]) {
  await store.update(SID, (s) => {
    for (const id of ids) applyItemPatch(s, id, { status: "approved" });
  });
}

beforeEach(async () => {
  dir = await tempDir("v2v-preview-");
  store = new WorkspaceStore(path.join(dir, "data"));
  await seedSession(store, { itemCount: 3, withDrafts: true });
  listerCalls = 0;
  app = createApp({
    store,
    uiDir: null,
    exportDir: path.join(dir, "exports"),
    env: { VIDEO_2_VINTED_PROVIDER: "mock" },
    listerFactory: () => {
      listerCalls++;
      throw new Error("preview must never create a browser lister");
    },
  });
});

describe("visual dry-run preview: approval gate", () => {
  it("refuses when nothing is approved, or when a requested item isn't approved (JSON and HTML)", async () => {
    const none = await call("POST", `/api/sessions/${SID}/preview`, {});
    expect(none.status).toBe(400);
    expect(none.json.error.code).toBe("no_approved_items");
    expect((await call("GET", `/api/sessions/${SID}/preview.html`)).status).toBe(400);

    await approve(["it-0"]);
    const mixed = await call("POST", `/api/sessions/${SID}/preview`, { itemIds: ["it-0", "it-1"] });
    expect(mixed.status).toBe(400);
    expect(mixed.json.error.code).toBe("not_approved");
    expect((await call("GET", `/api/sessions/${SID}/preview.html?items=it-1`)).json.error.code).toBe("not_approved");
    const s = await store.get(SID);
    expect(() => buildListingPreview(store, s, { itemIds: ["it-2"] })).toThrow(UnapprovedItemError);
  });
});

describe("visual dry-run preview: content", () => {
  it("POST /preview returns exactly what would be filled, with localized labels, and contacts nothing", async () => {
    await approve(["it-0", "it-2"]);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const before = await store.get(SID);
    const r = await call("POST", `/api/sessions/${SID}/preview`, { domain: "vinted.de" });
    expect(r.status).toBe(200);
    const p = r.json.preview;
    expect(p).toMatchObject({ kind: "video-2-vinted/listing-preview", sessionId: SID, domain: "https://www.vinted.de", language: "de", formUrl: "https://www.vinted.de/items/new" });
    expect(p.disclaimer).toMatch(/nothing was sent to Vinted/);
    expect(p.items.map((i: Json) => i.itemId)).toEqual(["it-0", "it-2"]);
    const it0 = p.items[0];
    expect(it0.ready).toBe(true);
    expect(it0.photos.map((x: Json) => x.url)).toEqual([0, 1, 2].map((j) => `/api/sessions/${SID}/frames/frame-0-${j}.jpg`));
    const field = (name: string) => it0.fields.find((f: Json) => f.field === name);
    expect(field("title")).toMatchObject({ value: "Test item 1", how: "type" });
    expect(field("price")).toMatchObject({ value: "10.00 EUR", how: "type" });
    expect(field("condition")).toMatchObject({ value: "Sehr gut", how: "pick" });
    expect(field("category").value).toBe("Damen > Kleidung > Kleider");
    expect(field("brand").value).toBe("Acme");
    expect(field("photos")).toMatchObject({ value: "3 photo(s)", how: "upload" });
    expect(it0.manualSteps.join(" ")).toMatch(/click Upload yourself/);
    expect(r.json.htmlUrl).toBe(`/api/sessions/${SID}/preview.html?domain=vinted.de`);

    // Read-only: no browser lister, no network, nothing stored on the items.
    expect(listerCalls).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
    const after = await store.get(SID);
    expect(after.items.map((i) => [i.status, i.results.length])).toEqual(before.items.map((i) => [i.status, i.results.length]));
  });

  it("GET /preview.html is a script-free page with a no-network CSP and escaped user text", async () => {
    await store.update(SID, (s) => void applyItemPatch(s, "it-1", { fields: { title: `<script>alert("x")</script> & "co"` }, status: "approved" }));
    const r = await call("GET", `/api/sessions/${SID}/preview.html`);
    expect(r.status).toBe(200);
    expect(r.type).toMatch(/text\/html/);
    expect(r.text).toContain("DRY-RUN PREVIEW");
    expect(r.text).toContain("default-src &#39;none&#39;");
    expect(r.text).not.toMatch(/<script/i);
    expect(r.text).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &quot;co&quot;");
    expect(r.text).toContain(`src="/api/sessions/${SID}/frames/frame-1-0.jpg"`);
    expect(escapeHtml(`'<>&"`)).toBe("&#39;&lt;&gt;&amp;&quot;");
  });

  it("writes a self-contained preview.html (embedded photos) + preview.json, nothing else", async () => {
    await approve(["it-0"]);
    const preview = buildListingPreview(store, await store.get(SID));
    const out = path.join(dir, "out");
    const files = await writeListingPreview(preview, out);
    expect(readdirSync(out).sort()).toEqual(["preview.html", "preview.json"]);
    const html = readFileSync(files.htmlFile, "utf8");
    expect(html.match(/src="data:image\/jpeg;base64,/g)).toHaveLength(3);
    expect(html).not.toContain("/api/");
    const json = JSON.parse(readFileSync(files.jsonFile, "utf8"));
    expect(json.items[0].plan.fields.title).toBe("Test item 1");
    // A missing photo renders as a placeholder instead of failing.
    const missing = renderPreviewHtml({ ...preview, items: [{ ...preview.items[0]!, photos: [{ n: 1, filename: "gone.jpg", file: "/nope/gone.jpg", exists: false }] }] });
    expect(missing).toContain("missing: gone.jpg");
  });
});

describe("CLI: preview command and list --mode dry-run --preview", () => {
  const cli = (args: string[]) =>
    spawnSync(path.join(ROOT, "node_modules/.bin/tsx"), [path.join(ROOT, "src/cli/index.ts"), "--data-dir", store.dataDir, ...args], {
      encoding: "utf8",
      cwd: dir,
      env: { ...process.env, VINTED_DOMAIN: "", VIDEO_2_VINTED_EXPORT_DIR: path.join(dir, "exports") },
      timeout: 60_000,
    });

  it("refuses without approved items, writes the preview for approved ones", async () => {
    const refused = cli(["preview"]);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toMatch(/No approved items/);

    await approve(["it-1"]);
    const ok = cli(["preview", "--domain", "vinted.lt"]);
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/Dry-run preview of 1 approved item/);
    expect(ok.stdout).toMatch(/nothing was sent to Vinted/);
    const outDir = path.join(dir, "exports", SID, "preview");
    expect(readdirSync(outDir).sort()).toEqual(["preview.html", "preview.json"]);
    expect(JSON.parse(readFileSync(path.join(outDir, "preview.json"), "utf8"))).toMatchObject({ domain: "https://www.vinted.lt", items: [{ itemId: "it-1" }] });

    const json = cli(["preview", "--json", "--items", "it-1", "--domain", "vinted.lt"]);
    expect(JSON.parse(json.stdout).items[0].fields.find((f: Json) => f.field === "condition").value).toBe("Labai geras");
    expect(cli(["preview", "--items", "it-0"]).stderr).toMatch(/not approved: it-0/);
  });

  it("list --mode dry-run --preview writes the preview; --preview with a browser mode is refused", async () => {
    await approve(["it-0"]);
    const out = path.join(dir, "pv");
    const r = cli(["list", "--mode", "dry-run", "--preview", "--out", out]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/Preview: .*preview\.html/);
    expect(existsSync(path.join(out, "preview.html"))).toBe(true);
    const bad = cli(["list", "--mode", "assisted", "--preview"]);
    expect(bad.status).toBe(1);
    expect(bad.stderr).toMatch(/--preview only works with --mode dry-run/);
  });
});

describe("selector fallback sets (pure)", () => {
  it("are ordered testid → role → label → placeholder → name → id (→ text for dropdowns)", () => {
    expect(fieldSelectors("title").map((c) => c.strategy)).toEqual(["testid", "role", "label", "placeholder", "name", "id", "id"]);
    expect(fieldSelectors("price").map((c) => c.strategy)).toEqual(["testid", "role", "role", "label", "placeholder", "name", "id", "id"]);
    expect(fieldSelectors("category").map((c) => c.strategy).at(-1)).toBe("text");
    expect(fieldSelectors("category")[0]!.description).toBe('data-testid="catalog-select-dropdown-input"');
    expect(fieldSelectors("photos").every((c) => c.description.includes("file"))).toBe(true);
  });

  it("match field labels in every listing language, anchored at the start", () => {
    for (const label of ["Title", "Titel", "Titre", "Pavadinimas", "Pealkiri", "Titolo", "Título", "Tytuł"]) expect(labelPattern("title").test(label)).toBe(true);
    expect(labelPattern("title").test("Subtitle")).toBe(false);
    for (const label of ["Condition", "Zustand", "État", "Būklė", "Stan"]) expect(labelPattern("condition").test(label)).toBe(true);
    expect(labelPattern("description").test("Describe your item")).toBe(true);
  });

  it("never treat the publish button as Save draft", () => {
    for (const t of ["Upload", "Publish", "Hochladen", "Įkelti", "Opublikuj", " Post "]) expect(isPublishButtonText(t)).toBe(true);
    for (const t of ["Save draft", "Als Entwurf speichern", "Enregistrer le brouillon", "Upload draft"]) expect(isPublishButtonText(t)).toBe(false);
  });
});

const browserPath = detectBrowser();

describe.skipIf(!browserPath)("selector fallbacks against a local mock form in headless Chrome (never Vinted)", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: browserPath!, headless: true });
  });
  afterAll(async () => browser?.close());

  const planFor = async (itemId: string) => {
    await approve([itemId]);
    const s = await store.get(SID);
    return buildListingPlan(store, s, s.items.find((i) => i.id === itemId)!, "https://www.vinted.com");
  };

  const withPage = async <T>(fn: (page: import("playwright-core").Page) => Promise<T>): Promise<T> => {
    const context = await browser.newContext();
    try {
      return await fn(await context.newPage());
    } finally {
      await context.close();
    }
  };

  it("uses data-testid when present and reports it per field", async () => {
    const plan = await planFor("it-0");
    const report = await withPage(async (page) => {
      await loadMockForm(page, { options: mockOptionsForPlan(plan) });
      const r = await fillListingForm(page, plan);
      expect(await page.getByTestId("title--input").inputValue()).toBe("Test item 1");
      expect(await page.evaluate(() => (globalThis as any).__published)).toBe(false);
      return r;
    });
    expect(report.captcha).toBe(false);
    const byField = Object.fromEntries(report.fields.map((f) => [f.field, f]));
    for (const f of ["title", "description", "price", "category", "brand", "size", "condition"]) expect(byField[f]!.strategy).toBe("testid");
    expect(byField.title!.status).toBe("filled");
    expect(byField.category!.status).toBe("selected");
    expect(byField.photos).toMatchObject({ status: "filled", value: "3 file(s)" });
    expect(report.notes.filter((n) => /fallback|manually|by hand/.test(n))).toEqual([]);
  });

  it("falls back to role / label selectors when the test ids are gone, and says so", async () => {
    const plan = await planFor("it-1");
    const { report, values } = await withPage(async (page) => {
      await loadMockForm(page, { testIds: false, options: mockOptionsForPlan(plan) });
      const r = await fillListingForm(page, plan);
      const values = await page.evaluate(() => {
        const doc = (globalThis as any).document;
        return Object.fromEntries([...doc.querySelectorAll("input:not([type=file]), textarea")].map((el: any) => [el.id, el.value]));
      });
      expect(await page.evaluate(() => (globalThis as any).__published)).toBe(false);
      return { report: r, values };
    });
    expect(values).toMatchObject({ t: "Test item 2", d: "A lovely test item number 2.", p: "11.00", "dd-brand": "Acme", "dd-size": "M", "dd-condition": "Very good", "dd-category": "Women > Clothing > Dresses" });
    const byField = Object.fromEntries(report.fields.map((f) => [f.field, f]));
    expect(byField.title).toMatchObject({ status: "filled", strategy: "role" });
    expect(byField.description).toMatchObject({ status: "filled", strategy: "role" });
    expect(byField.condition).toMatchObject({ status: "selected", strategy: "role" });
    expect(byField.title!.selector).toMatch(/role=textbox/);
    expect(report.notes.some((n) => /title: filled via fallback selector \(role\)/.test(n))).toBe(true);
  });

  it("reports unfillable fields with notes for manual completion", async () => {
    const plan = await planFor("it-2");
    const report = await withPage(async (page) => {
      await loadMockForm(page, { options: { ...mockOptionsForPlan(plan), brand: ["Nike"] } });
      await page.evaluate(() => (globalThis as any).document.getElementById("p").closest(".row").remove()); // no price field at all
      return fillListingForm(page, plan);
    });
    const byField = Object.fromEntries(report.fields.map((f) => [f.field, f]));
    expect(byField.price).toMatchObject({ status: "missing", strategy: null });
    expect(byField.price!.note).toMatch(/tried testid: data-testid="price-input--input"/);
    expect(byField.brand).toMatchObject({ status: "failed", strategy: "testid" });
    expect(report.notes).toContain("price: field not found — please fill it manually: 12.00");
    expect(report.notes.some((n) => n.includes('brand: could not auto-select "Acme"'))).toBe(true);
    expect(report.notes.at(-1)).toMatch(/Complete by hand: brand, price\. Then review everything and click Upload yourself/);
  });

  it("stops at a CAPTCHA without touching anything", async () => {
    const plan = await planFor("it-0");
    const { report, title } = await withPage(async (page) => {
      await loadMockForm(page, { captcha: true, options: mockOptionsForPlan(plan) });
      const r = await fillListingForm(page, plan);
      return { report: r, title: await page.getByTestId("title--input").inputValue() };
    });
    expect(report.captcha).toBe(true);
    expect(title).toBe("");
    expect(report.fields.every((f) => f.status === "skipped")).toBe(true);
    expect(report.notes[0]).toMatch(/never solves or bypasses/);
  });

  it("the mock form blocks all network and the preview screenshot fills it (PNG per item)", async () => {
    await approve(["it-0", "it-2"]);
    const preview = buildListingPreview(store, await store.get(SID));
    const out = path.join(dir, "shots");
    const shots = await screenshotPreviewForms(preview, out, { browser });
    expect(shots.map((s) => path.basename(s.file))).toEqual(["form-01-it-0.png", "form-03-it-2.png"]);
    for (const shot of shots) {
      expect(readFileSync(shot.file).subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      expect(shot.published).toBe(false);
      expect(shot.report.fields.filter((f) => f.status === "missing" || f.status === "failed")).toEqual([]);
    }
    // Requests to anything (e.g. Vinted) are aborted inside the mock page.
    const blocked = await withPage(async (page) => {
      await loadMockForm(page);
      return page.evaluate(() => fetch("https://www.vinted.com/").then(() => "reached", () => "blocked"));
    });
    expect(blocked).toBe("blocked");
    expect(mockVintedFormHtml()).toContain("MOCK FORM");
  });
});
