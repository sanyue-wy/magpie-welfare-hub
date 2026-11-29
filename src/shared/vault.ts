import { copyFile, mkdir, readFile, rename, unlink, writeFile, access } from "node:fs/promises";
import { dirname } from "node:path";
import type { VaultData } from "./types.ts";
import { runProcess } from "./process.ts";

const EMPTY: VaultData = { siteKeys: {} };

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

function isWindows(): boolean {
  return process.platform === "win32";
}

/**
 * DPAPI(CurrentUser) credential vault. Plaintext and ciphertext travel only
 * through stdin/stdout; the PowerShell command line contains no secret.
 */
export class Vault {
  constructor(
    private readonly vaultPath: string,
    private readonly backupPath: string,
  ) {}

  /** Decrypt for one operation only. Callers must not keep the result around. */
  async read(): Promise<VaultData> {
    let cipherB64: string;
    try {
      cipherB64 = (await readFile(this.vaultPath, "utf8")).trim();
    } catch (err: any) {
      if (err?.code === "ENOENT") return { siteKeys: {} };
      throw err;
    }
    if (!cipherB64) return { siteKeys: {} };
    const plainB64 = await this.runPowerShell(DECRYPT_PS, cipherB64);
    const parsed = JSON.parse(Buffer.from(plainB64, "base64").toString("utf8")) as VaultData;
    return { siteKeys: {}, ...parsed, siteKeys: { ...(parsed.siteKeys ?? {}) } };
  }

  /** Scope one decryption across a whole operation, then release it. */
  async with<T>(fn: (data: VaultData) => T | Promise<T>): Promise<T> {
    const data = await this.read();
    try {
      return await fn(data);
    } finally {
      for (const k of Object.keys(data.siteKeys)) delete (data.siteKeys as any)[k];
      delete data.remoteToken;
      delete data.uiToken;
    }
  }

  async update(fn: (current: VaultData) => VaultData | Promise<VaultData>): Promise<void> {
    const current = await this.read();
    const next = await fn(current);
    await this.write(next);
  }

  async write(data: VaultData): Promise<void> {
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

  private async runPowerShell(script: string, stdin: string): Promise<string> {
    if (!isWindows()) {
      throw new Error("magpie-welfare-hub 的凭据库使用 Windows DPAPI，当前平台不受支持");
    }
    const result = await runProcess(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { stdin, timeoutMs: 30_000 },
    );
    if (result.spawnError) throw new Error(`PowerShell 启动失败: ${result.spawnError}`);
    if (result.timedOut) throw new Error("PowerShell DPAPI 调用超时（30s）");
    if (result.code !== 0) {
      throw new Error(`DPAPI 调用失败（exit ${result.code}）: ${result.stderr.trim().slice(0, 300)}`);
    }
    const out = result.stdout.trim();
    if (!out) throw new Error("DPAPI 返回为空");
    return out;
  }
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
