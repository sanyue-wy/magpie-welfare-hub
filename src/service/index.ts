import { createApp, type WelfareApp } from "./app.ts";
import { redact } from "../shared/redact.ts";

let starting: Promise<WelfareApp> | null = null;

export interface MagpieServerOptions {
  port?: number;
  [key: string]: unknown;
}

/**
 * Idempotent service start. Magpie may call server() more than once; a failed
 * start is retried on the next call instead of being cached.
 */
export async function startService(options: MagpieServerOptions = {}): Promise<WelfareApp> {
  if (!starting) {
    const port = Number(options.port ?? process.env.MAGPIE_WELFARE_HUB_PORT ?? 4391);
    starting = createApp({ port: Number.isInteger(port) ? port : 4391 }).catch((err) => {
      starting = null;
      throw err;
    });
  }
  return starting;
}

const plugin = {
  id: "magpie-welfare-hub",
  async server(_input: unknown, options?: MagpieServerOptions) {
    try {
      await startService(options ?? {});
      return {};
    } catch (err) {
      // Another Welfare Hub Service may already own the port (host restart or a
      // standalone debug run). Attach to it only when its health handshake matches.
      const port = Number(options?.port ?? process.env.MAGPIE_WELFARE_HUB_PORT ?? 4391);
      if (await attachIfRunning(port)) {
        console.warn(`[welfare-hub] attaching to the existing Service on 127.0.0.1:${port}`);
        return {};
      }
      console.error(`[welfare-hub] service start failed: ${redact(String((err as any)?.stack ?? err))}`);
      throw err;
    }
  },
};

async function attachIfRunning(port: number): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1) return false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(1_500),
      redirect: "error",
    });
    if (!res.ok) return false;
    const data = (await res.json()) as any;
    return data?.app === "magpie-welfare-hub" && data?.protocol === 1;
  } catch {
    return false;
  }
}

export default plugin;
