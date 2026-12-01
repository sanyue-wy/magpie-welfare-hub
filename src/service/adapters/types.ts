import type { HttpOutcome, MgmtCredential, Site, SiteType, TokenSummary } from "../../shared/types.ts";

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
}
