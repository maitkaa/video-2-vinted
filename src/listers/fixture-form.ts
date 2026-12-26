import { mkdir } from "node:fs/promises";
import path from "node:path";
import type { Browser, Page } from "playwright-core";
import { AppError } from "../util/errors.js";
import { detectBrowser } from "./browser.js";
import type { ListingPlan } from "./plan.js";
import type { ListingPreview } from "./preview.js";
import { fillListingForm, type FillReport } from "./vinted.js";

/**
 * A local MOCK of a Vinted-style upload form (not Vinted's markup, no Vinted assets). Used by tests and by the
 * optional preview screenshot: the browser filler runs against it exactly as it would against the real form, and
 * the filled mock is screenshotted. Loaded with `page.setContent` and with all network requests blocked, so it can
 * never contact Vinted.
 */
export interface MockFormOptions {
  /** Include Vinted-style data-testid attributes (false = exercise the label/role/name fallbacks). */
  testIds?: boolean;
  /** Show a fake CAPTCHA box (the filler must stop and fill nothing). */
  captcha?: boolean;
  /** Dropdown options. `category` is a list of levels (segments) for a nested picker. */
  options?: { category?: string[][]; brand?: string[]; size?: string[]; condition?: string[] };
}

const json = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");
const attr = (on: boolean, name: string, value: string) => (on ? ` ${name}="${value}"` : "");

export function mockVintedFormHtml(opts: MockFormOptions = {}): string {
  const t = opts.testIds ?? true;
  const options = {
    category: opts.options?.category ?? [["Women", "Men"], ["Clothing", "Shoes"], ["Dresses", "Tops"]],
    brand: opts.options?.brand ?? ["Acme", "Zara"],
    size: opts.options?.size ?? ["S", "M", "L"],
    condition: opts.options?.condition ?? ["New with tags", "Very good", "Good"],
  };
  const dd = (key: string, label: string, testid: string, name: string) =>
    `<div class="row dd"><label for="dd-${key}">${label}</label><input id="dd-${key}" role="combobox" aria-expanded="false" readonly data-key="${key}"${attr(t, "data-testid", testid)}${attr(t, "name", name)} placeholder="Select"><ul role="listbox" hidden></ul></div>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>MOCK upload form (not Vinted)</title>
<style>
body{font:14px system-ui,sans-serif;margin:0;background:#f4f4f4;color:#222}
.mock{background:#7a1f1f;color:#fff;padding:8px 16px;font-weight:600}
form{max-width:720px;margin:16px auto;background:#fff;padding:16px 20px;border-radius:8px}
.row{margin:10px 0;display:flex;flex-direction:column;gap:4px;position:relative}
label{font-weight:600}input,textarea{font:inherit;padding:6px 8px;border:1px solid #bbb;border-radius:4px}
ul[role=listbox]{list-style:none;margin:0;padding:0;border:1px solid #bbb;background:#fff}
li[role=option]{padding:4px 8px;cursor:pointer}li[role=option]:hover{background:#eef}
.thumbs{display:flex;gap:6px;flex-wrap:wrap}.thumbs img{width:90px;height:90px;object-fit:cover;border-radius:4px}
.captcha{border:3px solid #c00;padding:20px;margin:16px auto;max-width:720px;background:#fff}
</style></head><body>
<div class="mock">MOCK FORM — local fixture, not Vinted. Nothing here is sent anywhere.</div>
${opts.captcha ? '<div class="captcha" id="captcha-box">Please verify you are human (fake CAPTCHA)</div>' : ""}
<form id="f" onsubmit="return false">
  <div class="row"><label for="photos">Photos</label><input id="photos" type="file" accept="image/*" multiple${attr(t, "data-testid", "photos")}><div class="thumbs" id="thumbs"></div></div>
  <div class="row"><label for="t">Title</label><input id="t"${attr(t, "data-testid", "title--input")}${attr(t, "name", "title")} placeholder="e.g. White COS jumper"></div>
  <div class="row"><label for="d">Describe your item</label><textarea id="d" rows="5"${attr(t, "data-testid", "description--input")}${attr(t, "name", "description")}></textarea></div>
  ${dd("category", "Category", "catalog-select-dropdown-input", "category")}
  ${dd("brand", "Brand", "brand-select-dropdown-input", "brand")}
  ${dd("size", "Size", "size-select-dropdown-input", "size")}
  ${dd("condition", "Condition", "condition-select-dropdown-input", "status")}
  <div class="row"><label for="p">Price</label><input id="p" inputmode="decimal"${attr(t, "data-testid", "price-input--input")}${attr(t, "name", "price")}></div>
  <div class="row"><button type="button"${attr(t, "data-testid", "upload-form-save-draft-button")} onclick="window.__draftSaved=true">Save draft</button>
  <button type="button" id="publish" onclick="window.__published=true">Upload</button></div>
</form>
<script>
  const OPTIONS = ${json(options)};
  window.__published = false; window.__draftSaved = false;
  document.getElementById("photos").addEventListener("change", (e) => {
    const box = document.getElementById("thumbs"); box.innerHTML = "";
    for (const file of e.target.files) { const img = document.createElement("img"); img.src = URL.createObjectURL(file); box.appendChild(img); }
  });
  document.querySelectorAll(".dd").forEach((dd) => {
    const input = dd.querySelector("input"), ul = dd.querySelector("ul"), key = input.dataset.key;
    let level = 0;
    const show = () => {
      const list = key === "category" ? OPTIONS.category[level] || [] : OPTIONS[key];
      ul.innerHTML = list.map((o) => '<li role="option"></li>').join("");
      ul.querySelectorAll("li").forEach((li, i) => { li.textContent = list[i]; li.addEventListener("click", () => pick(list[i])); });
      ul.hidden = false; input.setAttribute("aria-expanded", "true");
    };
    const close = () => { ul.hidden = true; input.setAttribute("aria-expanded", "false"); };
    const pick = (v) => {
      if (key === "category") {
        input.value = level === 0 ? v : input.value + " > " + v;
        level++;
        if (level < OPTIONS.category.length) return show();
        level = 0;
      } else input.value = v;
      close();
    };
    input.addEventListener("click", () => { level = 0; if (key === "category") input.value = ""; show(); });
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") document.querySelectorAll("ul[role=listbox]").forEach((u) => (u.hidden = true)); });
</script></body></html>`;
}

