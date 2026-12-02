import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { ExtensionToken, Site, VaultData } from "../shared/types.ts";
import type { Vault } from "../shared/vault.ts";
import { readPath } from "../shared/json-path.ts";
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
/** One extraction rule: which storage path re-keys to which canonical slot. */
export interface CaptureExtractRule {
  area: "local" | "session";
  path: string;
  as: string;
}

/** Canonical slots this function understands, keyed by the re-keyed storage key. */
const CANONICAL_KEYS: Record<"bearer" | "refresh" | "userId", string[]> = {
  bearer: ["auth_token"],
  refresh: ["refresh_token", "refreshToken"],
  userId: ["userId", "user_id", "new_api_user"],
};

type CanonicalSlot = "bearer" | "refresh" | "userId";

function slotOf(as: string): CanonicalSlot | null {
  return as === "bearer" || as === "refresh" || as === "userId" ? as : null;
}

export interface LocalStorageCredential {
  bearerToken?: string;
  refreshToken?: string;
  userId?: string;
  /** canonical slot -> where the value came from (`local:user.id` etc.). */
  sources: Record<string, { area: "local" | "session"; path: string }>;
}

interface StorageScope {
  area: "local" | "session";
  map: Record<string, string>;
}

function readRule(scope: StorageScope, rule: CaptureExtractRule, slot: CanonicalSlot): { value: string; path: string } {
  // The declared path first (raw storage shape), then the canonical key the
  // extension re-keys to (already-resolved payloads).
  const viaPath = readPath(scope.map, rule.path);
  if (typeof viaPath === "string" && viaPath.trim()) return { value: viaPath.trim(), path: rule.path };
  if (typeof viaPath === "number") return { value: String(viaPath), path: rule.path };
  for (const key of CANONICAL_KEYS[slot]) {
    const value = scope.map[key]?.trim();
    // The value was re-keyed by the extension from the declared page path.
    if (value) return { value, path: rule.path };
  }
  return { value: "", path: rule.path };
}

/**
 * Pick the storage fields carrying the credential. Accepts the adapter-declared
 * extraction rules (`rules`) so a site whose keys are not the canonical names
 * is still read; without rules it falls back to the historical canonical keys.
 * Only JWT-shaped `auth_token` values become a bearer token. `sources` records
 * where each value was found, so a draft can show per-field provenance.
 */
export function localStorageCredential(
  localStorage: Record<string, string>,
  sessionStorage: Record<string, string> = {},
  rules?: CaptureExtractRule[],
): LocalStorageCredential {
  const scopes: StorageScope[] = [
    { area: "local", map: localStorage },
    { area: "session", map: sessionStorage },
  ];

  // Derive the effective rule list per canonical slot. Explicit rules are tried
  // before the canonical-key fallback; local storage before session.
  const out: LocalStorageCredential = { sources: {} };
  const set = (slot: CanonicalSlot, value: string, path: string, area: "local" | "session") => {
    if (slot === "bearer") {
      if (!value || value.split(".").length !== 3) return;
      out.bearerToken = value;
    } else if (slot === "refresh") {
      out.refreshToken = value;
    } else {
      out.userId = value;
    }
    out.sources[slot] = { area, path };
  };

  for (const slot of ["bearer", "refresh", "userId"] as CanonicalSlot[]) {
    const slotRules = (rules ?? []).filter((r) => slotOf(r.as) === slot);
    done: for (const scope of scopes) {
      for (const rule of slotRules.filter((r) => r.area === scope.area)) {
        const { value, path } = readRule(scope, rule, slot);
        if (value) {
          set(slot, value, path, scope.area);
          break done;
        }
      }
    }
    if (out.sources[slot]) continue;
    // No rules (or none matched): historical canonical-key lookup.
    legacy: for (const scope of scopes) {
      for (const key of CANONICAL_KEYS[slot]) {
        const value = scope.map[key]?.trim();
        if (value) {
          set(slot, value, key, scope.area);
          break legacy;
        }
      }
    }
  }
  return out;
}

export function assertExtensionOrigin(origin: string): string {
  const match = /^chrome-extension:\/\/([a-p]{32})$/.exec(origin.trim());
  if (!match) throw new ApiError(400, "extension_origin_invalid", "扩展 Origin 必须是 chrome-extension://<id>");
  return `chrome-extension://${match[1]}`;
}
