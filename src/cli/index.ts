#!/usr/bin/env node
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { Command, InvalidArgumentError, Option } from "commander";
import { WorkspaceStore, summarizeSession } from "../store/store.js";
import { effectiveListing, selectApprovedItems } from "../store/operations.js";
import { ingestVideo } from "../pipeline/ingest.js";
import { ingestBatch } from "../pipeline/batch.js";
import { reextractSession } from "../pipeline/reextract.js";
import { analyzeSession, AnalyzeScopeSchema } from "../providers/analyze.js";
import { createProvider, PROVIDER_NAMES } from "../providers/factory.js";
import { ExportAdapter } from "../listers/export.js";
import { VINTED_LIST_MODES, VintedPlaywrightLister, loginInteractive, type ConfirmFn, type VintedListMode } from "../listers/vinted.js";
import { runLister } from "../listers/run.js";
import { startServer } from "../server/index.js";
import { DEFAULT_MAX_PHOTOS_PER_ITEM, ExtractOptionsOverridesSchema, MAX_PHOTOS_PER_ITEM_LIMIT, normalizeDomain, type ExtractOptionsOverrides, type ProviderHints } from "../types/index.js";
import { AppError, errorMessage } from "../util/errors.js";
import { VERSION } from "../version.js";

// BYOK: load ./.env if present (values are never printed).
if (existsSync(".env")) {
  try {
    process.loadEnvFile(".env");
  } catch {
    // ignore malformed .env
  }
}

const num = (name: string) => (value: string) => {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new InvalidArgumentError(`${name} must be a number`);
  return n;
};
const intIn = (name: string, min: number, max: number) => (value: string) => {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw new InvalidArgumentError(`${name} must be a whole number from ${min} to ${max}`);
  return n;
};
const list = (value: string) => value.split(",").map((s) => s.trim()).filter(Boolean);

const program = new Command()
  .name("video-2-vinted")
  .description("Turn one video of items on a table into reviewed, approved Vinted listings.")
  .version(VERSION)
  .option("--data-dir <dir>", "workspace directory (default: $VIDEO_2_VINTED_DATA_DIR or ./.video-2-vinted)")
  .showHelpAfterError();

function store(): WorkspaceStore {
  return new WorkspaceStore(program.opts<{ dataDir?: string }>().dataDir);
}

function hintsFrom(opts: { language?: string; currency?: string; domain?: string }): ProviderHints {
  return {
    ...(opts.language ? { language: opts.language } : {}),
    ...(opts.currency ? { currency: opts.currency.toUpperCase() } : {}),
    ...(opts.domain || process.env.VINTED_DOMAIN ? { domain: normalizeDomain(opts.domain ?? process.env.VINTED_DOMAIN) } : {}),
  };
}

async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

const providerOption = () => new Option("-p, --provider <name>", "vision provider").choices([...PROVIDER_NAMES]);

/** Extraction flags shared by `ingest` and `reextract`. */
function addExtractOptions(cmd: Command, { reenable = false } = {}): Command {
  cmd
    .option("--min-stable-sec <sec>", "minimum still time per item (default 1.5)", num("min-stable-sec"))
    .option("--motion-threshold <0..1>", "frame-difference threshold for 'still' (default 0.06)", num("motion-threshold"))
    .option(
      "--max-frames <n>",
      `max photos per item: the sharpest n frames are kept, and an item never has more than n listing photos (merge/re-extract/selection/export/list all enforce it; 1–${MAX_PHOTOS_PER_ITEM_LIMIT}, default ${DEFAULT_MAX_PHOTOS_PER_ITEM})`,
      intIn("max-frames", 1, MAX_PHOTOS_PER_ITEM_LIMIT),
    )
    .option("--sample-fps <fps>", "motion analysis sampling rate (default 4)", num("sample-fps"))
    .option("--crop-margin <0..1>", "margin around the detected item when cropping (default 0.08)", num("crop-margin"))
    .option("--max-straighten-deg <deg>", "largest straightening correction (default 15)", num("max-straighten-deg"))
    .option("--max-label-crops <n>", "label/tag crops kept per item (default 2)", num("max-label-crops"));
  if (reenable) {
    cmd
      .option("--merge-similar", "merge adjacent segments that look identical")
      .option("--crop", "auto-crop frames to the detected item")
      .option("--straighten", "straighten slightly rotated items")
      .option("--normalize", "normalize exposure / white balance / contrast")
      .option("--label-crops", "save zoomed label/tag crops for OCR");
  }
  return cmd
    .option("--no-merge-similar", "don't merge adjacent segments that look identical")
    .option("--no-crop", "don't auto-crop frames to the detected item")
    .option("--no-straighten", "don't straighten rotated items")
    .option("--no-normalize", "don't normalize exposure / white balance / contrast")
    .option("--no-label-crops", "don't create zoomed label/tag crops");
}

