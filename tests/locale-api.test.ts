import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/server/app.js";
import { WorkspaceStore } from "../src/store/store.js";
import { MockProvider, analyzeSession, buildUserPrompt, type VisionInput, type VisionProvider } from "../src/providers/index.js";
import { FallbackPriceComps, HttpPriceComps } from "../src/pricing/index.js";
import { buildListingPlan } from "../src/listers/plan.js";
import { SessionSchema } from "../src/types/index.js";
import { seedSession, tempDir } from "./helpers/seed.js";

type Json = any;
const SID = "s-test-0001";
const SECRET = "sk-comps-secret-not-real";

let dir: string;
let store: WorkspaceStore;
let app: ReturnType<typeof createApp>;
let exportDir: string;

async function call(method: string, url: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { "content-type": "application/json" };
  }
  const res = await app.request(url, init);
  const text = await res.text();
  try {
    return { status: res.status, json: JSON.parse(text) };
  } catch {
    return { status: res.status, json: text };
  }
}
const item = (json: Json, id: string) => json.session.items.find((i: Json) => i.id === id);

beforeEach(async () => {
  dir = await tempDir("v2v-locale-");
  exportDir = path.join(dir, "exports");
  store = new WorkspaceStore(path.join(dir, "data"));
  await seedSession(store, { itemCount: 3, withDrafts: true });
  app = createApp({ store, uiDir: null, exportDir, env: { VIDEO_2_VINTED_PROVIDER: "mock" } });
});

describe("session locale & listing language selector (API)", () => {
  it("defaults from the domain and serializes taxonomy for every item", async () => {
    const { json } = await call("GET", `/api/sessions/${SID}`);
    expect(json.session.locale).toBeUndefined();
    expect(json.session.resolvedLocale).toMatchObject({ domain: "https://www.vinted.com", language: "en", currency: "USD", taxonomyLanguage: "en" });
    const t = json.session.items[0].taxonomy;
    expect(t.category).toMatchObject({ status: "mapped", key: "women/clothing/dresses", label: "Women > Clothing > Dresses" });
    expect(t.brand).toMatchObject({ status: "unmapped", original: "Acme" });
    expect(t.size).toMatchObject({ key: "letter:m" });
    expect(t.review).toEqual(["brand"]);
  });

  it("PATCH sets / clears locale fields, validates them, and re-labels the taxonomy", async () => {
    let r = await call("PATCH", `/api/sessions/${SID}`, { locale: { domain: "vinted.de" } });
    expect(r.status).toBe(200);
    expect(r.json.session.locale).toEqual({ domain: "https://www.vinted.de" });
    expect(r.json.session.resolvedLocale).toMatchObject({ language: "de", currency: "EUR" });
    expect(item(r.json, "it-0").taxonomy.category.label).toBe("Damen > Kleidung > Kleider");
    expect(item(r.json, "it-0").taxonomy.condition.label).toBe("Sehr gut");

    r = await call("PATCH", `/api/sessions/${SID}`, { locale: { language: "EN-gb" } });
    expect(r.json.session.locale).toEqual({ domain: "https://www.vinted.de", language: "en-GB" });
    expect(r.json.session.resolvedLocale.language).toBe("en-GB");

    expect((await call("PATCH", `/api/sessions/${SID}`, { locale: { language: "nl" } })).status).toBe(400);
    expect((await call("PATCH", `/api/sessions/${SID}`, { locale: { currency: "euro" } })).status).toBe(400);
    expect((await call("PATCH", `/api/sessions/${SID}`, { locale: { domain: "http://" } })).status).toBe(400);
    expect((await call("PATCH", `/api/sessions/${SID}`, { bogus: true })).status).toBe(400);

    r = await call("PATCH", `/api/sessions/${SID}`, { locale: { language: null, domain: null } });
    expect(r.json.session.locale).toBeUndefined();
    expect(r.json.session.resolvedLocale.language).toBe("en");
    // Stored on disk and still schema-valid.
    expect(SessionSchema.safeParse(JSON.parse(readFileSync(path.join(store.sessionDir(SID), "session.json"), "utf8"))).success).toBe(true);
  });

  it("analyze passes the chosen language to the provider and persists it; invalid languages are rejected", async () => {
    let r = await call("POST", `/api/sessions/${SID}/analyze`, { provider: "mock", scope: "all", hints: { language: "nl" } });
    expect(r.status).toBe(400);
    r = await call("POST", `/api/sessions/${SID}/analyze`, { provider: "mock", scope: "all", hints: { language: "de", domain: "vinted.fr" } });
    expect(r.status).toBe(200);
    expect(r.json.session.locale).toEqual({ language: "de", domain: "https://www.vinted.fr" });
    expect(item(r.json, "it-0").listing.language).toBe("de");
    expect(item(r.json, "it-0").taxonomy.language).toBe("de");
    // A later analyze without hints keeps using the session's language.
    r = await call("POST", `/api/sessions/${SID}/analyze`, { provider: "mock", scope: "all" });
    expect(item(r.json, "it-1").listing.language).toBe("de");
  });

  it("the chosen language reaches the provider hints and the prompt", async () => {
    await store.update(SID, (s) => void (s.locale = { domain: "https://www.vinted.lt" }));
    const seen: VisionInput[] = [];
    const spy: VisionProvider = { name: "spy", model: "1", analyze: async (input) => (seen.push(input), new MockProvider().analyze(input)) };
    await analyzeSession(store, SID, spy, { scope: "all", itemIds: ["it-0"] });
    expect(seen[0]!.hints).toMatchObject({ language: "lt", currency: "EUR", domain: "https://www.vinted.lt" });
    await analyzeSession(store, SID, spy, { scope: "all", itemIds: ["it-0"], hints: { language: "pl" } });
    expect(seen[1]!.hints!.language).toBe("pl");
    const prompt = buildUserPrompt({ language: "pl", currency: "PLN" }, 2);
    expect(prompt).toMatch(/language "pl" \(Polish\)/);
    expect(prompt).toMatch(/Women > Clothing > Dresses/);
  });

  it("ingest validates the language and stores explicit locale choices", async () => {
    const r = await call("POST", "/api/sessions/ingest", { path: "/nonexistent.mp4", hints: { language: "xx" } });
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("validation_error");
  });
});

