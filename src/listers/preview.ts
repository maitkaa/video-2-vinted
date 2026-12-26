import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Session } from "../types/index.js";
import type { WorkspaceStore } from "../store/store.js";
import { assertApproved, findItem, selectApprovedItems, sessionLocale } from "../store/operations.js";
import type { TaxonomyMatch } from "../taxonomy/map.js";
import { nowIso } from "../util/misc.js";
import { buildListingPlan, type ListingPlan } from "./plan.js";

/**
 * Visual dry-run preview: exactly what the browser lister would put into Vinted's upload form, for approved items
 * only — without opening a browser or contacting Vinted. Produced as JSON (`ListingPreview`) and as a self-contained
 * HTML page (photos embedded as data URIs, a CSP that forbids any network access).
 */

export type PreviewFieldHow = "upload" | "type" | "pick" | "manual";

export interface PreviewField {
  field: string;
  label: string;
  /** What would be typed / picked (null = nothing, left for you). */
  value: string | null;
  how: PreviewFieldHow;
  /** e.g. taxonomy confidence, "check in Vinted", "as written by the AI". */
  note: string | null;
  needsReview: boolean;
}

export interface PreviewPhoto {
  /** 1-based upload position. */
  n: number;
  /** Frame file name in the session's frames directory. */
  filename: string;
  file: string;
  exists: boolean;
}

export interface PreviewItem {
  itemId: string;
  index: number;
  title: string;
  photos: PreviewPhoto[];
  fields: PreviewField[];
  manualSteps: string[];
  warnings: string[];
  /** Same validity rule as `list --mode dry-run`: photos present and a title. */
  ready: boolean;
  plan: ListingPlan;
}

export interface ListingPreview {
  kind: "video-2-vinted/listing-preview";
  version: 1;
  sessionId: string;
  sessionName: string;
  generatedAt: string;
  domain: string;
  language: string;
  /** The form that WOULD be filled (never opened by the preview). */
  formUrl: string;
  disclaimer: string;
  items: PreviewItem[];
}

export const PREVIEW_DISCLAIMER =
  "Dry-run preview: nothing was sent to Vinted and no browser was opened. Listing is draft/assisted only — " +
  "the tool fills the form, you review it, solve any CAPTCHA and click Upload yourself.";

const pct = (m: TaxonomyMatch) => `${Math.round(m.confidence * 100)}%`;

function taxNote(m: TaxonomyMatch): string | null {
  if (m.status === "empty") return null;
  if (m.status === "unmapped") return `not in the built-in taxonomy — kept as typed ("${m.original}"), pick it manually in Vinted`;
  return `${m.method}, ${pct(m)}${m.needsReview ? " — check in Vinted" : ""}`;
}

/** The form fields of a plan in fill order, with how each one would be filled. */
export function previewFields(plan: ListingPlan): PreviewField[] {
  const f = plan.fields;
  const t = plan.taxonomy;
  const drop = (field: string, label: string, value: string | null, m: TaxonomyMatch): PreviewField => ({
    field,
    label,
    value,
    how: value ? "pick" : "manual",
    note: value ? taxNote(m) : "no value — choose in Vinted",
    needsReview: !value || m.status === "unmapped" || m.needsReview,
  });
  const fields: PreviewField[] = [
    { field: "photos", label: "Photos", value: `${plan.photos.length} photo(s)`, how: "upload", note: plan.photos.some((p) => !p.exists) ? "some files are missing" : null, needsReview: plan.photos.length === 0 || plan.photos.some((p) => !p.exists) },
    { field: "title", label: "Title", value: f.title, how: "type", note: `${f.title.length}/100 characters`, needsReview: false },
    { field: "description", label: "Description", value: f.description, how: "type", note: `${f.description.length}/2000 characters`, needsReview: !f.description.trim() },
    drop("category", "Category", f.categoryLabel ?? f.category, t.category),
    drop("brand", "Brand", f.brandLabel ?? f.brand, t.brand),
    drop("size", "Size", f.sizeLabel ?? f.size, t.size),
    drop("condition", "Condition", f.localizedConditionLabel ?? f.conditionLabel, t.condition),
    { field: "price", label: "Price", value: `${f.price} ${f.currency}`, how: "type", note: plan.priceComps ? `comps suggestion ${plan.priceComps.min}–${plan.priceComps.max} ${plan.priceComps.currency} (${plan.priceComps.source}, rough guidance)` : null, needsReview: Number(f.price) <= 0 },
  ];
  if (f.colors.length) fields.push({ field: "colors", label: "Colours", value: f.colors.join(", "), how: "manual", note: "optional — pick in Vinted", needsReview: false });
  if (f.materials.length) fields.push({ field: "materials", label: "Materials", value: f.materials.join(", "), how: "manual", note: "optional — pick in Vinted", needsReview: false });
  return fields;
}

