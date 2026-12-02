import { join } from "node:path";
import { homedir, userInfo } from "node:os";

export interface Paths {
  dataDir: string;
  sites: string;
  settings: string;
  checkins: string;
  catalog: string;
  legacyProbes: string;
  balances: string;
  logs: string;
  vault: string;
  vaultBak: string;
  vaultV1Bak: string;
  browserProfile: string;
  lock: string;
  taskLog: string;
  aclMarker: string;
  /** Persistent page-session store (sha256 + expiry only, never plaintext). */
  sessions: string;
  /** Captured-but-unconfirmed drafts (metadata only; credentials live in the vault). */
  drafts: string;
}

export function resolveDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.MAGPIE_WELFARE_HUB_DATA_DIR?.trim();
  if (explicit) return explicit;
  const appdata = env.APPDATA?.trim();
  if (appdata) return join(appdata, "magpie-welfare-hub");
  return join(homedir(), ".magpie-welfare-hub");
}

export function pathsFor(dataDir: string): Paths {
  return {
    dataDir,
    sites: join(dataDir, "sites.json"),
    settings: join(dataDir, "settings.json"),
    checkins: join(dataDir, "checkins.json"),
    catalog: join(dataDir, "catalog.json"),
    legacyProbes: join(dataDir, "probes.json"),
    balances: join(dataDir, "balances.json"),
    logs: join(dataDir, "logs.jsonl"),
    vault: join(dataDir, "vault.bin"),
    vaultBak: join(dataDir, "vault.bin.bak"),
    vaultV1Bak: join(dataDir, "vault.v1.bak"),
    browserProfile: join(dataDir, "browser-profile"),
    lock: join(dataDir, "checkin.lock"),
    taskLog: join(dataDir, "checkin-task.log"),
    aclMarker: join(dataDir, ".acl-ok"),
    sessions: join(dataDir, "sessions.json"),
    drafts: join(dataDir, "drafts.json"),
  };
}

/**
 * Per-site refresh lock. Mutually excludes the Service and the scheduled CLI so
 * only one process refreshes a given site's token at a time. Derived from
 * `dataDir` so the `Paths` interface stays unchanged.
 */
export function refreshLockPath(paths: Paths, siteId: string): string {
  return join(paths.dataDir, "locks", `refresh-${siteId}.lock`);
}

export function currentWindowsUser(): string {
  try {
    const info = userInfo();
    const name = info.username;
    return name.includes("\\") ? name : name;
  } catch {
    return process.env.USERNAME ?? process.env.USER ?? "";
  }
}