describe("taxonomy endpoints", () => {
  it("GET /api/taxonomy returns the localized catalog; bad language → 400", async () => {
    const r = await call("GET", "/api/taxonomy?language=fr");
    expect(r.status).toBe(200);
    expect(r.json.taxonomy.language).toBe("fr");
    expect(r.json.taxonomy.categories.find((c: Json) => c.key === "women/clothing/dresses").label).toBe("Femmes > Vêtements > Robes");
    expect(r.json.taxonomy.conditions.find((c: Json) => c.key === "good").label).toBe("Bon état");
    expect((await call("GET", "/api/taxonomy?domain=vinted.pl")).json.taxonomy.language).toBe("pl");
    expect((await call("GET", "/api/taxonomy?language=zz")).status).toBe(400);
  });

  it("POST /api/taxonomy/map maps free text", async () => {
    const r = await call("POST", "/api/taxonomy/map", { category: "Robe midi", brand: "levis", size: "38", domain: "vinted.it" });
    expect(r.json.taxonomy.category).toMatchObject({ key: "women/clothing/dresses", label: "Donna > Abbigliamento > Abiti" });
    expect(r.json.taxonomy.brand.label).toBe("Levi's");
    expect(r.json.taxonomy.size).toMatchObject({ key: "clothing_eu:38" });
    expect(r.json.taxonomy.condition.status).toBe("empty");
  });
});

