# video-2-vinted

[![CI](https://github.com/maitkaa/video-2-vinted/actions/workflows/ci.yml/badge.svg)](https://github.com/maitkaa/video-2-vinted/actions/workflows/ci.yml)

> **Work in progress:** This project is under active development and is still being tested with real videos and Vinted listings. Expect rough edges and breaking changes.

**Film your stuff once. Review. Approve. List.**

`video-2-vinted` turns **one continuous video** of you placing items on a table one by one into **ready-to-review Vinted listing drafts**. It splits the video into items, picks the sharpest photos of each, asks a vision model *you* choose (bring your own key, or run locally) to draft title, description, brand, size, condition and price, and gives you a fast, keyboard-first local web UI to fix and **approve** everything. Only approved items can be previewed, exported or listed, and listing on Vinted is **human-in-the-loop**: the tool fills in the form and *you* click Upload.

## Features

- 🎬 **Video → items** with `ffmpeg`/`ffprobe`: deterministic motion segmentation + real sharpness ranking (Laplacian variance). Streams long videos in constant memory
- 🖼️ **Listing-ready photos**: auto-crop to the item, straighten slightly rotated items, bounded lighting/white-balance normalization. The original frame is always kept
- 🏷️ **Label / tag / barcode zoom crops** sent to the vision model so brand, size and materials come from the label, not a guess
- 📷 **Max photos per item** (default 5, up to 20), enforced everywhere: extraction, merge, split, selection, approval, export and listing
- 📦 **Multi-video batches** and **re-extract** with new options without losing your review work
- 🔑 **BYOK AI vision**: OpenAI, Anthropic, Gemini, Ollama (local), or an offline Mock, all returning a Zod-validated draft
- ⌨️ **Keyboard-first triage**: `A` approve, `R` reject, `S` split, `M` merge, `←`/`→` (or `J`/`K`) to move, `?` for help, with a live progress bar. Same approval gate as the buttons
- 🖼️ **Side-by-side frame picker**: original vs processed, sharpness badges ("sharpest", "#2 of 5"), label-crop markers, keep/drop/reorder with the photo cap enforced
- 👁️ **Visual dry-run preview**: a self-contained HTML/JSON page showing exactly what would go into the Vinted form (photos, title, description, localized taxonomy labels, price, condition). It never opens or contacts Vinted
- 🌍 **Listing language & 9 Vinted domains** (lt, ee, de, fr, co.uk, it, es, pl, com): pick the language per session; the AI writes in it and labels follow it
- 🗂️ **Built-in Vinted taxonomy** (offline): category, brand, size and condition mapped deterministically from free text in any supported language, with localized labels, confidence and "check this" flags
- 💡 **Price comps**: an offline reference table that always works, plus an optional external provider of your own. Shown next to the price, never applied behind your back
- 🛡️ **Hard approval gate** in the API *and* in every lister and the preview: nothing unapproved is ever exported, previewed or listed
- 🛍️ **Assisted Vinted listing** via Playwright with your own logged-in browser profile, with **resilient fallback selectors** and a per-field fill report. Or **export** folders for manual upload
- 🐢 **[Safe pacing](#safe-pacing)**: human-paced delays, per-run and daily caps, backoff on rate limits, a hand-over to you on any CAPTCHA / verification, per-listing confirmation, and a resumable queue that never double-lists
- 💾 Everything stays on your machine in a plain JSON workspace

> Not affiliated with or endorsed by Vinted. Read [Vinted Terms of Service & safety](#vinted-terms-of-service--safety) before using the browser lister.

---

## Workflow

```
 ┌────────────┐   ingest    ┌──────────────────────┐  analyze   ┌──────────────────┐
 │ one video  │ ──────────▶ │ items + sharpest     │ ─────────▶ │ AI listing draft │
 │ (phone)    │  ffmpeg     │ frames per item      │  BYOK AI   │ per item (Zod)   │
 └────────────┘             └──────────────────────┘            └────────┬─────────┘
                                                                          │ review UI (keyboard-first)
                                                                          ▼
                                                   ┌────────────────────────────────────┐
                                                   │ A approve · R reject · S split ·   │
                                                   │ M merge · frame picker · edit      │
                                                   └─────────────────┬──────────────────┘
                                                                     │ approved only (hard gate)
                  ┌──────────────────────────────┬───────────────────┴──────────────────┐
                  ▼                              ▼                                      ▼
   ┌───────────────────────────┐  ┌──────────────────────────────┐  ┌──────────────────────────────────┐
   │ export/  01.jpg 02.jpg …  │  │ 👁 dry-run preview           │  │ Vinted (assisted / draft):       │
   │ listing.md  listing.json  │  │ preview.html + preview.json  │  │ form filled, YOU review + click  │
   └───────────────────────────┘  │ no browser, no Vinted        │  │ Upload. Never auto-published     │
                                  └──────────────────────────────┘  └──────────────────────────────────┘
```

**Filming tips:** fixed phone (tripod or a stack of books), good light, plain table. Put an item down, take your hands away, hold still for **~2 seconds**, then swap to the next item. Flip or rotate an item between holds if you want more angles (each hold becomes an item; merge them in the UI with `M`).

## Quickstart

Requirements: **Node ≥ 22.12**, **pnpm** (12.x, matching the lockfile), **ffmpeg + ffprobe** on your `PATH`, and (for the Vinted lister and preview screenshots) Google Chrome or Chromium.

```bash
pnpm install
cp .env.example .env          # optional: add an API key for the provider you want

# 1. Extract items from your video (+ draft listings with the offline mock provider)
pnpm cli ingest ~/Videos/haul.mp4 --analyze --provider mock --domain https://www.vinted.lt
#    …or several videos at once (one batch, one session per video)
pnpm cli ingest ~/Videos/haul-1.mp4 ~/Videos/haul-2.mp4 --batch "Spring clear-out"

# 2. Review & approve in the browser (press ? for keyboard shortcuts)
pnpm build && pnpm cli review   # → http://127.0.0.1:5174

# 3. See exactly what would be filled in, without touching Vinted
pnpm cli preview                # → exports/<sessionId>/preview/preview.html

# 4a. Export approved items as folders (photos + copy-paste text)
pnpm cli export

# 4b. …or list them on Vinted with you in the loop
pnpm cli login --domain https://www.vinted.lt     # once: log in manually in the real browser window
pnpm cli list --mode dry-run --preview            # structured plan + visual preview
pnpm cli list --mode assisted                     # fills each form; you check it and click Upload
```

After `pnpm build`, the CLI is also available as `node dist/cli/index.js` (or `video-2-vinted` once installed / linked with `pnpm link --global`).

## BYOK: bring your own AI provider

Keys are read from the environment (or `./.env`, which the CLI loads automatically). They are sent only to the provider you pick, and are never logged, stored in the workspace, or returned by the API (`/api/health` only reports whether a provider is configured). Pick a default with `VIDEO_2_VINTED_PROVIDER`, or per run with `--provider` / the provider dropdown in the UI.

### Mock (offline, default)

No key, no network. It returns deterministic, realistic-looking sample drafts picked from a small built-in catalog (it does **not** look at your photos), so you can try the whole flow and run the tests.

```bash
VIDEO_2_VINTED_PROVIDER=mock
```

### OpenAI (or any OpenAI-compatible endpoint)

```bash
VIDEO_2_VINTED_PROVIDER=openai
OPENAI_API_KEY=sk-...
OPENAI_MODEL=gpt-4o-mini                      # any vision-capable chat model
# OPENAI_BASE_URL=https://api.openai.com/v1   # e.g. a proxy or another OpenAI-compatible server
```

### Anthropic

```bash
VIDEO_2_VINTED_PROVIDER=anthropic
ANTHROPIC_API_KEY=sk-ant-...
ANTHROPIC_MODEL=claude-3-5-sonnet-latest      # set to a current vision-capable Claude model
# ANTHROPIC_BASE_URL=https://api.anthropic.com
```

### Google Gemini

```bash
VIDEO_2_VINTED_PROVIDER=gemini
GEMINI_API_KEY=...                            # sent as a header, never in the URL
GEMINI_MODEL=gemini-2.0-flash
# GEMINI_BASE_URL=https://generativelanguage.googleapis.com/v1beta
```

### Ollama (local, no key)

Images never leave your machine.

```bash
ollama pull llama3.2-vision
VIDEO_2_VINTED_PROVIDER=ollama
OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_MODEL=llama3.2-vision
```

### All environment variables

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
| `review` | Start the local API + review UI ([keyboard triage](#keyboard-shortcuts), [frame picker](#frame-picker)) | `--port 5174`, `--host 127.0.0.1`, `--no-open` |
| `login` | Open a visible browser on the Vinted domain to log in once (Google/Apple/2FA fine) | `--domain`, `--profile-dir`, `--browser` |
| `list` | List **approved** items on Vinted, [safely paced](#safe-pacing) | `--session`, `--mode assisted\|draft\|dry-run` (default `assisted`), `--domain`, `--items`, `--profile-dir`, `--browser`, `--json`, `--preview` + `--out <dir>` (dry-run only: also write the [visual preview](#visual-dry-run-preview)); pacing: `--step-delay 0.6-2.5`, `--listing-gap 60-180`, `--session-cap 20`, `--daily-cap 40`, `--max-failures 3`, `--backoff-base 60`, `--backoff-max 900`, `--backoff-factor 2`, `--backoff-jitter 0.3`, `--confirm-timeout 30`, `--handover-timeout 30`, `--no-response-checks`, `--pacing-config <file>`, `--auto-submit` (off by default) |
| `pacing` | Show or change the stored [safe-pacing settings](#safe-pacing) (`<data-dir>/pacing.json`) | `--set key=value…` (e.g. `dailyCap=30 stepDelaySec.min=1`), `--reset`, `--json` |
| `queue` | Show a session's persistent listing queue; resolve uncertain items | `--session`, `--resolve <itemId>=listed\|not-listed…`, `--json` |
| `preview` | [Visual dry-run preview](#visual-dry-run-preview) of **approved** items: `preview.html` (self-contained) + `preview.json` showing exactly what would be filled into the Vinted form. Never opens a browser on Vinted or contacts it | `--session`, `--items`, `--domain`, `--out` (default `exports/<sessionId>/preview`), `--json`, `--screenshot` (fill a **local mock form** in headless Chrome and save a PNG per item), `--browser` |
| `export` | Export **approved** items to `exports/<sessionId>/<NN>-<slug>/` | `--session`, `--out ./exports`, `--items`, `--keep-status` |
| `status` | List sessions, or the items of one session (photo and label-crop counts) | `--session`, `--json` |

### Listing modes

| Mode | Browser | What happens |
|---|---|---|
| `dry-run` | none | Validates approved items, checks every photo file exists, prints the structured plan for `<domain>/items/new`. Add `--preview` for the [visual preview](#visual-dry-run-preview) |
| `assisted` *(default)* | visible | Uploads photos, fills title/description/price, best-effort category/brand/size/condition (paced), then **stops before Upload**. You fix anything flagged and click **Upload** yourself, or approve that one listing (terminal: `Enter` = I clicked Upload, `u` = click Upload for me, `s` = skip, `q` = stop; or the buttons in the review UI). An item becomes `listed` only after a **success signal** (the browser lands on the new item's page or a confirmation shows). |
| `draft` | visible | Fills the form (paced) and clicks **Save draft** if it exists. Never publishes: a matched button whose text looks like "Upload"/"Publish" is refused. |

From the web UI, assisted/draft runs as a background job with the same pacing; the **Safe pacing** panel shows its status and the approve / skip / stop buttons. Closing the tab skips the item.

### Selector resilience

Vinted changes its markup, so each form field has an **ordered fallback selector set** (`src/listers/selectors.ts`), tried in this priority:

1. `data-testid` (Vinted's known test ids, e.g. `title--input`, `catalog-select-dropdown-input`)
2. ARIA role + accessible name (`textbox` / `combobox` / `spinbutton` named "Title", "Titel", "Pavadinimas", …)
3. `<label>` text, in all supported listing languages
4. placeholder text
5. `name` attribute, then `id` (exact, then partial)
6. visible text (dropdowns only)

Every poll checks the candidates in priority order, so the best available selector wins. Each browser result carries a **per-field fill report** (`results[].fields`: `field`, `status` = `filled` / `selected` / `missing` / `failed` / `skipped`, the `strategy` and `selector` that matched, and a `note`), plus plain-language notes for manual completion, such as "price: field not found — please fill it manually: 12.00", "title: filled via fallback selector (role) — double-check it" and "Complete by hand: brand, price. Then review everything and click Upload yourself." If a **CAPTCHA or bot check** is showing, the run [hands over](#safe-pacing) to you. The tool never tries to solve or bypass it. The form filler never clicks the final Upload/publish button; only your explicit per-listing approval (or the opt-in `--auto-submit` flag) does.

## Safe pacing

Browser runs (assisted / draft) are paced to protect your account and Vinted. This is **protective pacing, not evasion**: no fingerprint spoofing, no stealth tricks, no CAPTCHA solving. You stay in control: every listing waits for you before Upload by default. Vinted's terms discourage automation (see [below](#vinted-terms-of-service--safety)); if in doubt, use `export`.

- **Human pacing.** A random delay between form steps and a longer random gap between listings (time you spend reviewing counts toward the gap). The next allowed listing time (gap and backoff) is persisted in `<data-dir>/pacing-state.json`, so stopping and restarting a run never skips a wait: the new run shows the countdown first (stoppable), and the idle UI / `pacing` command show it too.
- **Caps.** At most `sessionCap` listings per run and `dailyCap` per local calendar day. Submitted, saved-as-draft and uncertain listings count. The daily count is persisted in `<data-dir>/pacing-state.json` and resets at local midnight. If that file is corrupt or unreadable, listing runs refuse to start (fail closed) instead of resetting the caps; only a missing file starts fresh.
- **Backoff.** Errors, first-party HTTP **429 / 403 / 5xx** responses (document / XHR / fetch only) and "too many requests" style messages on the page fail the item and trigger exponential backoff with jitter. `Retry-After` is never shortened: if the server asks for longer than `backoff.maxSec`, the run stops and the full wait is persisted for the next run. After `maxConsecutiveFailures` in a row the run stops with a clear message. Signals seen after **your own** Upload click count too: a listing that succeeded stays listed, but the next one still backs off. Third-party trackers / ads / CDNs, harmless telemetry URLs, static assets and **text you wrote** (title, description) never count.
- **Handover.** On a CAPTCHA widget, a challenge iframe, a verification / 2FA page or a login page, the run **pauses** and tells you (terminal prompt or the UI) to handle it yourself in the open browser. It resumes only after you confirm, and re-checks the page first. If the form was lost meanwhile (another page, an emptied form), it is reopened and refilled before anything is submitted, and the form is checked again right before any Upload click. It never touches the challenge. This applies to `--auto-submit` too. An unconfirmed handover stops the run after `handoverTimeoutMin`.
- **You confirm each listing.** Assisted mode stops before the final Upload click. Either click Upload in the browser, or approve it in the queue UI / terminal so the tool clicks it for you, paced. `--auto-submit` (CLI only, **off by default**, never offered by the review UI) skips the per-listing question but keeps every delay, cap, backoff and handover; on an incomplete form (missing / failed fields, CAPTCHA, logged out) or without a recognisable Upload button it waits for you instead.
- **Resumable queue.** Each item's state is persisted in `sessions/<id>/listing-queue.json`: `pending`, `filling`, `filled`, `awaiting-confirm`, `submitting`, `listed`, `failed`, `skipped`, `uncertain`. The intent to submit is written **before** the tool clicks Upload. After a crash, Ctrl+C or restart, `listed` items are never touched again. Anything left in flight, any Upload without a success signal, and a filled form whose tab was closed become **`uncertain`**: they are never resubmitted automatically. Upload clicks are recorded outside the page, so they are remembered after navigation or a closed tab. After a crash, viewing the queue (UI or `queue`) turns in-flight entries into `uncertain` as soon as no run holds the lock, so you can resolve them without starting another run. Resolve it in the UI or with `queue --resolve <itemId>=listed|not-listed`. Only one listing run per workspace can hold `<data-dir>/listing.lock` at a time (CLI and review server alike).
- **Stop.** The UI ⏹ Stop button (or Ctrl+C in the terminal) interrupts any wait at once and saves the queue. A form that was waiting for you goes back to `pending` (or `uncertain` if Upload was already clicked).

| Setting (`pacing.json` key) | Default | CLI flag |
|---|---|---|
| `stepDelaySec` `{min,max}` | 0.6–2.5 s (min 0.2) | `--step-delay 0.6-2.5` |
| `listingGapSec` `{min,max}` | 60–180 s (min 10) | `--listing-gap 60-180` |
| `sessionCap` | 20 per run | `--session-cap` |
| `dailyCap` | 40 per day | `--daily-cap` |
| `backoff.baseSec` / `factor` / `maxSec` / `jitter` | 60 s / ×2 / 900 s / ±30 % | `--backoff-base` / `--backoff-factor` / `--backoff-max` / `--backoff-jitter` |
| `backoff.maxConsecutiveFailures` | 3 | `--max-failures` |
| `confirmTimeoutMin` | 30 (then the item is skipped) | `--confirm-timeout` |
| `handoverTimeoutMin` | 30 (then the run stops) | `--handover-timeout` |
| `submitVerifySec` | 45 (wait for the success signal after Upload) | — |
| `detection.responses` / `statusCodes` / `serverErrors` | on / `[403, 429]` / 5xx on | `--no-response-checks` |
| `detection.firstPartyHosts`, `ignoreUrlPatterns`, `rateLimitTexts`, `captchaSelectors`, `challengeFramePatterns`, `verificationUrlPatterns`, `loginUrlPatterns`, `verificationTexts`, `successUrlPatterns`, `successSelectors` | built-in heuristic lists (case-insensitive regex sources / CSS selectors; `pacing --json` prints them) | — |

Settings are layered: built-in defaults ← `<data-dir>/pacing.json` (written by `pacing --set` or the UI's ⚙ Pacing settings; only values you change are stored) ← `--pacing-config <file>` ← CLI flags. Values below the floors are rejected. The review UI shows the state (running / waiting / backing off / paused / waiting for your confirmation), a countdown to the next action, today's count against the daily cap, the queue, and Stop.

## Review UI

`pnpm cli review` serves the built UI and a local REST API on `127.0.0.1:5174`. Every item is a card with its photos, the editable draft (with taxonomy chips and price suggestions) and approve/reject buttons. The toolbar shows a **progress bar** (approved / rejected / done out of all items, "12/30 triaged"), and a hint line lists the shortcuts.

### Keyboard shortcuts

The current item has a highlighted outline. Click a card to make it current.

| Key | Action |
|---|---|
| `A` | Approve the current item, then jump to the next pending one |
| `R` | Reject the current item, then jump to the next pending one |
| `U` | Set the current item back to pending |
| `S` | Split the current item in the middle (the later frames become a new item) |
| `M` | Merge the current item with the next one |
| `Shift` + `M` | Merge the current item with the previous one |
| `→` / `J` | Next item |
| `←` / `K` | Previous item |
| `P` | Open the frame picker for the current item |
| `?` | Show / hide the shortcut help |
| `Esc` | Close the help or the frame picker |

- Shortcuts **never fire while you type** in an input, textarea, select or contenteditable, and anything with **Ctrl, ⌘/Meta or Alt** is left to the browser and OS. Holding a key down doesn't repeat approve, reject, split or merge.
- `A` goes through **the same API and approval gate** as the ✓ Approve button (`POST /api/sessions/:id/triage`). If the item can't be approved (no title or description, price 0, no photos, more photos than the cap, …), the server's message is shown and the item stays where it is. An item with **unsaved edits** is not approved by keyboard: click Save, or the ✓ Approve button, which saves and approves.
- Split and merge follow the normal rules: only adjacent items merge, the merged selection is capped at the photo cap, and listed/exported items are locked.

### Frame picker

**🖼 Pick frames** on a card (or `P`) opens every candidate frame of the item side by side:

- **Original vs processed**: when auto-crop / straighten / normalize produced a variant, both are shown next to each other. Click one to use it (the processing notes are in the tooltip).
- **Sharpness badge**: the Laplacian score plus its rank among the item's photos: "sharpest", "#2 of 5", or "soft · #4 of 5" below half the best score. Label crops are ranked among label crops.
- **🏷 label crop** marker for zoomed tag/label crops (OCR aids, not listing photos unless you keep one).
- **Selected state**: "✓ photo 1, 2, …" in upload order, "n/5 photos selected" in the header.
- **Photo cap**: at the cap, "keep" is disabled for unselected frames. The API refuses anyway with **422 `photo_cap`**, and the error is shown. Dropping is always allowed.
- Keyboard: `←`/`→` move the cursor, `Space`/`Enter` keep/drop, `O` original/processed, `Shift`+`←`/`→` reorder, `Esc` close.
- Keep/drop/reorder only change the selection and order. Frame files are never deleted.

### Visual dry-run preview

**👁 Preview** in the toolbar, `video-2-vinted preview`, `list --mode dry-run --preview`, or `POST /api/sessions/:id/preview` shows, for every **approved** item, exactly what the browser lister would put into the Vinted form:

- the photos in upload order (capped at max photos per item),
- title and description (with length counters),
- category, brand, size and condition as the **localized taxonomy labels** that would be picked (e.g. "Damen > Kleidung > Kleider", "Sehr gut"), with match confidence and "check in Vinted" flags,
- the price and currency (plus the last price-comps suggestion, as rough guidance),
- colours and materials (which you pick by hand), warnings and the remaining manual steps.

The CLI writes `preview.html` (self-contained: photos embedded as data URIs, and a Content-Security-Policy that blocks scripts and network access) and `preview.json` to `exports/<sessionId>/preview/` (or `--out`). The UI shows the same preview inline, with an "Open as page" link. The preview is **read-only**: it opens no browser on Vinted, contacts nothing, stores nothing on the items, and refuses unapproved items like export and list do.

`preview --screenshot` additionally runs the real form filler against a **local mock form** (`src/listers/fixture-form.ts`, a Vinted-*style* form, not Vinted's markup) in a throw-away headless Chrome with **every network request blocked**, and saves a PNG of each filled form, together with the per-field fill report. The tests use the same fixture to check the selector fallbacks.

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

## REST API

For UI development, `pnpm dev` runs the API (watch mode) on `:5174` and the Vite dev server on `:5173`, which proxies `/api`.

| Method & path | Purpose |
|---|---|
| `GET /api/health` | Version, configured providers, detected browser |
| `GET /api/sessions` · `GET /api/sessions/:id` | Session summaries · full session (`photoCap` = max photos per item; `progress` = pending/approved/rejected/done counts; `resolvedLocale` = effective domain/language/currency; items include the effective `listing`, `approvalProblems`, `taxonomy` and the last `priceComps` suggestion) |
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
| `GET /api/jobs/:jobId` | Poll a browser listing job (includes the live `pacing` status) |
| `GET /api/listing/status` | [Safe-pacing](#safe-pacing) status: `state`, `message`, `nextActionAt` + `now` (countdown), `waitReason`, `todayCount`/`dailyCap`, `sessionCount`/`sessionCap`, `consecutiveFailures`, `handover`, `stopReason`; plus `running`, `awaitingDecisionFor`, `waitingForHandover` |
| `POST /api/listing/stop` | Stop the active run (interrupts waits at once; queue state kept). 409 if none is running |
| `POST /api/listing/resume` | Confirm you handled the CAPTCHA / verification / login in the browser (detection re-checks before continuing) |
| `POST /api/listing/decision` | `{ itemId, decision: approve\|clicked\|skip\|stop }` for the listing awaiting confirmation (`approve` = click Upload for me, paced and verified) |
| `GET /api/pacing/config` · `PUT /api/pacing/config` | Effective pacing settings + `stored`, `defaults`, `limits` · `{ config: {…partial}, replace? }` (validated; invalid → 400) |
| `GET /api/sessions/:id/queue` · `POST /api/sessions/:id/queue/:itemId/resolve` | Persistent listing queue · `{ resolution: listed\|not-listed }` (409 while a listing run holds the lock) |
| `POST /api/sessions/:id/triage` | `{ itemId, action: approve\|reject\|pending, fields? }`: one keyboard-triage step through the **same approval gate** as `PATCH` (**422 `not_approvable`** with the reasons, photo cap included) → `{ session, nextItemId, progress }` (`nextItemId` = next pending item, wrapping; `null` when none is left) |
| `GET /api/sessions/:id/items/:itemId/frames` | Frame picker view: every candidate frame with `sharpness`, `sharpnessRank`, `sharpnessLabel` ("sharpest", "#2 of 5", "soft · …"), `originalFilename` / `processedFilename` / `activeVariant`, `isLabelCrop`, `selected` / `photoNumber`, `canSelect`, plus `cap`, `selectedCount`, `atCap`, `overCap`, `locked` |
| `POST /api/sessions/:id/items/:itemId/frames/select` | `{ frameIds, reorder? }`: replace the photo selection in one step (swap photos at the cap); more than `photoCap` → **422 `photo_cap`**. Frames are only (de)selected / reordered, never deleted |
| `POST /api/sessions/:id/preview` | `{ itemIds?, domain? }` → `{ preview, htmlUrl }`: [visual dry-run preview](#visual-dry-run-preview) of **approved** items (400 `no_approved_items` / `not_approved` otherwise). Read-only: no browser, no Vinted, nothing stored |
| `GET /api/sessions/:id/preview.html` | The same preview as an HTML page (`?items=a,b&domain=vinted.de`), same gate |
| `GET /api/sessions/:id/frames/:filename` | Frame JPGs (processed, original and label crops) |

Extraction `options` accept: `minStableSec`, `motionThreshold`, `driftThreshold`, `maxFrames` (max photos per item, integer 1–20, default 5; out of range → 400 `validation_error` on ingest, batch ingest and re-extract), `sampleFps`, `candidatesPerItem`, `analysisWidth`, `sharpnessWidth`, `mergeSimilar`, `crop`, `cropMargin`, `straighten`, `maxStraightenDeg`, `normalize`, `labelCrops`, `maxLabelCrops`.

Review rules: approving requires a title, a description, a price > 0 and at least one, but no more than `photoCap`, selected photos. Editing an approved item sends it back to `pending`. Listed/exported items are locked until you set them back to pending.

## Architecture

```
src/
  types/      Zod schemas + types (session, item, frame, listing draft, lister results, review views) and normalization
  store/      JSON workspace store (atomic temp-file + rename writes, per-session locking) + review operations,
              keyboard triage (triage.ts) and the frame picker (picker.ts)
  pipeline/   ffprobe/ffmpeg runner, motion segmentation, Laplacian sharpness, ingest, batches, re-extract,
              image analysis (detect.ts crop/skew, tone.ts normalization, labels.ts tag detection, enhance.ts)
  providers/  VisionProvider interface, fetch-based OpenAI/Anthropic/Gemini/Ollama adapters, Mock, analyze
  taxonomy/   built-in offline Vinted taxonomy (categories, brands, sizes, conditions × 9 languages) + deterministic matcher
  pricing/    PriceCompsProvider: offline reference table, optional external HTTP provider, fallback, session helpers
  listers/    ListingAdapter interface, Export adapter, listing plan, Playwright Vinted lister with ordered fallback
              selectors (selectors.ts), visual dry-run preview (preview.ts), local mock form (fixture-form.ts),
              runner (gate + status updates), safe pacing: scheduler/caps/backoff/config (pacing.ts), persistent
              queue + listing lock (queue.ts), detection heuristics (detection.ts), run controller (controller.ts)
  server/     Hono REST API + static UI serving (@hono/node-server)
  cli/        commander CLI
web/          React + Vite review UI (keyboard.ts = pure shortcut logic, FramePicker, PreviewPanel)
tests/        Vitest: real ffmpeg pipeline + photo processing, batches/re-extract, providers, REST API, listers and selector
              fallbacks (headless Chrome against local mock forms, never Vinted), preview, triage, frame picker, photo cap,
              taxonomy, price comps (mocked fetch, never real network), locale API + CLI, keyboard logic, CI workflow,
              safe pacing (fake-timer scheduler/backoff/caps, queue + lock, detection heuristics, paced runs against the
              local mock form: 429 backoff, CAPTCHA handover, uncertain outcomes, stop; pacing API)
.github/      GitHub Actions CI (typecheck, test, build on Node 22 / 24)
```

Workspace layout (`.video-2-vinted/`, gitignored):

```
sessions/<sessionId>/session.json     # items, frames, AI drafts, user edits, statuses, lister results, logs
sessions/<sessionId>/frames/*.jpg     # kept frames: originals, *-proc.jpg processed variants, label-*.jpg crops
sessions/<sessionId>/source.mp4       # only for uploaded videos (local-path ingests are referenced in place)
sessions/<sessionId>/listing-queue.json  # safe-pacing queue: per-item listing state (absent until a browser run)
batches/<batchId>.json                # multi-video batch records (per-video status and errors)
pacing.json                           # your safe-pacing settings (only changed values)
pacing-state.json                     # listings per day (daily cap) + next allowed listing time
listing.lock                          # present while a browser listing run is active
```

Exports and previews go to `exports/` (also gitignored): `exports/<sessionId>/<NN>-<slug>/` and `exports/<sessionId>/preview/`.

**Adding a marketplace or the official Vinted Pro API:** implement `ListingAdapter` (`name`, `mode`, `listItems(ctx, items)`), call `assertApproved(items)` first, and run it through `runLister()`. You get the gate, result logging and status transitions for free.

## Vinted Terms of Service & safety

Please read this honestly:

- **Vinted's Terms of Service restrict automated access, bots and scraping.** Fully automated mass-posting can get your account limited or banned, and it hurts the marketplace. This project deliberately does **not** do that.
- **Human-in-the-loop by design.** The default `assisted` mode only does what you'd do by hand: it opens *your own* logged-in browser, attaches the photos you approved and types the text you approved. **You** review every form, handle any CAPTCHA, and click Upload (or approve that one listing). It never bypasses CAPTCHAs or bot detection, and handles one item at a time at [human pace](#safe-pacing), with caps and backoff.
- **Auto-submit is opt-in and discouraged.** `--auto-submit` exists only as an explicit CLI flag, is off by default and is not offered in the review UI. Even then every delay, cap, backoff and CAPTCHA/verification handover applies. Vinted's terms discourage automation, so you carry the risk.
- **Two gates.** Items must be explicitly `approved` in the review UI. The API *and* each lister refuse anything else, so nothing you haven't reviewed can be posted.
- **Your login stays yours.** You log in manually in a real browser window. Cookies live only in your local browser profile (`~/.config/video-2-vinted/browser-profile`). The tool never sees or stores your password.
- **No scraping for data.** The taxonomy and the price reference table are built-in, hand-made data. The tool never crawls Vinted for categories or prices. If you plug in an external price-comps service, make sure it gets its data legitimately.
- **Accuracy is your responsibility.** AI drafts can be wrong about brands, sizes, materials or flaws. Check every listing. Misdescribed items lead to disputes.
- **Vinted's markup changes.** Form selectors are best-effort with [ordered fallbacks](#selector-resilience), and anything that can't be filled is reported per field so you can do it by hand. If you prefer zero browser automation, use `export` or `preview` and upload manually.
- **CAPTCHAs and bot checks are never bypassed.** If one shows up (or a verification, 2FA or login page), the run pauses, tells you to handle it in the browser, and continues only after you confirm.
- **No evasion.** Pacing exists to be gentle, not to look human to bot detection: no fingerprint spoofing, no stealth plugins, no hidden automation flags.
- **Previews never touch Vinted.** `preview` / the 👁 Preview button only read your local workspace. The optional `--screenshot` fills a *local mock form* (not Vinted's markup) in a throw-away headless browser with all network requests blocked.

If you're unsure whether your use complies with Vinted's terms in your country, use `export` mode.

## Development

```bash
pnpm typecheck   # backend + tests + web
pnpm test        # Vitest (needs ffmpeg; the browser tests run if Chrome/Chromium is found)
pnpm build       # dist/ (CLI + server) and dist/web/ (UI)
pnpm dev         # API on :5174 (watch) + Vite on :5173
```

Tests never call AI providers or Vinted. The default provider is the offline mock, price-comps tests mock `fetch`, and the browser tests drive headless Chrome against **local mock forms** only. The pipeline tests generate a synthetic video with ffmpeg on the fly: three textured "items" held still, with a short defocused stretch and fast-moving "hand" transitions. The tests assert that exactly 3 items are found and that blurred frames are never kept. The photo-processing tests render tabletop scenes with known item rotation, offset, dim lighting and a barcode-style care label. They assert crop bounds, the straightening angle (and that the result is straight), the normalization effect (brighter, same hue, no extra saturation), label-crop detection, and graceful fallbacks. Batch/re-extract tests cover per-video errors, preserved ids/drafts/edits/statuses, frozen approved items, the 409 conflict and V1 session compatibility.

### Continuous integration

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push and pull request: checkout, ffmpeg from apt, pnpm 12 (`pnpm/action-setup`), Node **22 and 24**, `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, `pnpm build` and a CLI smoke test. It needs no secrets. Node 20 isn't tested because the runtime dependencies (`hono`, `@hono/node-server`, `commander`) and Vitest 5 require Node ≥ 22.12, and Node 20 has reached end-of-life.

## License

[MIT](LICENSE) © 2026 Mait Kaasik
