import { access, copyFile, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  ExtensionToken,
  MgmtCredential,
  SiteCredential,
  VaultData,
  VaultDataV1,
  VaultMigrationReport,
} from "./types.ts";
import { runProcess } from "./process.ts";
import { withFileLock } from "./json.ts";

const EMPTY: VaultData = { version: 2, sites: {} };

const ENCRYPT_PS = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Security",
  "$in=[Console]::In.ReadToEnd().Trim()",
  "$plain=[Convert]::FromBase64String($in)",
  "$cipher=[System.Security.Cryptography.ProtectedData]::Protect($plain,$null,'CurrentUser')",
  "[Console]::Out.Write([Convert]::ToBase64String($cipher))",
].join("; ");

const DECRYPT_PS = [
  "$ErrorActionPreference='Stop'",
  "Add-Type -AssemblyName System.Security",
  "$in=[Console]::In.ReadToEnd().Trim()",
  "$cipher=[Convert]::FromBase64String($in)",
  "$plain=[System.Security.Cryptography.ProtectedData]::Unprotect($cipher,$null,'CurrentUser')",
  "[Console]::Out.Write([Convert]::ToBase64String($plain))",
].join("; ");

export class VaultV1Error extends Error {
  constructor(readonly vaultPath: string) {
    super("vault.bin 仍是 version 1；请先启动一次 Magpie 插件以完成迁移，CLI 不会写入旧库");
    this.name = "VaultV1Error";
  }
}

export interface VaultOptions {
  /** One-time ciphertext copy of the pre-migration vault. */
  v1BackupPath?: string;
  /** Host enables migration; the standalone CLI must set false. */
  migrate?: boolean;
}

function isWindows(): boolean {
  return process.platform === "win32";
}

function cloneEmpty(): VaultData {
  return { version: 2, sites: {} };
}

function looksV2(data: any): data is VaultData {
  return !!data && data.version === 2 && !!data.sites && typeof data.sites === "object" && !Array.isArray(data.sites);
}

/**
 * DPAPI(CurrentUser) credential vault. Plaintext and ciphertext travel only
 * through stdin/stdout; the PowerShell command line contains no secret.
 */
export class Vault {
  private lastMigration: VaultMigrationReport | null = null;

  constructor(
    private readonly vaultPath: string,
    private readonly backupPath: string,
    private readonly opts: VaultOptions = {},
  ) {}

  get migrationReport(): VaultMigrationReport | null {
    return this.lastMigration;
  }

  /** Decrypt for one operation only. Callers must not keep the result around. */
  async read(): Promise<VaultData> {
    const { data, cipher } = await this.readDecrypted();
    if (looksV2(data)) return this.normalizeV2(data);
    if (!cipher) return cloneEmpty();
    if (this.opts.migrate === false) throw new VaultV1Error(this.vaultPath);
    return this.migrateV1();
  }

  /** Scope one decryption across a whole operation, then release it. */
  async with<T>(fn: (data: VaultData) => T | Promise<T>): Promise<T> {
    const data = await this.read();
    try {
      return await fn(data);
    } finally {
      clearSecrets(data);
    }
  }

  /** Serialized read-modify-write; used by the host for credentials. */
  async update(fn: (current: VaultData) => VaultData | Promise<VaultData>): Promise<void> {
    await withFileLock(this.vaultPath, async () => {
      const current = await this.read();
      const next = await fn(current);
      await this.write(next);
    });
  }

  async write(data: VaultData): Promise<void> {
    const normalized: VaultData = { ...data, version: 2, sites: { ...(data.sites ?? {}) } };
    await this.writeData(normalized);
  }

