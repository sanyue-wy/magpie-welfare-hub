import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { ExtensionToken, Site, VaultData } from "../shared/types.ts";
import type { Vault } from "../shared/vault.ts";
import { ApiError } from "./store.ts";

/**
 * MV3 companion extension support.
 *
 * Pairing is a two-step handshake so that a page cannot silently mint a
 * long-lived credential:
 *   1. the user clicks "开始配对" in the Magpie page; the Service keeps a
 *      one-time 6-digit code in memory for 5 minutes;
 *   2. the extension sends that code with its own `chrome-extension://` origin;
 *      the Service pins that origin in settings and returns a random token,
 *      stored only as a SHA-256 hash.
 *
 * The plaintext token is returned exactly once, at pairing. Every later
 * extension request carries it in `X-Extension-Token` and must come from the
 * pinned origin. Revoking deletes the hashes, so the token can never be
 * replayed even if it leaked.
 */

export const PAIR_CODE_TTL_MS = 5 * 60_000;
const MAX_EXTENSION_TOKENS = 8;

export interface PairingCode {
  code: string;
  expiresAt: number;
}

export interface ExtensionAuth {
  ok: boolean;
  reason?: "missing" | "unknown" | "origin";
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

/** Six digits, crypto-random; kept in memory only, never written to disk. */
export function newPairingCode(now: number): PairingCode {
  return { code: String(randomInt(0, 1_000_000)).padStart(6, "0"), expiresAt: now + PAIR_CODE_TTL_MS };
}

/**
 * Issue a token for a pinned origin. The hash is persisted; the plaintext is
 * returned to the caller once and never stored.
 */
export async function issueExtensionToken(
  vault: Vault,
  origin: string,
  nowIso: string,
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const record: ExtensionToken = { hash: hashToken(token), origin, createdAt: nowIso };
  await vault.update((data) => {
    const list = [...(data.extensionTokens ?? [])];
    // One live token per origin: re-pairing replaces the previous one.
    const kept = list.filter((entry) => entry.origin !== origin);
    kept.push(record);
    data.extensionTokens = kept.slice(-MAX_EXTENSION_TOKENS);
    return data;
  });
  return token;
}

/**
 * Constant-time check against stored hashes; also enforces the pinned origin.
 * A request without an Origin header is accepted when the token itself is
 * valid: the token is the secret, and some extension fetches omit Origin. A
 * *different* Origin is always rejected.
 */
export async function verifyExtensionToken(
  vault: Vault,
  supplied: string,
  origin: string,
): Promise<ExtensionAuth> {
  if (!supplied) return { ok: false, reason: "missing" };
  const wanted = hashToken(supplied);
  const found = await vault.with((data: VaultData) => {
    for (const entry of data.extensionTokens ?? []) {
      if (sameHash(entry.hash, wanted)) return { entry, matched: true };
    }
    return { entry: null, matched: false };
  });
  if (!found.matched || !found.entry) return { ok: false, reason: "unknown" };
  if (origin && found.entry.origin !== origin) return { ok: false, reason: "origin" };
  return { ok: true };
}

export async function touchExtensionToken(vault: Vault, supplied: string, nowIso: string): Promise<void> {
  const wanted = hashToken(supplied);
  await vault.update((data) => {
    for (const entry of data.extensionTokens ?? []) {
      if (sameHash(entry.hash, wanted)) entry.lastUsedAt = nowIso;
    }
    return data;
  });
}

export async function revokeExtensionTokens(vault: Vault): Promise<number> {
  let removed = 0;
  await vault.update((data) => {
    removed = data.extensionTokens?.length ?? 0;
    delete data.extensionTokens;
    return data;
  });
  return removed;
}

export async function extensionTokenCount(vault: Vault): Promise<number> {
  return vault.with((data) => data.extensionTokens?.length ?? 0);
}

/* -------------------------------------------------------------------------- */
/* Capture payload validation                                                  */
/* -------------------------------------------------------------------------- */

export interface ExtensionCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
}