describe("price comps endpoints", () => {
  it("suggests and stores a price per item without changing price or status", async () => {
    await call("PATCH", `/api/sessions/${SID}/items/it-0`, { status: "approved" });
    const r = await call("POST", `/api/sessions/${SID}/items/it-0/price-comps`);
    expect(r.status).toBe(200);
    expect(r.json.suggestion).toMatchObject({ source: "offline", categoryKey: "women/clothing/dresses", currency: "EUR" });
    const it0 = item(r.json, "it-0");
    expect(it0.status).toBe("approved"); // storing a suggestion is not a content edit
    expect(it0.listing.proposedPrice.recommended).toBe(10);
    expect(it0.priceComps.recommended).toBe(r.json.suggestion.recommended);
    // No listing yet → 400
    await seedSession(store, { itemCount: 1, id: "s-test-empty" });
    expect((await call("POST", "/api/sessions/s-test-empty/items/it-0/price-comps")).status).toBe(400);
  });

  it("session apply never overwrites a user-edited price; applying re-pends approved items (gate unchanged)", async () => {
    await call("PATCH", `/api/sessions/${SID}/items/it-1`, { fields: { proposedPrice: { min: 1, recommended: 99, max: 120, currency: "EUR" } } });
    await call("PATCH", `/api/sessions/${SID}/items/it-0`, { status: "approved" });
    const r = await call("POST", `/api/sessions/${SID}/price-comps`, { apply: true });
    expect(r.status).toBe(200);
    const byId = Object.fromEntries(r.json.suggestions.map((s: Json) => [s.itemId, s]));
    expect(byId["it-1"]).toMatchObject({ applied: false, note: expect.stringMatching(/edited by you/) });
    expect(item(r.json, "it-1").listing.proposedPrice.recommended).toBe(99);
    expect(byId["it-0"].applied).toBe(true);
    expect(item(r.json, "it-0").listing.proposedPrice.recommended).toBe(byId["it-0"].suggestion.recommended);
    expect(item(r.json, "it-0").status).toBe("pending");
    // Export still refuses unapproved items.
    expect((await call("POST", `/api/sessions/${SID}/export`, { itemIds: ["it-0"] })).status).toBe(400);
    // Without apply nothing changes.
    const before = item((await call("GET", `/api/sessions/${SID}`)).json, "it-2").listing.proposedPrice;
    const r2 = await call("POST", `/api/sessions/${SID}/price-comps`, {});
    expect(item(r2.json, "it-2").listing.proposedPrice).toEqual(before);
  });

  it("free-form POST /api/price-comps and analyze { comps: true }", async () => {
    const r = await call("POST", "/api/price-comps", { category: "Herren > Schuhe > Sneaker", brand: "Nike", condition: "very_good", domain: "vinted.pl" });
    expect(r.json.suggestion).toMatchObject({ currency: "PLN", categoryKey: "men/shoes/trainers", source: "offline" });
    expect((await call("POST", "/api/price-comps", { condition: "mint" })).status).toBe(400);
    const a = await call("POST", `/api/sessions/${SID}/analyze`, { provider: "mock", scope: "all", comps: true });
    expect(a.json.session.items.every((i: Json) => i.priceComps?.source === "offline")).toBe(true);
    // The analyzed draft's own price is kept; the suggestion is separate.
    expect(a.json.session.items[0].listing.proposedPrice.recommended).not.toBeNaN();
  });

  it("an external provider that fails falls back to offline (reason recorded, secret never exposed)", async () => {
    const failing = new FallbackPriceComps(
      new HttpPriceComps({ url: "https://comps.example/s", apiKey: SECRET, timeoutMs: 250, fetchImpl: async () => new Response("nope", { status: 503 }) }),
    );
    app = createApp({
      store,
      uiDir: null,
      exportDir,
      env: { VIDEO_2_VINTED_PROVIDER: "mock", VIDEO_2_VINTED_PRICE_COMPS_URL: "https://comps.example/s", VIDEO_2_VINTED_PRICE_COMPS_KEY: SECRET },
      priceComps: failing,
    });
    const r = await call("POST", `/api/sessions/${SID}/items/it-0/price-comps`);
    expect(r.json.suggestion).toMatchObject({ source: "offline", fallbackReason: expect.stringMatching(/HTTP 503/) });
    const health = await call("GET", "/api/health");
    expect(health.json.priceComps).toEqual({ external: true, timeoutMs: 3000 });
    const all = JSON.stringify(health.json) + JSON.stringify(r.json);
    expect(all).not.toContain(SECRET);
    expect(JSON.stringify(health.json)).not.toContain("comps.example");
  });
});