  private async writeData(data: VaultData): Promise<void> {
    await mkdir(dirname(this.vaultPath), { recursive: true });
    const plainB64 = Buffer.from(JSON.stringify(data), "utf8").toString("base64");
    const cipherB64 = await this.runPowerShell(ENCRYPT_PS, plainB64);
    const tmp = `${this.vaultPath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, cipherB64, "utf8");
    try {
      await copyFile(this.vaultPath, this.backupPath).catch(() => {});
      await rename(tmp, this.vaultPath);
    } catch (err) {
      await unlink(tmp).catch(() => {});
      throw err;
    }
  }

  private async readDecrypted(): Promise<{ data: any; cipher: string }> {
    let cipher = "";
    try {
      cipher = (await readFile(this.vaultPath, "utf8")).trim();
    } catch (err: any) {
      if (err?.code === "ENOENT") return { data: cloneEmpty(), cipher: "" };
      throw err;
    }
    if (!cipher) return { data: cloneEmpty(), cipher: "" };
    const plainB64 = await this.runPowerShell(DECRYPT_PS, cipher);
    return { data: JSON.parse(Buffer.from(plainB64, "base64").toString("utf8")), cipher };
  }

  /**
   * Host-only migration. Re-reads under the vault lock, copies the original
   * ciphertext to vault.v1.bak once, then writes v2. No API key is ever logged.
   */
  private async migrateV1(): Promise<VaultData> {
    let result: VaultData = cloneEmpty();
    await withFileLock(`${this.vaultPath}.migrate`, async () => {
      const { data } = await this.readDecrypted();
      if (looksV2(data)) {
        result = this.normalizeV2(data);
        return;
      }
      const v1 = (data ?? {}) as VaultDataV1;
      const migrated: VaultData = {
        version: 2,
        sites: {},
        remoteToken: typeof v1.remoteToken === "string" ? v1.remoteToken : undefined,
        uiToken: typeof v1.uiToken === "string" ? v1.uiToken : undefined,
        migratedAt: new Date().toISOString(),
      };
      const mgmtSites: string[] = [];
      const apiKeySites: string[] = [];
      const warnings: string[] = [];
      for (const [id, raw] of Object.entries(v1.siteKeys ?? {})) {
        const key = String(raw ?? "").trim();
        if (!key) continue;
        if (/^sk-/i.test(key)) {
          migrated.sites[id] = { apiKey: key, updatedAt: migrated.migratedAt };
          apiKeySites.push(id);
        } else {
          const mgmt: MgmtCredential = { accessToken: key, updatedAt: migrated.migratedAt };
          migrated.sites[id] = { mgmt, updatedAt: migrated.migratedAt };
          mgmtSites.push(id);
          warnings.push(`${id}: 旧 Key 不是 sk- 前缀，已归入管理凭据；远端同步前请确认它不是 API Key`);
        }
      }
      // Keep an exact pre-migration ciphertext copy, never overwrite it.
      const v1Backup = this.opts.v1BackupPath ?? `${this.vaultPath}.v1.bak`;
      try {
        await access(v1Backup);
      } catch {
        await copyFile(this.vaultPath, v1Backup).catch(() => {});
      }
      await this.writeData(migrated);
      this.lastMigration = {
        migrated: true,
        fromVersion: Number(v1.version ?? 1),
        mgmtSites,
        apiKeySites,
        warnings,
      };
      result = migrated;
    });
    return result;
  }

  private normalizeV2(data: VaultData): VaultData {
    const sites: Record<string, SiteCredential> = {};
    for (const [id, raw] of Object.entries(data.sites ?? {})) {
      if (!raw || typeof raw !== "object") continue;
      const cred: SiteCredential = {};
      if (typeof raw.apiKey === "string" && raw.apiKey.trim()) cred.apiKey = raw.apiKey.trim();
      if (raw.mgmt && typeof raw.mgmt === "object") {
        const mgmt: MgmtCredential = {};
        if (typeof raw.mgmt.accessToken === "string" && raw.mgmt.accessToken.trim()) {
          mgmt.accessToken = raw.mgmt.accessToken.trim();
        }
        if (typeof raw.mgmt.bearerToken === "string" && raw.mgmt.bearerToken.trim()) {
          mgmt.bearerToken = raw.mgmt.bearerToken.trim();
        }
        if (typeof raw.mgmt.refreshToken === "string" && raw.mgmt.refreshToken.trim()) {
          mgmt.refreshToken = raw.mgmt.refreshToken.trim();
        }
        if (typeof raw.mgmt.expiresAt === "number" && Number.isFinite(raw.mgmt.expiresAt)) {
          mgmt.expiresAt = raw.mgmt.expiresAt;
        }
        if (typeof raw.mgmt.cookie === "string" && raw.mgmt.cookie.trim()) {
          mgmt.cookie = raw.mgmt.cookie.trim();
        }
        if (typeof raw.mgmt.userId === "string" && raw.mgmt.userId.trim()) {
          mgmt.userId = raw.mgmt.userId.trim();
        }
        if (typeof raw.mgmt.updatedAt === "string") mgmt.updatedAt = raw.mgmt.updatedAt;
        if (Object.keys(mgmt).length) cred.mgmt = mgmt;
      }
      if (typeof raw.updatedAt === "string") cred.updatedAt = raw.updatedAt;
      if (Object.keys(cred).length) sites[id] = cred;
    }
    // Extension tokens are SHA-256 hashes, not secrets, but they must survive
    // every read: dropping them here would silently un-pair the extension on
    // the next vault access.
    const extensionTokens = Array.isArray(data.extensionTokens)
      ? data.extensionTokens.filter(
          (t): t is ExtensionToken =>
            !!t &&
            typeof t === "object" &&
            typeof t.hash === "string" &&
            /^[0-9a-f]{64}$/.test(t.hash) &&
            typeof t.origin === "string" &&
            typeof t.createdAt === "string",
        ).map((t) => ({
          hash: t.hash,
          origin: t.origin,
          createdAt: t.createdAt,
          ...(typeof t.lastUsedAt === "string" ? { lastUsedAt: t.lastUsedAt } : {}),
        }))
      : undefined;
    return {
      version: 2,
      sites,
      remoteToken: typeof data.remoteToken === "string" ? data.remoteToken : undefined,
      uiToken: typeof data.uiToken === "string" ? data.uiToken : undefined,
      migratedAt: data.migratedAt,
      ...(extensionTokens && extensionTokens.length ? { extensionTokens } : {}),
      // Proxy credentials and pending-draft credentials also live in the vault.
      // Keeping them here is required: this whitelist is what gets written back,
      // so dropping them would erase both on the next vault update.
      ...(data.proxyAuth && typeof data.proxyAuth === "object" ? { proxyAuth: data.proxyAuth } : {}),
      ...(data.drafts && typeof data.drafts === "object" ? { drafts: data.drafts } : {}),
    };
  }

  private async runPowerShell(script: string, stdin: string): Promise<string> {
    if (!isWindows()) {
      throw new Error("magpie-welfare-hub 的凭据库使用 Windows DPAPI，当前平台不受支持");
    }
    let last: { spawnError?: string; timedOut?: boolean } | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await runProcess(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", script],
        { stdin, timeoutMs: 30_000 },
      );
      if (!result.spawnError && !result.timedOut) {
        if (result.code !== 0) {
          throw new Error(`DPAPI 调用失败（exit ${result.code}）: ${result.stderr.trim().slice(0, 300)}`);
        }
        const out = result.stdout.trim();
        if (!out) throw new Error("DPAPI 返回为空");
        return out;
      }
      last = result;
      // A rare process-spawn/timeout race under load can be retried safely:
      // DPAPI is idempotent and the plaintext still only travels on stdin.
      await Bun.sleep(150);
    }
    if (last?.spawnError) throw new Error(`PowerShell 启动失败: ${last.spawnError}`);
    throw new Error("PowerShell DPAPI 调用超时（30s）");
  }
}

function clearSecrets(data: VaultData): void {
  for (const cred of Object.values(data.sites ?? {})) {
    if (cred?.mgmt) {
      delete cred.mgmt.accessToken;
      delete cred.mgmt.bearerToken;
      delete cred.mgmt.refreshToken;
      delete cred.mgmt.cookie;
      delete cred.mgmt.userId;
    }
    delete cred.apiKey;
  }
  delete data.remoteToken;
  delete data.uiToken;
  delete data.proxyAuth;
  delete data.drafts;
}

/**
 * Remove inherited ACLs and grant only the current user full control.
 * Best effort: logs a warning string on failure instead of killing the host.
 */
export async function hardenDataDir(dataDir: string, user: string): Promise<string | null> {
  if (!isWindows()) return null;
  if (!user) return "无法确定当前 Windows 用户名，跳过 ACL 加固";
  const result = await runProcess(
    "icacls",
    [dataDir, "/inheritance:r", "/grant:r", `${user}:F`],
    { timeoutMs: 15_000 },
  );
  if (result.code !== 0) {
    return `icacls 失败（exit ${result.code}）: ${(result.stderr || result.stdout).trim().slice(0, 300)}`;
  }
  return null;
}

export async function aclAlreadyHardened(marker: string): Promise<boolean> {
  try {
    await access(marker);
    return true;
  } catch {
    return false;
  }
}

export async function markAclDone(marker: string): Promise<void> {
  await writeFile(marker, new Date().toISOString(), "utf8");
}