export interface ExtensionCapture {
  origin: string;
  cookies: ExtensionCookie[];
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

const MAX_COOKIES = 100;
const MAX_COOKIE_LEN = 4096;
const MAX_VALUE_LEN = 8192;

function asString(value: unknown, limit = MAX_VALUE_LEN): string {
  return typeof value === "string" && value.length <= limit ? value : "";
}

/** Host suffix match, so a site can never receive a cookie for another domain. */
function cookieDomainMatches(host: string, domain: string): boolean {
  if (!domain) return true;
  const d = domain.replace(/^\./, "").toLowerCase();
  return host === d || host.endsWith(`.${d}`);
}

/**
 * Normalise the extension's payload. Anything malformed is dropped rather than
 * rejected wholesale, so one odd cookie cannot discard the whole capture.
 */
export function normalizeCapture(raw: unknown): ExtensionCapture {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const origin = asString(body.origin, 2048);
  const cookies: ExtensionCookie[] = [];
  if (Array.isArray(body.cookies)) {
    for (const item of body.cookies.slice(0, MAX_COOKIES)) {
      if (!item || typeof item !== "object") continue;
      const entry = item as Record<string, unknown>;
      const name = asString(entry.name, 256);
      const value = asString(entry.value, MAX_COOKIE_LEN);
      if (!name || !value) continue;
      cookies.push({
        name,
        value,
        ...(asString(entry.domain, 256) ? { domain: asString(entry.domain, 256) } : {}),
        ...(asString(entry.path, 256) ? { path: asString(entry.path, 256) } : {}),
      });
    }
  }
  const localStorage: Record<string, string> = {};
  if (body.localStorage && typeof body.localStorage === "object") {
    for (const [key, value] of Object.entries(body.localStorage as Record<string, unknown>)) {
      if (typeof value !== "string" || !key || value.length > MAX_VALUE_LEN) continue;
      localStorage[key] = value;
    }
  }
  const sessionStorage: Record<string, string> = {};
  if (body.sessionStorage && typeof body.sessionStorage === "object") {
    for (const [key, value] of Object.entries(body.sessionStorage as Record<string, unknown>)) {
      if (typeof value !== "string" || !key || value.length > MAX_VALUE_LEN) continue;
      sessionStorage[key] = value;
    }
  }
  return { origin, cookies, localStorage, sessionStorage };
}

/**
 * Build the `Cookie` header from captured cookies, keeping only those that
 * belong to the site's own host. Never sends a cookie from another domain.
 */
export function cookieHeaderFor(site: Site, cookies: ExtensionCookie[]): string {
  let host = "";
  try {
    host = new URL(site.origin).hostname.toLowerCase();
  } catch {
    return "";
  }
  const pairs: string[] = [];
  const seen = new Set<string>();
  for (const cookie of cookies) {
    if (!cookieDomainMatches(host, cookie.domain ?? "")) continue;
    if (seen.has(cookie.name)) continue;
    seen.add(cookie.name);
    pairs.push(`${cookie.name}=${cookie.value}`);
  }
  return pairs.join("; ");
}

/**
 * Pick the storage fields the adapters understand. Only JWT-shaped
 * `auth_token` values are accepted as bearer tokens; anything else is ignored
 * so a site's unrelated storage cannot become a credential. When the extension
 * sends `sessionStorage` too, a session value only *fills* a key that
 * localStorage did not provide.
 */
export function localStorageCredential(
  localStorage: Record<string, string>,
  sessionStorage: Record<string, string> = {},
): {
  bearerToken?: string;
  refreshToken?: string;
  userId?: string;
} {
  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const value = localStorage[key]?.trim();
      if (value) return value;
    }
    for (const key of keys) {
      const value = sessionStorage[key]?.trim();
      if (value) return value;
    }
    return "";
  };

  const out: { bearerToken?: string; refreshToken?: string; userId?: string } = {};
  const authToken = pick("auth_token");
  if (authToken && authToken.split(".").length === 3) out.bearerToken = authToken;
  const refresh = pick("refresh_token", "refreshToken");
  if (refresh) out.refreshToken = refresh;
  const userId = pick("userId", "user_id", "new_api_user");
  if (userId) out.userId = userId;
  return out;
}

export function assertExtensionOrigin(origin: string): string {
  const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin.trim());
  if (!match) throw new ApiError(400, "extension_origin_invalid", "扩展 Origin 必须是 chrome-extension://<id>");
  return `chrome-extension://${match[1]}`;
}
