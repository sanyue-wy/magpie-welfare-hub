import type { Settings } from "./types.ts";
import { readJson, updateJson } from "./json.ts";
import { clampNumber, isPlainObject } from "./validate.ts";
import { splitProxy } from "./proxy.ts";

export const DEFAULT_SETTINGS: Settings = {
  checkinTimeoutMs: 15_000,
  cliTimeoutMs: 30_000,
  browser: {
    kind: "auto",
    executablePath: "",
  },
  proxyUrl: "",
  remote: {
    sshHost: "LightsailUS",
    localPort: 13_431,
    remotePort: 3_431,
    baseUrl: "",
    connect: true,
    timeoutMs: 15_000,
  },
  extension: {
    // Empty by default: the extension must be paired before it is accepted.
    allowedOrigin: "",
  },
};

export async function readSettings(path: string): Promise<Settings> {
  const raw = await readJson<Partial<Settings>>(path, {});
  return mergeSettings(DEFAULT_SETTINGS, raw);
}

export async function saveSettings(path: string, patch: unknown): Promise<Settings> {
  let saved: Settings = DEFAULT_SETTINGS;
  await updateJson<Partial<Settings>>(path, {}, (current) => {
    const merged = mergeSettings(mergeSettings(DEFAULT_SETTINGS, current), patch);
    saved = merged;
    return merged;
  });
  return saved;
}

export function mergeSettings(base: Settings, patch: unknown): Settings {
  const p = isPlainObject(patch) ? patch : {};
  const remote = isPlainObject(p.remote) ? p.remote : {};
  const browser = isPlainObject(p.browser) ? p.browser : {};
  const extension = isPlainObject(p.extension) ? p.extension : {};
  const kind = String(browser.kind ?? base.browser.kind);
  return {
    checkinTimeoutMs: clampNumber(
      p.checkinTimeoutMs ?? base.checkinTimeoutMs,
      base.checkinTimeoutMs,
      1_000,
      60_000,
    ),
    cliTimeoutMs: clampNumber(p.cliTimeoutMs ?? base.cliTimeoutMs, base.cliTimeoutMs, 1_000, 120_000),
    browser: {
      kind: kind === "edge" || kind === "chrome" ? kind : "auto",
      executablePath:
        typeof browser.executablePath === "string"
          ? browser.executablePath.trim()
          : base.browser.executablePath,
    },
    extension: {
      allowedOrigin: extensionOrigin(String(extension.allowedOrigin ?? base.extension.allowedOrigin)),
    },
    proxyUrl: proxyUrlOr(p.proxyUrl, base.proxyUrl ?? ""),
    remote: {
      sshHost: stringOr(remote.sshHost, base.remote.sshHost),
      localPort: clampNumber(remote.localPort ?? base.remote.localPort, base.remote.localPort, 1, 65_535),
      remotePort: clampNumber(
        remote.remotePort ?? base.remote.remotePort,
        base.remote.remotePort,
        1,
        65_535,
      ),
      baseUrl: stringOr(remote.baseUrl, base.remote.baseUrl).replace(/\/+$/, ""),
      connect: typeof remote.connect === "boolean" ? remote.connect : base.remote.connect,
      timeoutMs: clampNumber(remote.timeoutMs ?? base.remote.timeoutMs, base.remote.timeoutMs, 1_000, 60_000),
    },
  };
}

function stringOr(v: unknown, fallback: string): string {
  return typeof v === "string" && v.trim() ? v.trim() : fallback;
}

/**
 * Accept a proxy URL and keep only its `host:port`. Credentials (`user:pass@`)
 * are stripped here — they must be written to the vault, never settings.
 */
function proxyUrlOr(v: unknown, fallback: string): string {
  if (typeof v !== "string") return fallback;
  const trimmed = v.trim();
  if (!trimmed) return "";
  const split = splitProxy(trimmed);
  return split.sanitized ?? fallback;
}

/**
 * Only a `chrome-extension://<32 lowercase a-p>` origin is accepted. Anything
 * else (http, an arbitrary extension id, a path) becomes empty, which disables
 * extension pairing rather than widening CORS to something unintended.
 */
export function extensionOrigin(raw: string): string {
  const value = raw.trim();
  if (!value) return "";
  const match = /^chrome-extension:\/\/([a-p]{32})\/?$/.exec(value);
  return match ? `chrome-extension://${match[1]}` : "";
}

export function publicSettings(s: Settings): Settings {
  return JSON.parse(JSON.stringify(s));
}