/** Mock dropdown options that contain the plan's values (plus distractors), as if Vinted offered them. */
export function mockOptionsForPlan(plan: ListingPlan): NonNullable<MockFormOptions["options"]> {
  const f = plan.fields;
  const segments = (f.categoryLabel ?? f.category ?? "").split(/\s*[>/›]\s*/).filter(Boolean);
  const withValue = (v: string | null, extra: string[]) => [...new Set([...(v ? [v] : []), ...extra])];
  return {
    category: segments.length ? segments.map((s, i) => [s, `Other ${i + 1}`]) : [["Other"]],
    brand: withValue(f.brandLabel ?? f.brand, ["Other brand"]),
    size: withValue(f.sizeLabel ?? f.size, ["One size"]),
    condition: withValue(f.localizedConditionLabel ?? f.conditionLabel, ["Satisfactory"]),
  };
}

/** Load the mock form into a page with every network request blocked (the page can't reach Vinted or anything else). */
export async function loadMockForm(page: Page, opts: MockFormOptions = {}): Promise<void> {
  await page.route("**/*", (route) => {
    const url = route.request().url();
    return url.startsWith("blob:") || url.startsWith("data:") ? route.continue() : route.abort();
  });
  await page.setContent(mockVintedFormHtml(opts), { waitUntil: "domcontentloaded" });
}

export interface FixtureScreenshot {
  itemId: string;
  file: string;
  report: FillReport;
  /** Sanity check: the mock's Upload button was never clicked. */
  published: boolean;
}

/**
 * Fill the local mock form for every preview item in headless Chrome and save a PNG per item.
 * Uses a fresh, throw-away browser (not your Vinted profile) and never navigates anywhere.
 */
export async function screenshotPreviewForms(
  preview: ListingPreview,
  outDir: string,
  opts: { executablePath?: string; browser?: Browser } = {},
): Promise<FixtureScreenshot[]> {
  let browser = opts.browser;
  const own = !browser;
  if (!browser) {
    const executablePath = opts.executablePath || detectBrowser();
    if (!executablePath) throw new AppError("No Chrome/Chromium found for the preview screenshot. Install Chrome or set BROWSER_EXECUTABLE_PATH.", 500, "missing_dependency");
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch({ executablePath, headless: true });
  }
  await mkdir(outDir, { recursive: true });
  const shots: FixtureScreenshot[] = [];
  try {
    for (const item of preview.items) {
      const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
      try {
        const page = await context.newPage();
        await loadMockForm(page, { options: mockOptionsForPlan(item.plan) });
        const report = await fillListingForm(page, item.plan);
        const file = path.join(outDir, `form-${String(item.index + 1).padStart(2, "0")}-${item.itemId}.png`);
        await page.screenshot({ path: file, fullPage: true });
        const published = (await page.evaluate(() => (globalThis as { __published?: boolean }).__published)) === true;
        shots.push({ itemId: item.itemId, file, report, published });
      } finally {
        await context.close();
      }
    }
  } finally {
    if (own) await browser.close();
  }
  return shots;
}
