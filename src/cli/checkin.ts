import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { pathsFor, resolveDataDir } from "../shared/paths.ts";
import { Logger } from "../shared/log.ts";
import { Vault } from "../shared/vault.ts";
import { readSettings } from "../shared/settings.ts";
import { SiteStore } from "../service/store.ts";
import { dryRunWithKey, startupCatchup, type CheckinContext } from "../service/checkin.ts";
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
const vault = new Vault(paths.vault, paths.vaultBak);
const now = Date.now;

try {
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
          (s) => s.checkinMode === "http_auto" && (!siteFilter || s.id === siteFilter),
        );
        const keys = await store.readVault((d) => ({ ...d.siteKeys }));
        let ok = 0;
        let failed = 0;
        try {
          for (const site of targets) {
            const today = dayKey(now());
            const state = await store.checkinState(site.id);
            if (state.days?.[today]?.status === "ok") continue;
            const key = keys[site.id];
            if (!key) {
              failed++;
              logger.warn("cli.dryrun", `站点 ${site.id} 无 Key`, site.id);
              continue;
            }
            const result = await dryRunWithKey(ctx, site, key);
            if (result.ok) ok++;
            else failed++;
          }
        } finally {
          for (const k of Object.keys(keys)) delete (keys as any)[k];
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
  const message = `CLI 签到异常：${redact(String(err?.message ?? err))}`;
  logger.error("cli.checkin", message);
  await logger.flush().catch(() => {});
  await writeTaskLog(message, true).catch(() => {});
  console.error(`[welfare-hub] ${message}`);
  process.exit(1);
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
