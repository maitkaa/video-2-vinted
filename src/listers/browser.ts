import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

/** Candidate Chrome/Chromium executables, in priority order. */
export function browserCandidates(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const list: string[] = [];
  if (env.BROWSER_EXECUTABLE_PATH) list.push(env.BROWSER_EXECUTABLE_PATH);
  if (platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
    );
  } else if (platform === "win32") {
    const roots = [env["PROGRAMFILES"], env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter((r): r is string => !!r);
    for (const root of roots) {
      list.push(
        path.win32.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        path.win32.join(root, "Chromium", "Application", "chrome.exe"),
        path.win32.join(root, "Microsoft", "Edge", "Application", "msedge.exe"),
      );
    }
  } else {
    list.push(
      "/usr/bin/google-chrome-stable",
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/brave-browser",
    );
  }
  return list;
}

/** First existing browser executable, or null. */
export function detectBrowser(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  exists: (p: string) => boolean = existsSync,
): string | null {
  return browserCandidates(platform, env).find((p) => exists(p)) ?? null;
}

export function defaultProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.VINTED_PROFILE_DIR || path.join(os.homedir(), ".config", "video-2-vinted", "browser-profile"));
}
