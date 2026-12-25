# video-2-vinted

**Film your stuff once. Review. Approve. List.**

`video-2-vinted` turns **one continuous video** of you placing items on a table one by one into **ready-to-review Vinted listing drafts**: it splits the video into items, picks the sharpest photos of each, asks a vision model *you* choose (bring your own key, or run locally) to draft title/description/brand/size/condition/price, and gives you a local web UI to fix and **approve** everything. Only approved items can be exported or listed, and listing on Vinted is **human-in-the-loop**: the tool fills in the form and *you* click Upload.

- 🎬 **Video → items** with `ffmpeg`/`ffprobe`: deterministic motion segmentation + real sharpness ranking (Laplacian variance)
- 🖼️ **Listing-ready photos**: auto-crop to the item, straighten slightly rotated items, bounded lighting/white-balance normalization. The original frame is always kept
- 🏷️ **Label / tag / barcode zoom crops** sent to the vision model so brand, size and materials come from the label, not a guess
- 📦 **Multi-video batches** and **re-extract** with new options without losing your review work
- 🔑 **BYOK AI vision**: OpenAI, Anthropic, Gemini, Ollama (local), or an offline Mock, all returning a Zod-validated draft
- 🧑‍⚖️ **Local review UI** (React): keep/drop & reorder photos, split/merge items, edit every field, approve/reject
- 🌍 **Listing language & 9 Vinted domains** (lt, ee, de, fr, co.uk, it, es, pl, com): pick the language per session; the AI writes in it and labels follow it
- 🗂️ **Built-in Vinted taxonomy** (offline): category / brand / size / condition mapped deterministically from free text in any supported language, with localized labels, confidence and "check this" flags
- 💡 **Price comps**: offline reference table that always works, plus an optional external provider of your own (with fast timeout and offline fallback). Shown next to the price; never applied behind your back
- 🛡️ **Hard approval gate** in the API *and* in every lister: nothing unapproved is ever exported or listed
- 🛍️ **Assisted Vinted listing** via Playwright with your own logged-in browser profile, or **export** folders for manual upload
- 💾 Everything stays on your machine in a plain JSON workspace

