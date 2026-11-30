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
    starting = createApp({ port: configuredPort(options) }).catch((err) => {
      starting = null;
      throw err;
    });
  }
  return starting;
}

/**
 * The host may pass `port: 0` while (re)loading a plugin, meaning "pick
 * anything". The page addresses this Service by the configured fixed port, so
 * treat non-positive values as the default instead of binding an ephemeral port.
 */
export function configuredPort(options: MagpieServerOptions = {}): number {
  const raw = Number(options.port ?? process.env.MAGPIE_WELFARE_HUB_PORT ?? 4391);
  return Number.isInteger(raw) && raw > 0 && raw <= 65_535 ? raw : 4391;
}

/**
 * Health probe for a Service that may not belong to this process.
 */
export async function healthyService(
  port: number,
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 1_500,
): Promise<boolean> {
  if (!Number.isInteger(port) || port < 1) return false;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    if (!res.ok) return false;
    const data = (await res.json()) as any;
    return data?.app === "magpie-welfare-hub" && data?.protocol === 1;
  } catch {
    return false;
  }
}

export interface WatchOptions {
  intervalMs?: number;
  /** Called with the newly bound app so tests can close it. */
  onTakeover?: (app: WelfareApp) => void;
  /** Injection point for tests; defaults to binding the real data directory. */
  create?: (port: number) => Promise<WelfareApp>;
  /** Injection point for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

let activeWatchdog: (() => void) | null = null;

/**
 * Magpie restarts its plugin host while the previous Service may still be
 * alive. The new host then fails to bind and "attaches" to the old Service —
 * but the old host exits moments later and takes that Service with it, leaving
 * the port with no owner. The page then reports "本地 Service 暂时不可达" until
 * the user manually restarts Magpie.
 *
 * This watchdog notices the attached Service disappearing and binds the port
 * itself. It stays quiet while the Service is healthy and retries on the next
 * tick if the port is still held by someone else.
 *
 * Returns a stop function.
 */
export function watchAttachedService(port: number, opts: WatchOptions = {}): () => void {
  const intervalMs = Math.max(50, opts.intervalMs ?? 2_000);
  const fetchImpl = opts.fetchImpl ?? fetch;
  const create = opts.create ?? ((p: number) => createApp({ port: p }));
  let misses = 0;
  let stopped = false;

  const timer = setInterval(async () => {
    if (stopped || starting) return;
    if (await healthyService(port, fetchImpl)) {
      misses = 0;
      return;
    }
    // One missed probe is usually a slow moment; two in a row (~4s at the
    // default cadence) mean the Service is really gone.
    misses += 1;
    if (misses < 2) return;
    misses = 0;
    try {
      const app = await create(port);
      if (stopped) {
        await app.close().catch(() => {});
        return;
      }
      starting = Promise.resolve(app);
      stop();
      console.warn(`[welfare-hub] took over 127.0.0.1:${port} after the previous Service exited`);
      opts.onTakeover?.(app);
    } catch {
      // Someone still holds the port (another host or a slow shutdown). Keep
      // watching instead of giving up: the next tick will try again.
      starting = null;
    }
  }, intervalMs);

  // Do not keep the process alive on behalf of a watchdog alone.
  try {
    (timer as any).unref?.();
  } catch {}

  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (activeWatchdog === stop) activeWatchdog = null;
  }

  activeWatchdog = stop;
  return stop;
}

/** Test helper: stop any watchdog and forget a previously bound Service. */
export function stopActiveWatchdog(): void {
  activeWatchdog?.();
  activeWatchdog = null;
  starting = null;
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
      const port = configuredPort(options ?? {});
      if (await healthyService(port)) {
        console.warn(`[welfare-hub] attaching to the existing Service on 127.0.0.1:${port}`);
        // That Service dies with the previous host, so watch it and take over.
        // Magpie may call server() repeatedly; keep a single watchdog.
        if (!activeWatchdog) watchAttachedService(port);
        return {};
      }
      console.error(`[welfare-hub] service start failed: ${redact(String((err as any)?.stack ?? err))}`);
      throw err;
    }
  },
};

export default plugin;