export interface PreviewOptions {
  itemIds?: readonly string[];
  domain?: string;
  env?: NodeJS.ProcessEnv;
}

/** Build the preview for a session's approved items (same gate as export / list: unapproved items are refused). */
export function buildListingPreview(store: WorkspaceStore, session: Session, opts: PreviewOptions = {}): ListingPreview {
  const items = selectApprovedItems(session, opts.itemIds);
  assertApproved(items); // second, explicit gate
  const locale = sessionLocale(session, { domain: opts.domain, env: opts.env });
  const previewItems = items.map((item): PreviewItem => {
    const plan = buildListingPlan(store, session, findItem(session, item.id), locale.domain);
    return {
      itemId: item.id,
      index: item.index,
      title: plan.fields.title,
      photos: plan.photos.map((p, i) => ({ n: i + 1, filename: path.basename(p.file), file: p.file, exists: p.exists })),
      fields: previewFields(plan),
      manualSteps: plan.manualSteps,
      warnings: plan.warnings,
      ready: plan.photos.length > 0 && plan.photos.every((p) => p.exists) && plan.fields.title.length > 0,
      plan,
    };
  });
  return {
    kind: "video-2-vinted/listing-preview",
    version: 1,
    sessionId: session.id,
    sessionName: session.name,
    generatedAt: nowIso(),
    domain: locale.domain,
    language: locale.language,
    formUrl: `${locale.domain}/items/new`,
    disclaimer: PREVIEW_DISCLAIMER,
    items: previewItems,
  };
}

export function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Embed a photo as a data URI (self-contained HTML). Missing files render as a placeholder. */
export function dataUriPhoto(photo: PreviewPhoto): string | null {
  if (!photo.exists || !existsSync(photo.file)) return null;
  return `data:image/jpeg;base64,${readFileSync(photo.file).toString("base64")}`;
}

const HOW_LABEL: Record<PreviewFieldHow, string> = { upload: "upload", type: "typed", pick: "picked in dropdown", manual: "you, by hand" };

const STYLE = `
:root{--bg:#f6f7f9;--panel:#fff;--text:#1c2330;--muted:#6b7484;--border:#e2e5ea;--ok:#1f9d55;--warn:#9a6700;--bad:#b42318;--brand:#09787e}
@media (prefers-color-scheme:dark){:root{--bg:#0f1218;--panel:#171b23;--text:#e6e9ef;--muted:#8d96a7;--border:#2a303c;--brand:#2bb5bc}}
*{box-sizing:border-box}body{margin:0;font:15px/1.45 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--text)}
main{max-width:1100px;margin:0 auto;padding:20px}
.banner{border:2px dashed var(--brand);border-radius:12px;padding:12px 16px;margin-bottom:18px;background:var(--panel)}
.banner strong{color:var(--brand)}
.item{background:var(--panel);border:1px solid var(--border);border-radius:12px;padding:16px;margin-bottom:18px}
.item h2{margin:0 0 4px;font-size:1.1rem}.muted{color:var(--muted);font-size:.9em}
.photos{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}
.photos figure{margin:0;position:relative;width:150px}
.photos img,.photos .missing{width:150px;height:150px;object-fit:cover;border-radius:8px;border:1px solid var(--border);display:block}
.photos .missing{display:flex;align-items:center;justify-content:center;color:var(--bad);font-size:.85em}
.photos figcaption{position:absolute;top:6px;left:6px;background:rgba(0,0,0,.65);color:#fff;border-radius:999px;padding:0 8px;font-size:.8em}
table{width:100%;border-collapse:collapse}th,td{text-align:left;vertical-align:top;padding:6px 8px;border-top:1px solid var(--border)}
th{width:120px;color:var(--muted);font-weight:600}td.value{white-space:pre-wrap}td.how{width:150px;color:var(--muted);font-size:.85em}
tr.review td.value{background:rgba(255,193,7,.12)}.note{display:block;color:var(--muted);font-size:.82em}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:.78em;border:1px solid var(--border)}
.badge.ok{color:var(--ok);border-color:var(--ok)}.badge.bad{color:var(--bad);border-color:var(--bad)}
ul.steps li{margin:2px 0}.warn{color:var(--warn)}
`;