/** Only the extraction options the user actually passed on the command line. */
function extractOverrides(cmd: Command): ExtractOptionsOverrides {
  const o = cmd.opts();
  const keys = ["minStableSec", "motionThreshold", "maxFrames", "sampleFps", "cropMargin", "maxStraightenDeg", "maxLabelCrops", "mergeSimilar", "crop", "straighten", "normalize", "labelCrops"] as const;
  const out: Record<string, unknown> = {};
  for (const k of keys) if (cmd.getOptionValueSource(k) === "cli" && o[k] !== undefined) out[k] = o[k];
  return ExtractOptionsOverridesSchema.parse(out);
}

addExtractOptions(
  program
    .command("ingest")
    .description("Extract items + sharpest frames from one or more videos (several videos → one batch, one session per video)")
    .argument("<videos...>", "path(s) to the video file(s)")
    .option("-n, --name <name>", "session name (or batch name when ingesting several videos)")
    .option("--batch [name]", "group the videos in a batch (implied for more than one video)"),
)
  .option("-a, --analyze", "run the vision provider right after extraction")
  .addOption(providerOption())
  .option("--language <code>", "listing language, e.g. en, lt, fr")
  .option("--currency <code>", "price currency, e.g. EUR")
  .option("--domain <url>", "Vinted domain (used for language/currency defaults)")
  .action(async (videos: string[], o, cmd: Command) => {
    const s = store();
    const options = extractOverrides(cmd);
    const provider = o.analyze ? createProvider(o.provider) : null;
    const analyze = async (sessionId: string) => {
      if (!provider) return;
      const out = await analyzeSession(s, sessionId, provider, { hints: hintsFrom(o) }, (m) => console.log(`  ${m}`));
      console.log(`✔ Analyzed ${out.analyzed.length} item(s) with ${provider.name}:${provider.model}${out.failed.length ? `, ${out.failed.length} failed` : ""}`);
    };
    if (videos.length === 1 && o.batch === undefined) {
      const session = await ingestVideo(s, { videoPath: videos[0]!, name: o.name, options, onProgress: (m) => console.log(`  ${m}`) });
      const labels = session.items.reduce((n, it) => n + it.frames.filter((f) => f.role === "label").length, 0);
      console.log(`✔ Session ${session.id}: ${session.items.length} item(s) detected${labels ? `, ${labels} label crop(s)` : ""}`);
      await analyze(session.id);
    } else {
      const batchName = typeof o.batch === "string" ? o.batch : o.name;
      const batch = await ingestBatch(
        s,
        { videos: videos.map((v) => ({ videoPath: v })), name: batchName, options },
        { onProgress: (m) => console.log(`  ${m}`), afterSession: (session) => analyze(session.id) },
      );
      console.log(`✔ Batch ${batch.id} (${batch.name}):`);
      for (const e of batch.entries) console.log(`  ${e.status === "done" ? "✔" : "✖"} ${e.originalName} → ${e.status === "done" ? `${e.sessionId}, ${e.itemCount} item(s)` : e.error}`);
      if (batch.entries.some((e) => e.status === "failed")) process.exitCode = 1;
    }
    console.log(`Next: video-2-vinted review   (open the review UI)`);
  });

