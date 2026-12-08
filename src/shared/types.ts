export type Proto = "openai" | "anthropic" | "gemini";
/**
 * Adapter id: an open string. The historical six values (new-api / xingchiapi /
 * one-api / veloera / sub2api / custom) are still the built-ins, but plugins may
 * register any `ID_RE`-valid id. `SiteType` is the legacy alias for the same
 * type, kept so existing imports keep compiling.
 */
export type AdapterId = string;
export type SiteType = AdapterId;
export type CheckinMode = "http_auto" | "browser_assist" | "manual_link" | "none";
export type DeployTarget = "local_only" | "remote_only" | "both";
/** Verification state for one adaption axis (balance / check-in). */
export type VerifyState = "verified" | "pending";

/** UI-facing auth state. `ok` includes sites with no credential yet but no known failure. */
export type AuthState = "ok" | "unauthenticated" | "needs_relogin" | "apikey_invalid";
/** Persisted auth failure flag; cleared when the corresponding credential is refreshed. */
export type AuthFlag = "needs_relogin" | "apikey_invalid";

export interface Site {
  id: string;
  remoteId: string;
  name: string;
  origin: string;
  baseUrl: string;
  siteType: SiteType;
  proto: Proto;
  checkinMode: CheckinMode;
  deployTarget: DeployTarget;
  quotaPerUsd: number;
  checkinPath?: string;
  /** Browser-assisted check-in page; defaults to /console/personal. */
  checkinPage?: string;
  userId?: string;
  /** Per-site proxy override (`host:port` only; credentials live in the vault). */
  proxyUrl?: string;
  authStatus?: AuthFlag;
  createdAt: string;
  updatedAt: string;
}

export interface SiteView extends Site {
  /** True when either credential exists; kept for older page builds. */
  hasKey: boolean;
  hasMgmt: boolean;
  hasApiKey: boolean;
  authState: AuthState;
  balance?: BalanceSummary;
  catalog?: CatalogView;
  checkin?: CheckinView;
  remoteEligible: boolean;
  /** The stored adapter id (`site.siteType`), echoed for the page. */
  adapterId: string;
  /** True when the stored siteType has no registered adapter (fail-closed). */
  adapterMissing: boolean;
  /** True when this site type authenticates with a Bearer JWT (page hint). */
  bearerAuth: boolean;
  /** Present for Bearer-JWT sites; drives the expiry hint on the card. */
  token?: TokenExpiryView;
  /** True when a stored refresh token is still present (extension status). */
  hasRefreshToken?: boolean;
  /** True when a per-site proxy credential is stored in the vault (never echoed). */
  hasProxyAuth?: boolean;
  /** Two-axis adapter verification, echoed for the page card. */
  verify: { balance: VerifyState; checkin: VerifyState };
}

export interface TokenExpiryView {
  /** ISO timestamp from the JWT `exp` claim; null when the token has none. */
  expiresAt: string | null;
  /** Whole seconds until expiry (negative when expired); null without `exp`. */
  remainingSec: number | null;
  expired: boolean;
  /** True when the token was issued for less than 24h and cannot cover a daily check-in. */
  shortLived: boolean;
  /** True when a long-lived token is in its final day; a relogin prompt, not a failure. */
  expiringSoon: boolean;
  /** True when a refresh token is stored and the adapter has a verified refresh path. */
  refreshable: boolean;
}

export interface BalanceSummary {
  ok: boolean;
  quota: number;
  usedQuota: number;
  remainingUsd: number;
  usedUsd: number;
  todayChangeUsd: number | null;
  fetchedAt: string;
  source?: "mgmt" | "apiKey";
  error?: string;
}

export interface TokenSummary {
  id: number | string | null;
  name: string;
  maskedKey: string;
  remainQuota: number | null;
  usedQuota: number | null;
  unlimited: boolean;
}

/** Passive model catalog only. No chat/completion request is ever sent. */
export interface CatalogEntry {
  ok: boolean;
  models: string[];
  fetchedAt: string;
  lastError?: string;
  lastStatus?: number;
}

export interface CatalogFile {
  sites: Record<string, CatalogEntry>;
  migratedFrom?: string;
}

export interface CatalogView {
  ok: boolean;
  models: string[];
  fetchedAt: string | null;
  lastError?: string;
  lastStatus?: number;
}

export interface CheckinView {
  today: string;
  status: "ok" | "manual" | "fail" | "none";
  streak: number;
  lastOkDay: string | null;
  lastFailDay: string | null;
  dryRunOkToday: boolean;
}

export type DayStatus = "ok" | "manual" | "fail" | "dry";
export type CheckinSource = "auto" | "manual" | "cli" | "dryrun" | "browser" | "link";

export interface DayRecord {
  status: DayStatus;
  at: string;
  source: CheckinSource;
  note?: string;
  error?: string;
  /** A same-day dryRun reached /api/user/self successfully. */
  dryOk?: boolean;
}

export interface SiteCheckinState {
  lastDay: string | null;
  streak: number;
  days: Record<string, DayRecord>;
}

export interface RemoteSettings {
  sshHost: string;
  localPort: number;
  remotePort: number;
  /** Existing tunnel address; when set, no ssh process is spawned. */
  baseUrl: string;
  connect: boolean;
  timeoutMs: number;
}