> Not affiliated with or endorsed by Vinted. Read the [Terms of Service & safety](#vinted-terms-of-service--safety) section before using the browser lister.

---

## Workflow

```
 ┌────────────┐   ingest    ┌──────────────────────┐  analyze   ┌──────────────────┐
 │ one video  │ ──────────▶ │ items + sharpest     │ ─────────▶ │ AI listing draft │
 │ (phone)    │  ffmpeg     │ frames per item      │  BYOK AI   │ per item (Zod)   │
 └────────────┘             └──────────────────────┘            └────────┬─────────┘
                                                                          │ review (web UI)
                                                                          ▼
           ┌───────────────────────────┐   approved only   ┌──────────────────────────┐
           │ export/  01.jpg 02.jpg …  │ ◀──────────────── │ edit · split · merge ·   │
           │ listing.md  listing.json  │                   │ reorder · ✓ approve      │
           └───────────────────────────┘                   └────────────┬─────────────┘
                                                                        │ approved only
                                                                        ▼
                                                    ┌──────────────────────────────────┐
                                                    │ Vinted (assisted): form filled,  │
                                                    │ YOU review + click Upload        │
                                                    └──────────────────────────────────┘
```

**Filming tips:** fixed phone (tripod/stack of books), good light, plain table. Put an item down, take your hands away, hold still **~2 seconds**, then swap to the next item. Flip or rotate an item between holds if you want more angles (each hold becomes an item; merge them in the UI).

## Quickstart

Requirements: **Node ≥ 20.12**, **pnpm**, **ffmpeg + ffprobe** on your `PATH`, and (for the Vinted lister) Google Chrome or Chromium.

```bash
pnpm install
cp .env.example .env          # optional: add an API key for the provider you want

# 1. Extract items from your video (+ draft listings with the offline mock provider)
pnpm cli ingest ~/Videos/haul.mp4 --analyze --provider mock --domain https://www.vinted.lt
#    …or several videos at once (one batch, one session per video)
pnpm cli ingest ~/Videos/haul-1.mp4 ~/Videos/haul-2.mp4 --batch "Spring clear-out"

# 2. Review & approve in the browser
pnpm build && pnpm cli review   # → http://127.0.0.1:5174

# 3a. Export approved items as folders (photos + copy-paste text)
pnpm cli export

# 3b. …or list them on Vinted with you in the loop
pnpm cli login --domain https://www.vinted.lt     # once: log in manually in the real browser window
pnpm cli list --mode dry-run                      # see exactly what would be filled
pnpm cli list --mode assisted                     # fills each form; you check it and click Upload
```

After `pnpm build`, the CLI is also available as `node dist/cli/index.js` (or `video-2-vinted` once installed / linked with `pnpm link --global`).

## CLI reference

Global option: `--data-dir <dir>` (default `$VIDEO_2_VINTED_DATA_DIR` or `./.video-2-vinted`). Commands that take `--session` default to the most recent session.

| Command | What it does | Key options |
|---|---|---|
| `ingest <video...>` | Probe, segment, extract the sharpest frames, then crop/straighten/normalize them and cut label crops. Several videos (or `--batch`) → one batch, one session per video; a failing video doesn't stop the others | `--name`, `--batch [name]`, `--min-stable-sec 1.5`, `--motion-threshold 0.06`, `--max-frames 5` (max photos per item, 1–20), `--sample-fps 4`, `--no-merge-similar`, `--no-crop`, `--no-straighten`, `--no-normalize`, `--no-label-crops`, `--crop-margin 0.08`, `--max-straighten-deg 15`, `--max-label-crops 2`, `--analyze`, `--provider`, `--language`, `--currency`, `--domain` (stored on the session), `--comps` |
| `reextract` | Re-run extraction for a session (or single items) with changed options, **preserving review work** ([rules](#re-extract-and-your-review-work)) | `--session`, `--items id1,id2`, `--force`, `--json`, plus every extraction flag of `ingest`. To switch a step back on, use the positive form (`--crop`, `--straighten`, `--normalize`, `--label-crops`, `--merge-similar`). Only flags you pass change; everything else keeps the session's current options |
| `batches [batchId]` | List batches, or show the per-video status and errors of one batch | `--json` |
| `analyze` | Draft listings with a vision provider | `--session`, `--provider`, `--model`, `--scope unanalyzed\|pending\|all` (default `pending`), `--items id1,id2`, `--language` (one of the [listing languages](#listing-language-and-domains); stored on the session), `--currency`, `--domain`, `--concurrency`, `--comps` (also store a price suggestion per item) |
| `locale` | Show or set a session's listing domain / language / currency | `--session`, `--domain vinted.de`, `--language de`, `--currency EUR`, `--clear`, `--json` |
| `taxonomy` | Show how a session's items map onto the [built-in taxonomy](#built-in-vinted-taxonomy), map free text, or list the categories | `--session`, `--category "Robe midi"`, `--brand`, `--size`, `--condition`, `--language`, `--domain`, `--list`, `--json` |
| `price` | [Price suggestions](#price-comps) for a session's items (stored, not applied), or free-form | `--session`, `--items`, `--apply` (only prices you haven't edited), `--json`; free-form: `--category`, `--brand`, `--condition`, `--currency`, `--domain` |
| `review` | Start the local API + review UI | `--port 5174`, `--host 127.0.0.1`, `--no-open` |
| `login` | Open a visible browser on the Vinted domain to log in once (Google/Apple/2FA fine) | `--domain`, `--profile-dir`, `--browser` |
| `list` | List **approved** items on Vinted | `--session`, `--mode assisted\|draft\|dry-run` (default `assisted`), `--domain`, `--items`, `--profile-dir`, `--browser`, `--json` |
| `export` | Export **approved** items to `exports/<sessionId>/<NN>-<slug>/` | `--session`, `--out ./exports`, `--items`, `--keep-status` |
| `status` | List sessions, or the items of one session (photo and label-crop counts) | `--session`, `--json` |

### Listing modes

| Mode | Browser | What happens |
|---|---|---|
| `dry-run` | none | Validates approved items, checks every photo file exists, prints the structured plan for `<domain>/items/new` |
| `assisted` *(default)* | visible | Uploads photos, fills title/description/price, best-effort category/brand/size/condition, then **pauses**. You fix anything flagged, solve any CAPTCHA, click **Upload** yourself, and confirm in the terminal (`Enter` = uploaded, `s` = skip, `q` = stop). Confirmed items become `listed`. |
| `draft` | visible | Fills the form and clicks **Save draft** if it exists. Never publishes. |

From the web UI, assisted/draft runs as a background job: an item counts as submitted when the tab leaves `/items/new`, and as skipped if you close the tab.

## BYOK providers & environment variables

Keys are read from the environment (or `./.env`, which the CLI loads automatically). They are sent only to the provider you pick and are never logged or stored in the workspace.

| Variable | Default | Purpose |
|---|---|---|
| `VIDEO_2_VINTED_PROVIDER` | `mock` | Default provider: `mock`, `openai`, `anthropic`, `gemini`, `ollama` |
| `OPENAI_API_KEY` | – | OpenAI key |
| `OPENAI_MODEL` | `gpt-4o-mini` | OpenAI model |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | Any OpenAI-compatible endpoint |
| `ANTHROPIC_API_KEY` | – | Anthropic key |
| `ANTHROPIC_MODEL` | `claude-3-5-sonnet-latest` | Anthropic model |
| `GEMINI_API_KEY` | – | Google Gemini key (sent as a header, never in the URL) |
| `GEMINI_MODEL` | `gemini-2.0-flash` | Gemini model |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Local Ollama server (images never leave your machine) |
| `OLLAMA_MODEL` | `llama3.2-vision` | Ollama vision model |
| `VINTED_DOMAIN` | `https://www.vinted.com` | Default Vinted country site when a session has no domain of its own; also sets default language/currency (e.g. `vinted.lt` → `lt`/`EUR`, `vinted.pl` → `pl`/`PLN`) |
| `VIDEO_2_VINTED_PRICE_COMPS_URL` | – | Optional external [price-comps](#price-comps) endpoint (your own service). Unset = offline reference table only, no network |
| `VIDEO_2_VINTED_PRICE_COMPS_KEY` | – | Optional bearer token for that endpoint (only sent over https or to localhost; never logged or shown in the UI/API) |
| `VIDEO_2_VINTED_PRICE_COMPS_TIMEOUT_MS` | `3000` | Timeout for the external provider (250–15000 ms); after it, the offline helper answers |
| `VINTED_PROFILE_DIR` | `~/.config/video-2-vinted/browser-profile` | Persistent browser profile (your Vinted login lives here) |
| `BROWSER_EXECUTABLE_PATH` | auto-detect | Chrome/Chromium path (auto-detects common Linux/macOS/Windows locations) |
| `VIDEO_2_VINTED_DATA_DIR` | `./.video-2-vinted` | Workspace directory |
| `VIDEO_2_VINTED_EXPORT_DIR` | `./exports` | Export root |
| `FFMPEG_PATH` / `FFPROBE_PATH` | `ffmpeg` / `ffprobe` | Custom binaries |

Model ids go stale as providers retire models. If a provider answers 404 / "model not found", set the matching `*_MODEL` variable to a current model.

Every provider's output is normalized and validated in code, not just asked for in the prompt:

- `title` trimmed to a single line, max **100** chars (never empty); `description` max **2000** chars
- `condition` ∈ `new_with_tags | new_without_tags | very_good | good | satisfactory` (synonyms like "like new" and localized labels like "Sehr gut", "Très bon état", "Labai geras" are mapped)
- `proposedPrice` `{ min, recommended, max, currency }`: non-negative, rounded to cents, and **auto-ordered** so `min ≤ recommended ≤ max`
- `confidence` clamped to 0..1; `colors` / `materials` / `flaws` deduplicated string lists

## How extraction works

1. **Probe:** `ffprobe` reads duration, fps, resolution and rotation.
2. **Motion:** `ffmpeg` decodes the video at `sampleFps` (default 4) into tiny 96-px grayscale frames. Its stdout is **streamed chunk by chunk** and reassembled into frames as it arrives (no whole-output buffer, no output size limit). TypeScript computes the **normalized mean absolute difference** between consecutive frames on the fly. It's deterministic and doesn't depend on ffmpeg's scene-detection filters.
3. **Segmentation:** an item is a run where motion stays below `motionThreshold` (default **0.06**) for at least `minStableSec` (default **1.5 s**). Runs are also split if they slowly drift more than `driftThreshold` (0.12) from their first frame. Neighbouring runs that look identical (a hand briefly passing over the same item) are merged.
4. **Sharpness:** for every item, `candidatesPerItem` (12) frames are extracted as JPGs, and each is scored with the **variance of the Laplacian** on an ffmpeg-decoded grayscale copy. Out-of-focus and motion-blurred frames score low. The `maxFrames` (**max photos per item**, default 5) sharpest frames are kept, spread out in time, sharpest first (best cover photo). The rest are deleted.

5. **Photo processing** (each kept frame, all switchable, see below). The untouched frame stays on disk as `originalFilename`. A processed variant (`*-proc.jpg`) is written only if something changed, and becomes the photo that is reviewed, exported and listed. You can switch any photo back to its original in the UI (✨ processed / ◻ original) or via the API (`frameVariants`).
6. **Label crops:** the first two photos of each item are scanned for labels, tags and barcodes. Zoomed crops are saved as extra frames with `role: "label"`.

### Long videos and long still shots

Videos of 30–60+ minutes and items that stay in frame for minutes are fine:

- **Constant memory for motion analysis.** Frames are processed one at a time as ffmpeg produces them. Only the previous frame, the current run's first frame, the per-sample motion numbers and the segments found so far are kept. For `mergeSimilar` (comparing the middle frames of neighbouring runs), the frames from the last segment's middle onwards are retained, within an explicit **32 MiB budget** (≈ 6,400 frames at the default 96-px width, about 25 minutes at 4 fps). Beyond that, the window is thinned by half and the nearest retained frame is used. Inside a still run neighbouring samples are near-identical, so results don't change in practice; below the budget they are identical to processing the whole video in memory.
- **Bounded work per item.** However long an item stays still, exactly `candidatesPerItem` (12) candidate frames are decoded (each with a fast seek), and crop/straighten/normalize and label detection only run on the kept `maxFrames` photos. Re-extract and batch ingest use the same code path, one video at a time.
- Decoding the video once for motion is the only cost that grows with length (ffmpeg's speed).

### Max photos per item

`maxFrames` (default **5**, 1–**20**, Vinted's photo limit) is a hard per-item cap on **listing photos** — the *selected* frames that are exported and uploaded. It is stored on the session (`options.maxFrames`, reported by the API as `photoCap`) and labelled "Max photos per item" in the UI.

| Where | What happens |
|---|---|
| Extraction / re-extract | At most `maxFrames` photos per item, all selected. Session re-extract makes the new value the session's cap. Single-item re-extract may lower it for those items, but can't raise it above the session cap (**422 `photo_cap`**) |
| Merge | All frames are kept in the merged item, but only up to the cap stay **selected**: the sharpest, most time-spread of the frames that were selected (a frame you dropped is never re-selected). The others are **deselected, not deleted**, so no file still referenced is removed and you can swap photos back |
| Split | Each half is trimmed the same way (only matters for items already over the cap) |
| Selecting photos (UI/API) | Selecting a photo that would go over the cap is **refused with 422 `photo_cap`**. Drop one first, or swap in one patch (`frames: [{id: a, selected: false}, {id: b, selected: true}]`). Deselecting is always allowed. The UI shows "n/5 photos selected" and disables "keep" at the cap |
| Export / Vinted plan / AI analysis | Never more than the first `maxFrames` selected photos (also never more than 20) |
| Approval | Blocked while more photos are selected than the cap ("8 photos selected but the max per item is 5") |

**Label crops** (`role: "label"`) are OCR aids, not listing photos: they are unselected by default and don't count. If you select one as a listing photo ("+ photo"), it counts towards the cap like any other photo. Label crops are always sent to the AI, regardless of the cap.

**Older sessions** keep the `maxFrames` they were created with (e.g. 4), or get 5 if it's missing, and load unchanged even if an item has more photos selected than the cap. The cap is applied on the next merge, split or session re-extract (for open items). Until then, export and listing use only the first `maxFrames` selected photos (with a warning in the plan / a note in the export result), and the item can't be (re-)approved until you drop the extra photos. Already-approved items are never changed behind your back: when a session re-extract lowers the cap, they keep their photos, and export/listing use the first `maxFrames`.

Typical values: a still scene scores ~0.000–0.02 motion, and a hand swapping items ~0.15–0.3. If items are missed, lower `--min-stable-sec` or raise `--motion-threshold`. If one item is split in two, use **Merge with next** in the UI (or raise `--min-stable-sec`).

### Photo processing: crop, straighten, normalize

All of it is pure TypeScript on ffmpeg-decoded pixels plus ffmpeg filters. No native image libraries.

| Step | How it works | Bounds & fallbacks | Off switch |
|---|---|---|---|
| **Auto-crop** | Background = per-channel median of a thin border strip (the table). Foreground = colour distance above an adaptive threshold (border noise × 1.6 + 12, at least 28), cleaned with a 3×3 opening. Connected components ≥ 15% of the largest are kept, so a pair of shoes stays together. The crop is the item box plus `cropMargin` (8%) | Skipped with a recorded reason if the border isn't a plain surface, nothing stands out from the table, the item already fills > 90% of the frame, or the item is tiny | `--no-crop` / `crop: false` |
| **Straighten** | Angle of the minimum-area bounding rectangle of the item outline, searched over ±`maxStraightenDeg` (coarse 0.5°, then 0.1° steps). ffmpeg `rotate` fills the corners with the table colour, then detection runs again on the rotated frame before cropping | Ignored if < 0.7°, if the outline is round or irregular (box area barely changes with angle), if the estimate hits the bound, or if the item touches the frame edge | `--no-straighten` / `straighten: false` |
| **Normalize** | Exposure = a pure gain (keeps hue and saturation) that lifts clearly underexposed highlights. Black point only for flat, low-contrast frames, reduced until saturation rises by ≤ 0.06. Gamma only for truly underexposed frames. White balance only against a near-neutral table, as the grey reference. Applied with `colorlevels` + `eq=gamma` | Gain ≤ 1.8, gamma 1–1.35 (never darkens), WB ±8% per channel. Coloured tables (wood) skip WB. Well-exposed shots are left alone. `eq` saturation is never touched | `--no-normalize` / `normalize: false` |
| **Label crops** | Text, care labels and barcodes are small rectangles of dense, high-contrast edges. The photo is tiled; tiles that are much more detailed than the rest of the item (≥ 3× its 75th percentile) are grouped into rectangles and filtered by size, fill, aspect and frame contact. Up to `maxLabelCrops` (2) crops per item, deduplicated across frames, zoomed up to 4× | Nothing happens if no label is found. All-over patterns such as checks or stripes are not labels. Crops are **not** listing photos by default (toggle "+ photo") but are always sent to the AI | `--no-label-crops` / `labelCrops: false` |

What each step did is recorded per frame in `processing` (`crop`, `angleDeg`, `background`, `tone` with the applied values, and human-readable `notes`, including why a step was skipped). Hover a photo in the UI to see the notes. If processing fails for any reason, the original frame is kept and the reason is recorded.

**Label OCR in drafts:** label crops are sent *after* the photos, and the prompt tells the model to read brand, size and material composition from them and copy legible text verbatim. The result is stored in the draft's optional `labelInfo` (`text`, `brand`, `size`, `materials`, `barcode`). Older sessions without it stay valid (`labelInfo: null`).

### Batches

`ingest a.mp4 b.mp4 …` (or `POST /api/batches`, or picking several files in the UI) creates a **batch**: one normal session per video, each tagged with `batchId`, plus a record in `batches/<batchId>.json` with per-video status (`queued → running → done | failed`), item counts and errors. Videos are processed one at a time, and a broken video only fails its own entry. Existing single-video sessions are unaffected.

### Re-extract and your review work

`reextract` (CLI), `POST /api/sessions/:id/reextract` (API) or **⟳ Re-extract…** (UI) re-runs extraction on the session's source video with changed options. It never silently drops review work:

- **Approved, listed and exported items are frozen.** Their frames, draft, edits and status stay exactly as they are, and newly detected segments that overlap them are discarded.
- **Other items are matched to the new segments by time overlap** (one-to-one, best overlap first, ≥ 50% of the shorter interval). A matched item keeps its **id, status, AI draft, edits and lister results**. Only its time range and photos are replaced.
- **New segments** become new `pending` items. **Unmatched items without review work** (pending, no draft, no edits) are removed.
- **Unmatched items with review work** (a draft, edits, `rejected`, or lister results) block the run with **409 `reextract_conflict`**, which lists those items. Approve them first, re-extract single items instead, or pass `--force` / `force: true` (UI: "Remove them and re-extract anyway") to remove them. Forced removals are logged.
- **Single items** (`--items`, `itemIds`, or **⟳ Re-extract photos** on a card) re-pick and re-process the photos inside the item's current time range. Segmentation options don't apply there. The draft and edits are kept, but an **approved item goes back to `pending`** because its photos changed and must be re-approved. Listed/exported items are refused.
- Option overrides are partial. Only the fields you pass change; the merged options are saved on the session (session mode only). Replaced frame files are deleted once no item references them.
- Max photos per item: session mode applies the new `maxFrames` as the session's cap; single items can use a lower `maxFrames` but not a higher one than the session cap (422 `photo_cap`). See [Max photos per item](#max-photos-per-item).

## Listing language and domains

Each session has an optional **locale** (`domain`, `language`, `currency`). Whatever isn't chosen comes from the domain: request hints → the session's choices → `$VINTED_DOMAIN` → `vinted.com`.

| Domain | Language | Currency |
|---|---|---|
| `vinted.lt` | `lt` Lithuanian | EUR |
| `vinted.ee` | `et` Estonian | EUR |
| `vinted.de` | `de` German | EUR |
| `vinted.fr` | `fr` French | EUR |
| `vinted.co.uk` | `en-GB` English (UK) | GBP |
| `vinted.it` | `it` Italian | EUR |
| `vinted.es` | `es` Spanish | EUR |
| `vinted.pl` | `pl` Polish | PLN |
| `vinted.com` | `en` English (US) | USD |

- **Choosing:** `--language` / `--domain` on `ingest` and `analyze`, `video-2-vinted locale`, `hints.language` in the API, `PATCH /api/sessions/:id { locale }`, or the 🌍 domain + language selectors in the UI. Explicit choices are stored on the session, so later analyses, taxonomy labels, exports and the lister all use them.
- **Validation:** an explicit language must be one of `en, en-GB, lt, et, de, fr, it, es, pl` (case and region are normalized: `EN_gb` → `en-GB`, `de-DE` → `de`). Anything else is rejected (CLI error / API 400 `validation_error`).
- **What it changes:** the language is passed to the vision provider (the prompt names it, e.g. `"de" (German)`), so title, description, colours, materials and flaws are written in it. Taxonomy labels (category path, condition, "one size", kids' ages) use it as well. Changing the language later doesn't rewrite existing drafts: run **Analyze** again.
- Other Vinted domains (e.g. `vinted.nl`) still work. The AI writes in the domain's language, and taxonomy labels fall back to English.
- Older sessions have no `locale` and behave as before (domain defaults from `$VINTED_DOMAIN`).

## Built-in Vinted taxonomy

The AI's free-text `category`, `brand`, `size` and `condition` are mapped onto a **built-in, offline taxonomy** shipped in the repo (`src/taxonomy/`):

- **Categories:** a department › group › type tree (women, men, kids, home, entertainment; 68 entries, 55 leaf categories) with labels in all nine languages, e.g. `women/clothing/dresses` = "Damen > Kleidung > Kleider" = "Moterims > Drabužiai > Suknelės". UK wording differs where it should ("Trainers" vs US "Sneakers").
- **Brands:** 160 commonly resold brands with aliases (`levis`, `H & M`, `tnf`, …) and a rough price tier.
- **Sizes:** letter sizes (XXXS–5XL), one size, EU/UK clothing numbers, jeans W/L, EU/UK/US shoe sizes, kids' ages (months/years) and kids' heights (cm). The mapped category decides what a bare number means ("42" is a shoe size under Shoes, an EU clothing size under Clothing).
- **Conditions:** Vinted's five conditions with their usual label per language.

**Matching is deterministic** (no AI, no network): text is normalized (case, accents, punctuation), then matched on exact localized paths, labels and synonyms in any supported language, light plural stemming and Levenshtein fuzzy matching for typos. Each field gets a result with the stable internal `key`, the localized `label`, a `confidence` (0–1), the `method` (`exact`, `label`, `synonym`, `alias`, `partial`, `fuzzy`, `parsed`, `context`, `enum`) and `needsReview`. The **original text is always kept**. Nothing matched → `status: "unmapped"` and flagged for review. Ambiguous matches (e.g. "Trainers" without women's/men's) and confidence below 0.75 are flagged too, with alternatives where useful.

Where it shows up:

| Place | What you get |
|---|---|
| Review UI | A chip under brand / size / category (✓ mapped, ≈ check, ⚠ unmapped) with the localized label and confidence. Condition options and category suggestions are in the session's language. A hint lists fields to check in Vinted |
| API | `items[].taxonomy` in every session response; `GET /api/taxonomy`, `POST /api/taxonomy/map` |
| Export | `listing.json` → `taxonomy` + `locale`; `listing.md` → a "Vinted taxonomy" section |
| Assisted lister / dry-run plan | `plan.taxonomy`, `fields.categoryLabel` / `brandLabel` / `sizeLabel` / `localizedConditionLabel` (what the form filler types into Vinted's pickers), plus a manual step for every unmapped or low-confidence field. `fields.conditionLabel` stays English for compatibility |
| CLI | `video-2-vinted taxonomy` |

> **Honesty note:** this is a best-effort taxonomy for **drafting**, modelled on how Vinted's catalog is commonly organised. It is **not** an official Vinted catalog export, and it was **not** built by scraping Vinted. Vinted's real catalog ids aren't public or stable, so the keys are internal slugs (`women/clothing/dresses`, `brand:levis`, `shoe_eu:42`), never made-up numeric ids. Labels are the usual wording in each language but may differ from Vinted's current UI. Always confirm category, brand and size in Vinted's own pickers. The approval gate is unchanged: mapping never approves, lists or blocks anything.

## Price comps

`PriceCompsProvider` (`src/pricing/`) suggests `min / recommended / max` for an item from its taxonomy category, brand and condition, with a `reasoning`, `confidence` and `source`.

- **Offline helper (default, always works, no network):** a small bundled table of typical second-hand price ranges in EUR per category (good condition, mid-market brand). It is adjusted by condition (new with tags ×1.5 … satisfactory ×0.65), brand tier (budget ×0.7, premium ×1.6, luxury ×4, unknown brand ×1, no brand ×0.9) and converted with **fixed** reference rates (GBP, PLN, USD, …). Results are rounded to sensible listing prices and are fully deterministic.
  > The table is hand-picked **rough guidance, not live market data**, and not scraped from Vinted. Treat it as a sanity check.
- **External provider (optional, bring your own):** set `VIDEO_2_VINTED_PRICE_COMPS_URL` (and optionally `…_KEY`, `…_TIMEOUT_MS`). It's only used when configured. It gets `POST` JSON `{ category, categoryKey, brand, condition, currency, language, domain, title }` and must answer `{ min, recommended, max, currency?, comps?, confidence?, reasoning?, source? }` (or the same under `suggestion`). It times out after 3 s by default. On **any** problem (timeout, HTTP error, bad JSON, wrong currency, invalid URL, key over plain http to a non-local host) the offline helper answers instead, and `fallbackReason` says why. The key is never logged, returned or shown, and `/api/health` only reports `priceComps.external: true`.
- **Never overwrites your price:** suggestions are stored on the item (`priceComps`) and shown next to the price field with their source. **Apply** copies them into the form, and nothing is saved until you click Save. `price --apply` / `POST …/price-comps { apply: true }` only fill prices you haven't edited yourself. Applying is a normal edit, so an approved item goes back to `pending`. Storing a suggestion changes neither price nor status.
- **Where:** `💡 Suggest price` per item and `💡 Suggest prices` for the session in the UI; `video-2-vinted price`, `analyze --comps`; the API endpoints below. Exports include the last suggestion.

## Review UI & REST API

`pnpm cli review` serves the built UI and a local REST API on `127.0.0.1:5174`. For UI development, `pnpm dev` runs the API (watch mode) on `:5174` and the Vite dev server on `:5173`, which proxies `/api`.

| Method & path | Purpose |
|---|---|
| `GET /api/health` | Version, configured providers, detected browser |
| `GET /api/sessions` · `GET /api/sessions/:id` | Session summaries · full session (`photoCap` = max photos per item; `resolvedLocale` = effective domain/language/currency; items include the effective `listing`, `approvalProblems`, `taxonomy` and the last `priceComps` suggestion) |
| `PATCH /api/sessions/:id` | `{ name?, locale?: { domain?, language?, currency? } }`: set the listing locale (`null` clears a field back to the domain default; unsupported language → 400) |
| `GET /api/taxonomy?language=de` (or `?domain=vinted.de`) | Built-in taxonomy: supported languages and domains, localized categories, conditions, size systems, brands |
| `POST /api/taxonomy/map` | `{ category?, brand?, size?, condition?, language?, domain? }` → mapping (key, localized label, confidence, method, needsReview) |
| `POST /api/sessions/:id/items/:itemId/price-comps` | Suggest a price for one item; stored as `priceComps`, price and status unchanged (400 if the item has no listing yet) |
| `POST /api/sessions/:id/price-comps` | `{ itemIds?, apply? }`: suggestions for many items; `apply` only fills prices you haven't edited |
| `POST /api/price-comps` | Free-form `{ category?, brand?, condition?, currency?, domain?, language?, title? }` → suggestion |
| `POST /api/sessions/ingest` | `multipart/form-data` (`video` file **or** `path`, plus `options`/`hints` JSON, `analyze`, `provider`, `name`) or JSON `{ path, options, analyze, provider, hints }` |
| `POST /api/sessions/:id/analyze` | `{ provider?, model?, scope?, itemIds?, hints?: { language?, currency?, domain?, notes? }, comps? }` (explicit hints are stored as the session locale; `comps: true` also stores a price suggestion per item) |
| `PATCH /api/sessions/:id/items/:itemId` | `{ fields?, status?: pending\|approved\|rejected, frames?: [{id, selected}], frameOrder?: [ids], moveFrame?: {id, delta}, frameVariants?: [{id, variant: processed\|original}] }` (switching a photo variant re-pends an approved item; selecting more photos than `photoCap` → **422 `photo_cap`**) |
| `POST /api/sessions/:id/reextract` | `{ options?: {…partial extraction options}, itemIds?, force? }` → `{ session, mode, updated, added, removed, frozen }`; **409 `reextract_conflict`** with the at-risk items in `details` |
| `POST /api/batches` | Multi-video ingest. `multipart/form-data` (`video` × n and/or `path` × n, plus `options`/`hints` JSON, `analyze`, `provider`, `name`, `wait`) or JSON `{ paths: [...], options?, analyze?, provider?, hints?, name?, wait? }`. Returns `202 { batch }` and processes in the background (`wait: true` → `201` when finished) |
| `GET /api/batches` · `GET /api/batches/:id` | Batch records · one batch with per-video status/errors and the summaries of its finished sessions |
| `POST /api/sessions/:id/items/:itemId/split` | `{ atFrameIndex }` or `{ atSec }`; the frames from that point on become a new item |
| `POST /api/sessions/:id/items/merge` | `{ itemIds: [a, b] }` (adjacent items only; the merged selection is capped at `photoCap`) |
| `POST /api/sessions/:id/export` | Export approved items (`{ itemIds?, keepStatus? }`); **400** if none are approved or any requested item isn't |
| `POST /api/sessions/:id/list` | `{ mode: dry-run\|assisted\|draft, domain?, itemIds? }` (domain defaults to the session's); same gate. Dry-run returns the plan (with taxonomy and localized labels), browser modes return `202 { job }` |
| `GET /api/jobs/:jobId` | Poll a browser listing job |
| `GET /api/sessions/:id/frames/:filename` | Frame JPGs (processed, original and label crops) |

Extraction `options` accept: `minStableSec`, `motionThreshold`, `driftThreshold`, `maxFrames` (max photos per item, integer 1–20, default 5; out of range → 400 `validation_error` on ingest, batch ingest and re-extract), `sampleFps`, `candidatesPerItem`, `analysisWidth`, `sharpnessWidth`, `mergeSimilar`, `crop`, `cropMargin`, `straighten`, `maxStraightenDeg`, `normalize`, `labelCrops`, `maxLabelCrops`.

Review rules: approving requires a title, a description, a price > 0 and at least one, but no more than `photoCap`, selected photos. Editing an approved item sends it back to `pending`. Listed/exported items are locked until you set them back to pending.

## Architecture

```
src/
  types/      Zod schemas + types (session, item, frame, listing draft, lister results) and normalization
  store/      JSON workspace store (atomic temp-file + rename writes, per-session locking) + review operations
  pipeline/   ffprobe/ffmpeg runner, motion segmentation, Laplacian sharpness, ingest, batches, re-extract,
              image analysis (detect.ts crop/skew, tone.ts normalization, labels.ts tag detection, enhance.ts)
  providers/  VisionProvider interface, fetch-based OpenAI/Anthropic/Gemini/Ollama adapters, Mock, analyze
  taxonomy/   built-in offline Vinted taxonomy (categories, brands, sizes, conditions × 9 languages) + deterministic matcher
  pricing/    PriceCompsProvider: offline reference table, optional external HTTP provider, fallback, session helpers
  listers/    ListingAdapter interface, Export adapter, Playwright Vinted lister, runner (gate + status updates)
  server/     Hono REST API + static UI serving (@hono/node-server)
  cli/        commander CLI
web/          React + Vite review UI
tests/        Vitest: real ffmpeg pipeline + photo processing, batches/re-extract, providers, REST API, listers (incl. headless-Chrome form fill),
              taxonomy mapping, price comps (mocked fetch, never real network), locale/language API + CLI
```

Workspace layout (`.video-2-vinted/`, gitignored):

```
sessions/<sessionId>/session.json     # items, frames, AI drafts, user edits, statuses, lister results, logs
sessions/<sessionId>/frames/*.jpg     # kept frames: originals, *-proc.jpg processed variants, label-*.jpg crops
sessions/<sessionId>/source.mp4       # only for uploaded videos (local-path ingests are referenced in place)
batches/<batchId>.json                # multi-video batch records (per-video status and errors)
```

**Adding a marketplace or the official Vinted Pro API:** implement `ListingAdapter` (`name`, `mode`, `listItems(ctx, items)`), call `assertApproved(items)` first, and run it through `runLister()`. You get the gate, result logging and status transitions for free.

## Vinted Terms of Service & safety

Please read this honestly:

- **Vinted's Terms of Service restrict automated access, bots and scraping.** Fully automated mass-posting can get your account limited or banned, and it hurts the marketplace. This project deliberately does **not** do that.
- **Human-in-the-loop by design.** The default `assisted` mode only does what you'd do by hand: it opens *your own* logged-in browser, attaches the photos you approved and types the text you approved. **You** review every form, solve any CAPTCHA, and click Upload. It never auto-publishes, never bypasses CAPTCHAs or bot detection, and handles one item at a time at human pace.
- **Two gates.** Items must be explicitly `approved` in the review UI. The API *and* each lister refuse anything else, so nothing you haven't reviewed can be posted.
- **Your login stays yours.** You log in manually in a real browser window. Cookies live only in your local browser profile (`~/.config/video-2-vinted/browser-profile`). The tool never sees or stores your password.
- **No scraping for data.** The taxonomy and the price reference table are built-in, hand-made data. The tool never crawls Vinted for categories or prices. If you plug in an external price-comps service, make sure it gets its data legitimately.
- **Accuracy is your responsibility.** AI drafts can be wrong about brands, sizes, materials or flaws. Check every listing. Misdescribed items lead to disputes.
- **Vinted's markup changes.** Form selectors are best-effort, and anything that can't be filled is flagged so you can do it by hand. If you prefer zero browser automation, use `export` and upload manually.

If you're unsure whether your use complies with Vinted's terms in your country, use `export` mode.

## Development

```bash
pnpm typecheck   # backend + tests + web
pnpm test        # Vitest (needs ffmpeg; the browser test runs if Chrome/Chromium is found)
pnpm build       # dist/ (CLI + server) and dist/web/ (UI)
pnpm dev         # API on :5174 (watch) + Vite on :5173
```

The pipeline tests generate a synthetic video with ffmpeg on the fly: three textured "items" held still, with a short defocused stretch and fast-moving "hand" transitions. The tests assert that exactly 3 items are found and that blurred frames are never kept. The photo-processing tests render tabletop scenes with known item rotation, offset, dim lighting and a barcode-style care label. They assert crop bounds, the straightening angle (and that the result is straight), the normalization effect (brighter, same hue, no extra saturation), label-crop detection, and graceful fallbacks. Batch/re-extract tests cover per-video errors, preserved ids/drafts/edits/statuses, frozen approved items, the 409 conflict and V1 session compatibility.

## License

[MIT](LICENSE) © 2026 Mait Kaasik