addExtractOptions(
  program
    .command("reextract")
    .description("Re-run extraction for a session (or single items) with changed options, preserving review work")
    .option("-s, --session <id>", "session id (default: latest)")
    .option("--items <ids>", "only re-pick/re-process photos of these items (comma-separated ids)", list)
    .option("--force", "allow removing unmatched items that hold review work (drafts, edits, rejections)"),
  { reenable: true },
)
  .option("--json", "print the outcome as JSON")
  .action(async (o, cmd: Command) => {
    const s = store();
    const id = await s.resolveSessionId(o.session);
    const options = extractOverrides(cmd);
    const out = await reextractSession(s, id, { options, itemIds: o.items, force: !!o.force }, (m) => console.log(`  ${m}`));
    if (o.json) return console.log(JSON.stringify({ mode: out.mode, updated: out.updated, added: out.added, removed: out.removed, frozen: out.frozen, options: out.options }, null, 2));
    console.log(
      `✔ Re-extracted ${id} (${out.mode}): ${out.updated.length} updated, ${out.added.length} added, ${out.removed.length} removed, ${out.frozen.length} kept as-is (approved/listed/exported)`,
    );
  });

program
  .command("batches")
  .description("List batches, or show the per-video status of one batch")
  .argument("[batchId]", "batch id")
  .option("--json", "print JSON")
  .action(async (batchIdArg: string | undefined, o) => {
    const s = store();
    if (!batchIdArg) {
      const batches = await s.listBatches();
      if (o.json) return console.log(JSON.stringify(batches, null, 2));
      if (!batches.length) return console.log("No batches yet. Ingest several videos at once: video-2-vinted ingest a.mp4 b.mp4");
      for (const b of batches) {
        const done = b.entries.filter((e) => e.status === "done").length;
        console.log(`${b.id}  ${b.name.padEnd(24).slice(0, 24)}  ${b.status.padEnd(7)}  ${done}/${b.entries.length} videos ok`);
      }
      return;
    }
    const b = await s.getBatch(batchIdArg);
    if (o.json) return console.log(JSON.stringify(b, null, 2));
    console.log(`${b.id} — ${b.name} (${b.status})`);
    for (const e of b.entries) console.log(`  ${e.status.padEnd(7)}  ${e.originalName}  ${e.status === "done" ? `${e.sessionId} · ${e.itemCount} item(s)` : (e.error ?? "")}`);
  });

program
  .command("analyze")
  .description("Generate listing drafts with a BYOK vision provider")
  .option("-s, --session <id>", "session id (default: latest)")
  .addOption(providerOption())
  .option("-m, --model <model>", "override the provider's model")
  .addOption(new Option("--scope <scope>", "which items").choices(AnalyzeScopeSchema.options).default("pending"))
  .option("--items <ids>", "comma-separated item ids", list)
  .option("--language <code>", "listing language")
  .option("--currency <code>", "price currency")
  .option("--domain <url>", "Vinted domain")
  .option("--concurrency <n>", "parallel requests (default 2)", num("concurrency"))
  .action(async (o) => {
    const s = store();
    const id = await s.resolveSessionId(o.session);
    const provider = createProvider(o.provider, { model: o.model });
    console.log(`Analyzing session ${id} with ${provider.name}:${provider.model}…`);
    const out = await analyzeSession(
      s,
      id,
      provider,
      { scope: o.scope, itemIds: o.items, hints: hintsFrom(o), ...(o.concurrency && { concurrency: o.concurrency }) },
      (m) => console.log(`  ${m}`),
    );
    console.log(`✔ ${out.analyzed.length} analyzed, ${out.failed.length} failed, ${out.skipped.length} skipped`);
    for (const f of out.failed) console.log(`  ✖ ${f.itemId}: ${f.error}`);
    if (out.failed.length) process.exitCode = 1;
  });

