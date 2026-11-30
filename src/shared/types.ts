export type Proto = "openai" | "anthropic" | "gemini";
export type SiteType = "new-api" | "one-api" | "veloera" | "sub2api" | "custom";
export type CheckinMode = "http_auto" | "browser_assist" | "manual_link" | "none";
export type DeployTarget = "local_only" | "remote_only" | "both";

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

export interface Settings {
  checkinTimeoutMs: number;
  cliTimeoutMs: number;
  loginTimeoutMs: number;
  browser: BrowserSettings;
  remote: RemoteSettings;
}

export interface MgmtCredential {
  /** New-API user access token, sent as Authorization: Bearer <token>. */
  accessToken?: string;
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

export interface VaultData {
  version: 2;
  sites: Record<string, SiteCredential>;
  remoteToken?: string;
  uiToken?: string;
  migratedAt?: string;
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
  cookie?: string;
  userId?: string;
  apiKey?: string;
  warnings: string[];
}

export interface HttpOutcome {
  status: number;
  ok: boolean;
  body: string;
  headers: Record<string, string>;
  redirected: boolean;
  location?: string;
  challenge?: string;
  error?: string;
  timedOut?: boolean;
}

export interface LogEntry {
  ts: string;
  level: "info" | "warn" | "error";
  event: string;
  message: string;
  siteId?: string;
}

export interface ImportReport {
  added: string[];
  skipped: string[];
  ignoredFields: Record<string, string[]>;
  expandedPseudo: string[];
  mapping: Record<string, string>;
}
