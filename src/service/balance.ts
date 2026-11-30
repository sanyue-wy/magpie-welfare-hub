import type { Paths } from "../shared/paths.ts";
import type { BalanceSummary, Site } from "../shared/types.ts";
import { readJson, updateJson } from "../shared/json.ts";
import { dayKey } from "../shared/time.ts";
import type { AuthCredential, CheckinContext } from "./checkin.ts";
import { getBalance as fetchBalance } from "./checkin.ts";

interface BalancesFile {
  sites: Record<string, { days: Record<string, { startUsd: number; lastUsd: number; at: string }> }>;
}

export async function balanceFor(
  ctx: CheckinContext,
  site: Site,
  cred: AuthCredential,
): Promise<BalanceSummary> {
  const current = await fetchBalance(ctx, site, cred);
  const today = dayKey(ctx.now());
  const file = await readJson<BalancesFile>(ctx.paths.balances, { sites: {} });
  const prev = file.sites?.[site.id]?.days?.[today];
  const start = prev?.startUsd ?? current.remainingUsd;

  await updateJson<BalancesFile>(ctx.paths.balances, { sites: {} }, (f) => {
    const siteEntry = f.sites[site.id] ?? { days: {} };
    const days = {
      ...siteEntry.days,
      [today]: {
        startUsd: prev?.startUsd ?? current.remainingUsd,
        lastUsd: current.remainingUsd,
        at: current.fetchedAt,
      },
    };
    // keep only the last 60 days
    const trimmed = Object.fromEntries(Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).slice(-60));
    return { sites: { ...f.sites, [site.id]: { days: trimmed } } };
  });

  return {
    ...current,
    todayChangeUsd: round6(current.remainingUsd - start),
  };
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6;
}
