export type Proto = "openai" | "anthropic" | "gemini";
export type SiteType = "new-api" | "one-api" | "veloera" | "sub2api" | "custom";
export type CheckinMode = "manual_only" | "http_auto" | "none";
export type DeployTarget = "local_only" | "remote_only" | "both";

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
  userId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SiteView extends Site {
  hasKey: boolean;
  balance?: BalanceSummary;
  health?: HealthView;
  checkin?: CheckinView;
}

export interface BalanceSummary {
  ok: boolean;
  quota: number;
  usedQuota: number;
  remainingUsd: number;
  usedUsd: number;
  todayChangeUsd: number | null;
  fetchedAt: string;
  error?: string;
}

export interface TokenSummary {
  name: string;
  maskedKey: string;
  remainQuota: number | null;
  usedQuota: number | null;
  unlimited: boolean;
}

export interface HealthView {
  healthy: boolean;
  lastOkAt: string | null;
  lastAttemptAt: string | null;
  zeroed: boolean;
  models: string[];
  lastError?: string;
}

export interface CheckinView {
  today: string;
  status: "ok" | "fail" | "none";
  streak: number;
  lastOkDay: string | null;
  lastFailDay: string | null;
  dryRunOkToday: boolean;
}

export interface DayRecord {
  status: "ok" | "fail" | "dry";
  at: string;
  source: "auto" | "manual" | "cli" | "dryrun";
  note?: string;
  error?: string;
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

export interface Settings {
  probeLimitPerHour: number;
  checkinTimeoutMs: number;
  cliTimeoutMs: number;
  remote: RemoteSettings;
}

export interface VaultData {
  siteKeys: Record<string, string>;
  remoteToken?: string;
  uiToken?: string;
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
