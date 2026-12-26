import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(import.meta.dirname, "..");
const FILE = path.join(ROOT, ".github/workflows/ci.yml");
const text = readFileSync(FILE, "utf8");

/** Parse YAML with PyYAML if available (no YAML dependency in this project); null when not installed. */
function parseYaml(): any | null {
  const r = spawnSync("python3", ["-I", "-c", "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1], encoding='utf-8'))))", FILE], { encoding: "utf8" });
  return r.status === 0 ? JSON.parse(r.stdout) : null;
}
const parsed = parseYaml();

describe("GitHub Actions CI workflow", () => {
  it("is plain, tab-free YAML without secrets", () => {
    expect(text).not.toMatch(/\t/);
    expect(text).not.toMatch(/secrets\./);
    expect(text).not.toMatch(/API_KEY/);
  });

  it.skipIf(!parsed)("parses and runs install → typecheck → test → build on push and pull_request", () => {
    // YAML 1.1 (PyYAML) reads the bare `on` key as boolean true; GitHub reads it as "on".
    const on = parsed.on ?? parsed.true;
    expect(Object.keys(on).sort()).toEqual(["pull_request", "push"]);
    const job = parsed.jobs.test;
    expect(job["runs-on"]).toBe("ubuntu-latest");
    expect(job.strategy.matrix.node).toEqual([22, 24]);
    const steps: Array<{ uses?: string; run?: string; with?: Record<string, unknown> }> = job.steps;
    const uses = steps.map((s) => s.uses).filter(Boolean);
    expect(uses).toEqual(expect.arrayContaining(["actions/checkout@v4", "pnpm/action-setup@v4", "actions/setup-node@v4"]));
    const runs = steps.map((s) => s.run ?? "").join("\n");
    expect(runs).toMatch(/apt-get install -y --no-install-recommends ffmpeg/);
    const order = ["pnpm install --frozen-lockfile", "pnpm typecheck", "pnpm test", "pnpm build"].map((cmd) => runs.indexOf(cmd));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(steps.find((s) => s.uses === "actions/setup-node@v4")!.with).toMatchObject({ "node-version": "${{ matrix.node }}", cache: "pnpm" });
    expect(job.env.VIDEO_2_VINTED_PROVIDER).toBe("mock");
  });

  it("pins the pnpm major that wrote the lockfile, and the Node versions match package.json engines", () => {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect(pkg.engines.node).toBe(">=22.12");
    expect(text).toMatch(/version: 12\.\d+\.\d+/);
    expect(readFileSync(path.join(ROOT, "pnpm-lock.yaml"), "utf8")).toMatch(/^lockfileVersion: '9\.0'/);
  });
});