export interface RenderPreviewOptions {
  /** How photos are referenced: data URIs (self-contained file) or URLs (served by the local API). */
  photoSrc?: (photo: PreviewPhoto, item: PreviewItem) => string | null;
  /** Extra CSP img-src source (e.g. "'self'" when photos come from the local API). */
  imgSrc?: string;
}

/** Render the preview as one HTML page. All user text is escaped; the CSP blocks scripts and any network access. */
export function renderPreviewHtml(preview: ListingPreview, opts: RenderPreviewOptions = {}): string {
  const photoSrc = opts.photoSrc ?? ((p) => dataUriPhoto(p));
  const csp = `default-src 'none'; img-src data: ${opts.imgSrc ?? ""}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
  const items = preview.items
    .map((item) => {
      const photos = item.photos
        .map((p) => {
          const src = photoSrc(p, item);
          return `<figure>${src ? `<img src="${escapeHtml(src)}" alt="Photo ${p.n}">` : `<div class="missing">missing: ${escapeHtml(p.filename)}</div>`}<figcaption>${p.n}</figcaption></figure>`;
        })
        .join("");
      const rows = item.fields
        .map(
          (f) =>
            `<tr class="${f.needsReview ? "review" : ""}" data-field="${escapeHtml(f.field)}"><th>${escapeHtml(f.label)}</th><td class="value">${f.value === null ? "<em>—</em>" : escapeHtml(f.value)}${f.note ? `<span class="note">${escapeHtml(f.note)}</span>` : ""}</td><td class="how">${HOW_LABEL[f.how]}</td></tr>`,
        )
        .join("");
      const warnings = item.warnings.map((w) => `<li class="warn">⚠ ${escapeHtml(w)}</li>`).join("");
      const steps = item.manualSteps.map((s) => `<li>${escapeHtml(s)}</li>`).join("");
      return `<section class="item" data-item-id="${escapeHtml(item.itemId)}">
<h2>#${item.index + 1} ${escapeHtml(item.title)} <span class="badge ${item.ready ? "ok" : "bad"}">${item.ready ? "ready to fill" : "has problems"}</span></h2>
<div class="muted">${escapeHtml(item.itemId)} · would fill ${escapeHtml(preview.formUrl)} (not opened)</div>
<div class="photos">${photos || '<span class="warn">No photos selected</span>'}</div>
<table>${rows}</table>
${warnings ? `<ul class="steps">${warnings}</ul>` : ""}
<h3 class="muted">You still do by hand</h3><ul class="steps">${steps}</ul>
</section>`;
    })
    .join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeHtml(csp.replace(/\s+;/g, ";"))}">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>Dry-run preview · ${escapeHtml(preview.sessionName)}</title><style>${STYLE}</style></head>
<body><main>
<div class="banner"><strong>DRY-RUN PREVIEW</strong> · ${escapeHtml(preview.disclaimer)}<br>
<span class="muted">Session ${escapeHtml(preview.sessionName)} (${escapeHtml(preview.sessionId)}) · ${preview.items.length} approved item(s) · domain ${escapeHtml(preview.domain)} · labels in ${escapeHtml(preview.language)} · generated ${escapeHtml(preview.generatedAt)}</span></div>
${items}
</main></body></html>
`;
}

/** Write `preview.html` (self-contained) and `preview.json` to `outDir`. Only these two files are (over)written. */
export async function writeListingPreview(preview: ListingPreview, outDir: string): Promise<{ dir: string; htmlFile: string; jsonFile: string }> {
  const dir = path.resolve(outDir);
  await mkdir(dir, { recursive: true });
  const htmlFile = path.join(dir, "preview.html");
  const jsonFile = path.join(dir, "preview.json");
  await writeFile(htmlFile, renderPreviewHtml(preview), "utf8");
  await writeFile(jsonFile, JSON.stringify(preview, null, 2) + "\n", "utf8");
  return { dir, htmlFile, jsonFile };
}

/** Default preview directory: `<exportRoot>/<sessionId>/preview` (exports/ is gitignored). */
export function defaultPreviewDir(sessionId: string, exportRoot = process.env.VIDEO_2_VINTED_EXPORT_DIR || "exports"): string {
  return path.resolve(exportRoot, sessionId, "preview");
}