export interface BrowserSettings {
  /** auto picks Edge first, then Chrome. */
  kind: "auto" | "edge" | "chrome";
  /** Optional explicit executable; empty means auto-detect. */
  executablePath: string;
}

export interface ExtensionSettings {
  /** `chrome-extension://<id>` the Service accepts for pairing; empty = disabled. */
  allowedOrigin: string;
}

export interface Settings {
  checkinTimeoutMs: number;
  cliTimeoutMs: number;
  browser: BrowserSettings;
  remote: RemoteSettings;
  extension: ExtensionSettings;
  /**
   * Global outbound proxy as `host:port` (credentials are never stored here;
   * they live in the vault). Empty = honor `HTTPS_PROXY` / `HTTP_PROXY`.
   */
  proxyUrl?: string;
}

export interface MgmtCredential {
  /** New-API user access token, sent as Authorization: Bearer <token>. */
  accessToken?: string;
  /** Bearer JWT pasted from a site's localStorage; same header, different backend. */
  bearerToken?: string;
  /** Refresh token for a verified /auth/refresh endpoint; never sent upstream as-is. */
  refreshToken?: string;
  /** Epoch ms parsed from the JWT `exp` claim at save time (display only). */
  expiresAt?: number;
  /** Raw Cookie header captured from the browser or cURL. */
  cookie?: string;
  userId?: string;
  updatedAt?: string;
}

export interface SiteCredential {
  /** Management credential: balance, token list, check-in, browser capture. */
  mgmt?: MgmtCredential;
  /** API key: model catalog, local Magpie provider, remote transfer-station. */
  apiKey?: string;
  updatedAt?: string;
}

export interface ExtensionToken {
  /** SHA-256 of the issued token; the token itself is shown once at pairing. */
  hash: string;
  /** chrome-extension://<id> this token was issued to. */
  origin: string;
  createdAt: string;
  lastUsedAt?: string;
}

export interface VaultData {
  version: 2;
  sites: Record<string, SiteCredential>;
  remoteToken?: string;
  uiToken?: string;
  /** Revocable long-lived tokens for the MV3 companion extension. */
  extensionTokens?: ExtensionToken[];
  /**
   * Outbound-proxy credentials (`user:pass`), keyed by `global` or `bySite`
   * siteId. Stored here so `settings.proxyUrl` can stay `host:port` only.
   */
  proxyAuth?: ProxyAuth;
  /** Captured-but-unconfirmed credentials for pending drafts, keyed by draft id. */
  drafts?: Record<string, DraftCredential>;
  migratedAt?: string;
}

/** Proxy credentials split out of the user-supplied URL (never echoed to the page). */
export interface ProxyAuth {
  global?: string;
  bySite?: Record<string, string>;
}

/** Credential values captured for an unconfirmed draft; never returned by the API. */
export interface DraftCredential {
  cookie?: string;
  bearerToken?: string;
  refreshToken?: string;
  userId?: string;
}

/** Metadata for one field of a captured draft (values never leave the vault). */
export interface SiteDraftField {
  /** Canonical slot the value re-keys to (`bearer` / `refresh` / `userId` / cookie name). */
  key: string;
  /** Where on the page the value lived, e.g. `local:user.id` or `cookie:session`. */
  sourcePath: string;
  /** Whether a non-empty value was actually captured. */
  present: boolean;
}

/** A capture that the user has not yet confirmed into a site. */
export interface SiteDraft {
  id: string;
  origin: string;
  name: string;
  siteType: SiteType;
  createdAt: string;
  fields: SiteDraftField[];
}

export interface VaultDataV1 {
  version?: 1;
  siteKeys?: Record<string, string>;
  remoteToken?: string;
  uiToken?: string;
}

export interface VaultMigrationReport {
  migrated: boolean;
  fromVersion: number;
  mgmtSites: string[];
  apiKeySites: string[];
  warnings: string[];
}

export interface SiteDiscovery {
  origin: string;
  name: string;
  siteType: SiteType;
  proto: Proto;
  quotaPerUsd: number;
  checkinMode: CheckinMode;
  checkinPath: string;
  checkinPage: string;
  loginMethods: string[];
  turnstile: boolean;
  warnings: string[];
}

export interface CurlParseResult {
  origin?: string;
  accessToken?: string;
  /** Bearer-site refresh token found in a pasted body; stored, never echoed. */
  refreshToken?: string;
  cookie?: string;
  userId?: string;
  apiKey?: string;
  /** Adapter this Authorization: Bearer token is assumed to belong to. */
  adapterHint?: SiteType;
  warnings: string[];
}

export interface HttpOutcome {
  status: number;
  ok: boolean;
  body: string;
  headers: Record<string, string>;
  /** Separate upstream cookies, kept internal and never forwarded to callers. */
  setCookies?: string[];
  redirected: boolean;
  location?: string;
  challenge?: string;
  error?: string;
  timedOut?: boolean;
  /** Set when the request went through a proxy: `host:port` only (never creds). */
  viaProxy?: { host: string; port: number };
}

export interface LogEntry {
  ts: string;
  level: "info" | "warn" | "error";
  event: string;
  message: string;
  siteId?: string;
  /** Structured, pre-redacted context (e.g. auth.rejected: stage/reason/origin). */
  fields?: Record<string, unknown>;
}

export interface ImportReport {
  added: string[];
  skipped: string[];
  ignoredFields: Record<string, string[]>;
  expandedPseudo: string[];
  mapping: Record<string, string>;
}
