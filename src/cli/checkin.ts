import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { pathsFor, resolveDataDir } from "../shared/paths.ts";
import { Logger } from "../shared/log.ts";
import { Vault, VaultV1Error } from "../shared/vault.ts";
import { readSettings } from "../shared/settings.ts";
import { SiteStore } from "../service/store.ts";
import {
  credentialOf,
  dryRunWithCredential,
  startupCatchup,
  type CheckinContext,
} from "../service/checkin.ts";
import { acquireCheckinLock } from "../shared/lock.ts";
import { dayKey } from "../shared/time.ts";
import { redact } from "../shared/redact.ts";

const args = new Set(process.argv.slice(2));
const dryRun = args.has("--dry-run") || process.env.WELFARE_HUB_DRY_RUN === "1";
const siteFilter = readFlag("--site");

const dataDir = resolveDataDir();
const paths = pathsFor(dataDir);
await mkdir(dataDir, { recursive: true });

const logger = new Logger(paths.logs);
// The CLI never migrates v1 -> v2. Only the Service performs that one-time
// migration; a scheduled task must not rewrite the credential store.
const vault = new Vault(paths.vault, paths.vaultBak, {
  v1BackupPath: paths.vaultV1Bak,
  migrate: false,
});
const now = Date.now;

try {
  await assertVaultReadable(vault, paths.vault);
  const settings = await readSettings(paths.settings);
  const store = new SiteStore({ paths, vault, logger, now });
  const ctx: CheckinContext = {
    paths,
    store,
    logger,
    now,
    fetchImpl: fetch,
    settings,
  };

  let summary: string;
  if (dryRun) {
    const lock = await acquireCheckinLock(paths.lock, { now });
    if (!lock) {
      summary = "补签锁被占用，跳过（另一个 host/CLI 正在执行）";
    } else {
      try {
        const sites = await store.list();
        const targets = sites.filter(
          (s) =>
            s.checkinMode === "http_auto" &&
            s.authStatus !== "needs_relogin" &&
            (!siteFilter || s.id === siteFilter),
        );
        const credentials = await store.readCredentialBatch();
        let ok = 0;
        let failed = 0;
        try {
          for (const site of targets) {
            const today = dayKey(now());
            const state = await store.checkinState(site.id);
            const status = state.days?.[today]?.status;
            if (status === "ok" || status === "manual") continue;
            const cred = credentialOf(credentials[site.id]);
            if (!cred) {
              failed++;
              logger.warn("cli.dryrun", `站点 ${site.id} 无凭据`, site.id);
              continue;
            }
            const result = await dryRunWithCredential(ctx, site, cred);
            if (result.ok) ok++;
            else failed++;
          }
        } finally {
          for (const entry of Object.values(credentials)) {
            if (entry.mgmt) {
              delete entry.mgmt.accessToken;
              delete entry.mgmt.cookie;
            }
            delete entry.apiKey;
          }
        }
        summary = `dryRun 完成：${targets.length} 个 http_auto 站点，成功 ${ok}，失败 ${failed}`;
      } finally {
        await lock.release();
      }
    }
  } else {
    const result = await startupCatchup(ctx);
    summary = result.skipped
      ? "自动补签跳过：锁被占用"
      : `自动补签完成：检查 ${result.checked}，成功 ${result.ok}，失败 ${result.failed}`;
  }

  logger.info("cli.checkin", summary);
  await logger.flush();
  await writeTaskLog(summary, false);
  console.log(`[welfare-hub] ${summary}`);
  process.exit(0);
} catch (err: any) {
  if (err instanceof VaultV1Error) {
    const message =
      "检测到 v1 凭据库：CLI 只读退出，未迁移、未签到。请先启动 Welfare Hub 服务完成一次性迁移。";
    logger.warn("cli.vault_v1", message);
    await logger.flush().catch(() => {});
    await writeTaskLog(message, true).catch(() => {});
    console.error(`[welfare-hub] ${message}`);
    process.exit(3);
  }
  const message = `CLI 签到异常：${redact(String(err?.message ?? err))}`;
  logger.error("cli.checkin", message);
  await logger.flush().catch(() => {});
  await writeTaskLog(message, true).catch(() => {});
  console.error(`[welfare-hub] ${message}`);
  process.exit(1);
}

async function assertVaultReadable(vault: Vault, vaultPath: string): Promise<void> {
  try {
    await vault.with(() => {});
  } catch (err) {
    if (err instanceof VaultV1Error) throw err;
    // A missing vault is fine (no credentials yet); other errors surface below.
    if ((err as any)?.code === "ENOENT") return;
    throw err;
  }
  void vaultPath;
}

function readFlag(name: string): string | undefined {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(name);
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1];
  const pref = `${name}=`;
  const hit = argv.find((a) => a.startsWith(pref));
  return hit ? hit.slice(pref.length) : undefined;
}

async function writeTaskLog(message: string, isError: boolean): Promise<void> {
  const line = `${new Date().toISOString()} ${isError ? "ERROR" : "INFO"} ${message}\n`;
  await mkdir(dirname(paths.taskLog), { recursive: true });
  await appendFile(paths.taskLog, line, "utf8");
}
