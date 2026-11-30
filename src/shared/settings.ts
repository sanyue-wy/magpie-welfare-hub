import type { Settings } from "./types.ts";
import { readJson, updateJson } from "./json.ts";
import { clampNumber, isPlainObject } from "./validate.ts";

export const DEFAULT_SETTINGS: Settings = {
  checkinTimeoutMs: 15_000,
  cliTimeoutMs: 30_000,
  loginTimeoutMs: 600_000,
  browser: {
    kind: "auto",
    executablePath: "",
  },
  remote: {
    sshHost: "LightsailUS",
    localPort: 13_431,
    remotePort: 3_431,
    baseUrl: "",
    connect: true,
    timeoutMs: 15_000,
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
  const kind = String(browser.kind ?? base.browser.kind);
  return {
    checkinTimeoutMs: clampNumber(
      p.checkinTimeoutMs ?? base.checkinTimeoutMs,
      base.checkinTimeoutMs,
      1_000,
      60_000,
    ),
    cliTimeoutMs: clampNumber(p.cliTimeoutMs ?? base.cliTimeoutMs, base.cliTimeoutMs, 1_000, 120_000),
    loginTimeoutMs: clampNumber(
      p.loginTimeoutMs ?? base.loginTimeoutMs,
      base.loginTimeoutMs,
      30_000,
      1_800_000,
    ),
    browser: {
      kind: kind === "edge" || kind === "chrome" ? kind : "auto",
      executablePath:
        typeof browser.executablePath === "string"
          ? browser.executablePath.trim()
          : base.browser.executablePath,
    },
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

export function publicSettings(s: Settings): Settings {
  return JSON.parse(JSON.stringify(s));
}
