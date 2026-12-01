import type { HttpOutcome, MgmtCredential, Site, SiteType, TokenSummary } from "../../shared/types.ts";

/**
 * One shared, read-only probe result handed to every adapter's `match`. Built
 * once by the discoverer (bounded request budget) so adding a backend costs no
 * extra round-trips.
 */
export interface DiscoverySnapshot {
  origin: string;
  status: "ok" | "missing" | "unreachable" | "redirected" | "unparseable";
  httpStatus: number;
  /** Parsed `/api/status` payload (unwrapped from `{data}`), or null. */
  data: Record<string, unknown> | null;
  /** Parsed `/setup/status` payload, probed only when `/api/status` is missing. */
  setup: Record<string, unknown> | null;
}

/** Management credential or API key; mgmt always wins. */
export type AuthCredential =
  | { kind: "mgmt"; mgmt: MgmtCredential }
  | { kind: "apiKey"; key: string };

export interface BalanceNumbers {
  quota: number;
  usedQuota: number;
  remainingUsd: number;
  usedUsd: number;
}

/**
 * Verdict on the response envelope only. HTTP status, timeouts and challenge
 * pages stay with the caller, which already knows how to word them.
 */
export interface CheckinVerdict {
  ok: boolean;
  /** Why the envelope said failure; ignored when `ok` is true. */
  message: string;
  /** The site answered "already claimed today"; this is not a failure. */
  alreadyDone?: boolean;
}

/** Storage area a capture hint reads from. */
export type CaptureArea = "local" | "session";

/**
 * Where one credential field lives on the page. `path` uses the grammar in
 * `src/shared/json-path.ts` (dot keys, `[n]`, `[*]`). `as` names the canonical
 * slot the extension re-keys the value to: `bearer` -> `auth_token`,
 * `refresh` -> `refresh_token`, `userId` -> `userId`.
 */
export interface CaptureHintStorage {
  area: CaptureArea;
  path: string;
  as: "bearer" | "refresh" | "userId" | (string & {});
}

/**
 * A cookie the extension should try to read. `httpOnly` is a *hint only*: the
 * Service cannot verify it and must not assume the value was actually sent.
 */
export interface CaptureHintCookie {
  name: string;
  httpOnly?: boolean;
  as: string;
}

export interface CaptureHints {
  storage: CaptureHintStorage[];
  cookies: CaptureHintCookie[];
}

/** Verified refresh endpoint contract; only adapters that observed one define it. */
export interface RefreshPlan {
  url(site: Site): string;
  body(refreshToken: string): string;
  parse(parsed: unknown): { bearerToken: string; refreshToken?: string; expiresIn?: number } | null;
}

/**
 * One backend's wire contract. Every path here was observed on a real site
 * (or is the long-standing New-API contract this project was built on). Do not
 * add endpoints from memory: an unverified site type gets a registration
 * placeholder that reuses the New-API adapter unchanged.
 */
export interface SiteAdapter {
  readonly id: SiteType;
  /**
   * Lower-cased tokens a site may self-report via `site_type` / `siteType` /
   * `system_type` / `backend_type`. Checked before marker matching, so an
   * explicit self-report always wins over another backend's markers.
   */
  readonly explicitIds?: readonly string[];
  /** False for registration placeholders (one-api / veloera / sub2api / custom). */
  readonly verified: boolean;
  /** True when this backend authenticates management calls with a Bearer JWT. */
  readonly bearerAuth: boolean;
  headers(site: Site, cred: AuthCredential): Record<string, string>;
  /** Read-only "who am I / balance" endpoint; also the dryRun probe. */
  selfUrl(site: Site): string;
  parseBalance(site: Site, parsed: unknown): BalanceNumbers;
  tokensUrl(site: Site): string;
  parseTokens(site: Site, parsed: unknown): TokenSummary[];
  tokenKeyUrl(site: Site, tokenId: string): string;
  parseTokenKey(parsed: unknown, tokenId: string): string | null;
  checkinUrl(site: Site): string;
  parseCheckin(parsed: unknown, outcome: HttpOutcome): CheckinVerdict;
  /** Endpoint that answers "checked in today?"; may equal selfUrl. */
  statusUrl(site: Site): string;
  checkedInToday(parsed: unknown, today: string): boolean;
  refresh?: RefreshPlan;
  /**
   * Which storage keys / cookies carry this site's credential, so the Service
   * can tell the extension where to look. Optional: adapters without observed
   * storage layout leave it undefined and the extension uses its defaults.
   */
  captureHints?(site: Site): CaptureHints;
  /**
   * Passive fingerprint over the shared discovery snapshot. Returning true
   * claims the site as this adapter's id; the first match in registry order
   * wins. All adapters receive the same snapshot, so detection adds no extra
   * requests. Omitted by adapters that cannot be discovered.
   */
  match?(snapshot: DiscoverySnapshot): boolean;
}