describe("export, plan and backward compatibility", () => {
  it("export and the assisted-lister plan include localized taxonomy; old sessions load unchanged", async () => {
    // Write a session as stored by earlier versions: no locale, no priceComps, no labelInfo in drafts.
    const file = path.join(store.sessionDir(SID), "session.json");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    delete raw.locale;
    for (const it of raw.items) {
      delete it.priceComps;
      delete it.draft.labelInfo;
    }
    raw.options.maxFrames = 4;
    writeFileSync(file, JSON.stringify(raw));
    const loaded = await store.get(SID);
    expect(loaded.locale).toBeUndefined();
    expect(loaded.items[0]!.priceComps).toBeUndefined();
    expect(loaded.options.maxFrames).toBe(4);

    await call("PATCH", `/api/sessions/${SID}`, { locale: { domain: "vinted.lt" } });
    await call("PATCH", `/api/sessions/${SID}/items/it-0`, { status: "approved" });
    await call("POST", `/api/sessions/${SID}/items/it-0/price-comps`);

    const plan = buildListingPlan(store, await store.get(SID), (await store.get(SID)).items[0]!, "https://www.vinted.lt");
    expect(plan.language).toBe("lt");
    expect(plan.fields).toMatchObject({
      conditionLabel: "Very good",
      localizedConditionLabel: "Labai geras",
      categoryLabel: "Moterims > Drabužiai > Suknelės",
      brandLabel: "Acme",
      sizeLabel: "M",
    });
    expect(plan.taxonomy.review).toEqual(["brand"]);
    expect(plan.manualSteps.join(" ")).toMatch(/brand: "Acme" is not in the built-in taxonomy/);
    expect(plan.priceComps?.source).toBe("offline");

    const dry = await call("POST", `/api/sessions/${SID}/list`, { mode: "dry-run" });
    expect(dry.json.results[0].plan.fields.localizedConditionLabel).toBe("Labai geras");
    expect(dry.json.results[0].plan.url).toBe("https://www.vinted.lt/items/new");

    const ex = await call("POST", `/api/sessions/${SID}/export`, {});
    expect(ex.status).toBe(200);
    const outDir = ex.json.results[0].outputDir as string;
    const json = JSON.parse(readFileSync(path.join(outDir, "listing.json"), "utf8"));
    expect(json.locale).toEqual({ domain: "https://www.vinted.lt", language: "lt", currency: "EUR" });
    expect(json.taxonomy.category).toMatchObject({ key: "women/clothing/dresses", label: "Moterims > Drabužiai > Suknelės" });
    expect(json.priceComps.source).toBe("offline");
    const md = readFileSync(path.join(outDir, "listing.md"), "utf8");
    expect(md).toMatch(/## Vinted taxonomy \(lt, best-effort built-in mapping\)/);
    expect(md).toMatch(/unmapped — kept as typed: "Acme"/);
    expect(md).toMatch(/\*\*Condition:\*\* Labai geras/);
    expect(md).toMatch(/not official Vinted catalog ids/);
    expect(existsSync(path.join(outDir, "01.jpg"))).toBe(true);
  });
});

describe("CLI", () => {
  const run = promisify(execFile);
  const tsx = path.resolve("node_modules/.bin/tsx");
  const cli = (args: string[]) => run(tsx, ["src/cli/index.ts", "--data-dir", path.join(dir, "data"), ...args], { env: { ...process.env, VINTED_DOMAIN: "" }, timeout: 60_000 });

  it("validates --language, maps free text, suggests prices and sets the session locale", async () => {
    await expect(cli(["analyze", "--language", "nl"])).rejects.toMatchObject({ stderr: expect.stringMatching(/unsupported listing language "nl"/) });
    const map = await cli(["taxonomy", "--category", "Robe midi", "--size", "38", "--language", "de", "--json"]);
    expect(JSON.parse(map.stdout).category).toMatchObject({ key: "women/clothing/dresses", label: "Damen > Kleidung > Kleider" });
    const price = await cli(["price", "--category", "Men > Shoes > Trainers", "--brand", "Nike", "--condition", "very_good", "--domain", "vinted.co.uk", "--json"]);
    expect(JSON.parse(price.stdout)).toMatchObject({ currency: "GBP", source: "offline" });
    const loc = await cli(["locale", "--session", SID, "--domain", "vinted.ee", "--json"]);
    expect(JSON.parse(loc.stdout).resolved).toMatchObject({ domain: "https://www.vinted.ee", language: "et", currency: "EUR" });
    const tax = await cli(["taxonomy", "--session", SID]);
    expect(tax.stdout).toMatch(/Naised > Riided > Kleidid/);
    const sug = await cli(["price", "--session", SID, "--json"]);
    expect(JSON.parse(sug.stdout)).toHaveLength(3);
    expect((await store.get(SID)).items.every((i) => i.priceComps?.source === "offline")).toBe(true);
  });
});
