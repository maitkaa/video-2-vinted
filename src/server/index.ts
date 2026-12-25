import { serve } from "@hono/node-server";
import type { AddressInfo } from "node:net";
import { createApp, type AppOptions } from "./app.js";

export { createApp, serializeSession, findUiDir } from "./app.js";

export interface StartServerOptions extends AppOptions {
  port?: number;
  host?: string;
}

/** Start the local review server (binds to 127.0.0.1 by default — it is a local tool, not a public service). */
export async function startServer(opts: StartServerOptions): Promise<{ url: string; close: () => Promise<void> }> {
  const app = createApp(opts);
  const host = opts.host ?? "127.0.0.1";
  await opts.store.init();
  return new Promise((resolve, reject) => {
    const server = serve({ fetch: app.fetch, port: opts.port ?? 5174, hostname: host }, (info: AddressInfo) => {
      const shownHost = host === "0.0.0.0" || host === "::" ? "localhost" : host;
      resolve({
        url: `http://${shownHost}:${info.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
    server.on("error", reject);
  });
}