program
  .command("review")
  .description("Start the local review & approval web UI")
  .option("--port <port>", "port (default 5174)", num("port"), 5174)
  .option("--host <host>", "bind address", "127.0.0.1")
  .option("--no-open", "don't open a browser")
  .action(async (o) => {
    const server = await startServer({ store: store(), port: o.port, host: o.host, log: (m) => console.log(`  ${m}`) });
    console.log(`Review UI: ${server.url}  (data: ${store().dataDir})`);
    console.log("Press Ctrl+C to stop.");
    if (o.open) {
      const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
      spawn(opener, [server.url], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
    }
    const stop = () => void server.close().then(() => process.exit(0));
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });

program
  .command("login")
  .description("Open a real browser window so you can log in to Vinted once (session is kept in a local profile)")
  .option("--domain <url>", "Vinted domain (default: $VINTED_DOMAIN or https://www.vinted.com)")
  .option("--profile-dir <dir>", "browser profile directory (default: $VINTED_PROFILE_DIR or ~/.config/video-2-vinted/browser-profile)")
  .option("--browser <path>", "Chrome/Chromium executable (default: auto-detect / $BROWSER_EXECUTABLE_PATH)")
  .action(async (o) => {
    const domain = normalizeDomain(o.domain ?? process.env.VINTED_DOMAIN);
    console.log(`Opening ${domain} — log in in the browser window (Google/Apple/2FA all fine).`);
    const result = await loginInteractive({
      domain,
      profileDir: o.profileDir,
      executablePath: o.browser,
      waitForUser: (context) =>
        new Promise<void>((resolve) => {
          let done = false;
          const finish = () => {
            if (!done) {
              done = true;
              resolve();
            }
          };
          context.on("close", finish);
          void ask("Press Enter here when you are logged in (or just close the browser window)… ").then(finish);
        }),
    });
    console.log(`✔ Browser profile saved at ${result.profileDir}`);
    process.exit(0);
  });

const terminalConfirm: ConfirmFn = async (plan) => {
  const answer = (await ask(`  Item ${plan.index + 1} "${plan.fields.title}": [Enter] I clicked Upload · [s] skip · [q] stop › `)).toLowerCase();
  return answer === "q" ? "abort" : answer === "s" ? "skip" : "submitted";
};

program
  .command("list")
  .description("List APPROVED items on Vinted (assisted: fills the form, you click Upload)")
  .option("-s, --session <id>", "session id (default: latest)")
  .addOption(new Option("--mode <mode>", "listing mode").choices([...VINTED_LIST_MODES]).default("assisted"))
  .option("--domain <url>", "Vinted domain (default: $VINTED_DOMAIN or https://www.vinted.com)")
  .option("--profile-dir <dir>", "browser profile directory")
  .option("--browser <path>", "Chrome/Chromium executable")
  .option("--items <ids>", "comma-separated item ids (must all be approved)", list)
  .option("--json", "print results as JSON")
  .action(async (o) => {
    const s = store();
    const id = await s.resolveSessionId(o.session);
    const mode = o.mode as VintedListMode;
    const items = selectApprovedItems(await s.get(id), o.items);
    console.log(`${mode === "dry-run" ? "Planning" : "Listing"} ${items.length} approved item(s) from ${id} (${mode})…`);
    const adapter = new VintedPlaywrightLister({ mode, domain: o.domain, profileDir: o.profileDir, executablePath: o.browser, confirm: terminalConfirm });
    const out = await runLister(s, id, adapter, { itemIds: o.items, log: (m) => console.log(m) });
    if (o.json) console.log(JSON.stringify(out.results, null, 2));
    else
      for (const r of out.results) {
        console.log(`${r.ok ? "✔" : "✖"} ${r.itemId} [${r.status}] ${r.message}`);
        if (mode === "dry-run" && r.plan) {
          const p = r.plan as { url: string; fields: Record<string, unknown>; photos: Array<{ file: string; exists: boolean }> };
          console.log(`    → ${p.url}`);
          console.log(`    title: ${p.fields.title}`);
          console.log(`    price: ${p.fields.price} ${p.fields.currency} · brand: ${p.fields.brand ?? "—"} · size: ${p.fields.size ?? "—"} · condition: ${p.fields.conditionLabel}`);
          console.log(`    category: ${p.fields.category ?? "—"}`);
          console.log(`    photos: ${p.photos.length} (${p.photos.filter((x) => !x.exists).length} missing)`);
        }
        for (const n of r.notes) console.log(`    · ${n}`);
      }
    if (out.results.some((r) => !r.ok)) process.exitCode = 1;
    if (mode !== "dry-run") process.exit(process.exitCode ?? 0);
  });

program
  .command("export")
  .description("Export APPROVED items to folders with numbered photos, listing.md and listing.json")
  .option("-s, --session <id>", "session id (default: latest)")
  .option("-o, --out <dir>", "export root (default: ./exports)")
  .option("--items <ids>", "comma-separated item ids (must all be approved)", list)
  .option("--keep-status", "keep items 'approved' instead of marking them 'exported'")
  .action(async (o) => {
    const s = store();
    const id = await s.resolveSessionId(o.session);
    const adapter = new ExportAdapter({ outDir: o.out });
    const out = await runLister(s, id, adapter, { itemIds: o.items, keepStatus: o.keepStatus, log: (m) => console.log(`  ${m}`) });
    const ok = out.results.filter((r) => r.ok).length;
    console.log(`✔ Exported ${ok}/${out.results.length} item(s) to ${adapter.outDir}/${id}`);
    if (ok !== out.results.length) process.exitCode = 1;
  });

program
  .command("status")
  .description("Show sessions, or the items of one session")
  .option("-s, --session <id>", "session id (omit to list all sessions)")
  .option("--json", "print JSON")
  .action(async (o) => {
    const s = store();
    if (!o.session) {
      const summaries = await s.summaries();
      if (o.json) return console.log(JSON.stringify(summaries, null, 2));
      if (!summaries.length) return console.log(`No sessions in ${s.dataDir}. Start with: video-2-vinted ingest <video>`);
      for (const x of summaries) {
        const c = x.counts;
        console.log(
          `${x.id}  ${x.name.padEnd(24).slice(0, 24)}  ${String(x.itemCount).padStart(3)} items  ` +
            `pending ${c.pending} · approved ${c.approved} · rejected ${c.rejected} · listed ${c.listed} · exported ${c.exported}`,
        );
      }
      return;
    }
    const session = await s.get(await s.resolveSessionId(o.session));
    if (o.json) return console.log(JSON.stringify(session, null, 2));
    const sum = summarizeSession(session);
    console.log(`${session.id} — ${session.name} (${session.video.originalName}, ${session.video.durationSec.toFixed(1)}s, ${sum.itemCount} items, max ${session.options.maxFrames} photos per item)`);
    for (const item of session.items) {
      let title = "(no draft)";
      try {
        title = effectiveListing(item)?.title ?? title;
      } catch {
        // invalid edits; show placeholder
      }
      const price = item.draft || Object.keys(item.edits).length ? effectiveListing(item)?.proposedPrice : null;
      console.log(
        `  #${String(item.index + 1).padStart(2)}  ${item.id}  ${item.status.padEnd(8)}  ${item.startSec.toFixed(1)}–${item.endSec.toFixed(1)}s  ` +
          `${item.frames.filter((f) => f.selected).length}/${item.frames.filter((f) => f.role === "photo").length} photos${item.frames.some((f) => f.role === "label") ? ` +${item.frames.filter((f) => f.role === "label").length} label` : ""}  ${price ? `${price.recommended} ${price.currency}  ` : ""}${title}`,
      );
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(`✖ ${err instanceof AppError ? err.message : errorMessage(err)}`);
  if (process.env.DEBUG && err instanceof Error) console.error(err.stack);
  process.exit(1);
});

