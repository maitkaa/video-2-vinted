#!/usr/bin/env node
import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { Command, InvalidArgumentError, Option } from "commander";
import { WorkspaceStore, summarizeSession } from "../store/store.js";
import { effectiveListing, selectApprovedItems } from "../store/operations.js";
import { ingestVideo } from "../pipeline/ingest.js";
import { analyzeSession, AnalyzeScopeSchema } from "../providers/analyze.js";
import { createProvider, PROVIDER_NAMES } from "../providers/factory.js";
import { ExportAdapter } from "../listers/export.js";
import { VINTED_LIST_MODES, VintedPlaywrightLister, loginInteractive, type ConfirmFn, type VintedListMode } from "../listers/vinted.js";
import { runLister } from "../listers/run.js";
import { startServer } from "../server/index.js";
import { normalizeDomain, type ExtractOptionsInput, type ProviderHints } from "../types/index.js";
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

program
  .command("ingest")
  .description("Extract items + sharpest frames from a video into a new session")
  .argument("<video>", "path to the video file")
  .option("-n, --name <name>", "session name")
  .option("--min-stable-sec <sec>", "minimum still time per item (default 1.5)", num("min-stable-sec"))
  .option("--motion-threshold <0..1>", "frame-difference threshold for 'still' (default 0.06)", num("motion-threshold"))
  .option("--max-frames <n>", "sharpest frames kept per item (default 4)", num("max-frames"))
  .option("--sample-fps <fps>", "motion analysis sampling rate (default 4)", num("sample-fps"))
  .option("--no-merge-similar", "don't merge adjacent segments that look identical")
  .option("-a, --analyze", "run the vision provider right after extraction")
  .addOption(providerOption())
  .option("--language <code>", "listing language, e.g. en, lt, fr")
  .option("--currency <code>", "price currency, e.g. EUR")
  .option("--domain <url>", "Vinted domain (used for language/currency defaults)")
  .action(async (video: string, o) => {
    const s = store();
    const options: ExtractOptionsInput = {
      ...(o.minStableSec !== undefined && { minStableSec: o.minStableSec }),
      ...(o.motionThreshold !== undefined && { motionThreshold: o.motionThreshold }),
      ...(o.maxFrames !== undefined && { maxFrames: o.maxFrames }),
      ...(o.sampleFps !== undefined && { sampleFps: o.sampleFps }),
      mergeSimilar: o.mergeSimilar,
    };
    const provider = o.analyze ? createProvider(o.provider) : null;
    let session = await ingestVideo(s, { videoPath: video, name: o.name, options, onProgress: (m) => console.log(`  ${m}`) });
    console.log(`✔ Session ${session.id}: ${session.items.length} item(s) detected`);
    if (provider) {
      const out = await analyzeSession(s, session.id, provider, { hints: hintsFrom(o) }, (m) => console.log(`  ${m}`));
      session = out.session;
      console.log(`✔ Analyzed ${out.analyzed.length} item(s) with ${provider.name}:${provider.model}${out.failed.length ? `, ${out.failed.length} failed` : ""}`);
    }
    console.log(`Next: video-2-vinted review   (open the review UI)`);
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
    console.log(`${session.id} — ${session.name} (${session.video.originalName}, ${session.video.durationSec.toFixed(1)}s, ${sum.itemCount} items)`);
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
          `${item.frames.filter((f) => f.selected).length}/${item.frames.length} photos  ${price ? `${price.recommended} ${price.currency}  ` : ""}${title}`,
      );
    }
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(`✖ ${err instanceof AppError ? err.message : errorMessage(err)}`);
  if (process.env.DEBUG && err instanceof Error) console.error(err.stack);
  process.exit(1);
});

