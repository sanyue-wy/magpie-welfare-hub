import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { runProcess } from "../shared/process.ts";

export interface BunDetection {
  path: string | null;
  source: "env" | "magpie-cache" | "path" | "none";
  version: string | null;
  candidates: string[];
}

/** Mirror of scripts/run-checkin.ps1's probe order, for the UI only. */
export async function detectBun(): Promise<BunDetection> {
  const candidates: string[] = [];
  const explicit = process.env.MAGPIE_BUN?.trim();
  if (explicit) {
    candidates.push(explicit);
    if (await exists(explicit)) return { path: explicit, source: "env", version: versionOf(explicit), candidates };
  }

  const cacheRoot = join(homedir(), ".cache", "magpie", "bun");
  try {
    const dirs = await readdir(cacheRoot, { withFileTypes: true });
    const versions = dirs
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort(compareVersionsDesc);
    for (const v of versions) {
      const exe = join(cacheRoot, v, "magpie-bun.exe");
      candidates.push(exe);
      if (await exists(exe)) return { path: exe, source: "magpie-cache", version: v, candidates };
    }
  } catch {}

  const local = process.env.LOCALAPPDATA;
  if (local) {
    const installed = join(local, "Programs", "magpie");
    try {
      const names = await readdir(installed);
      for (const n of names) {
        if (/^(magpie-)?bun\.exe$/i.test(n)) {
          const exe = join(installed, n);
          candidates.push(exe);
          if (await exists(exe)) return { path: exe, source: "magpie-cache", version: null, candidates };
        }
      }
    } catch {}
  }

  const where = await runProcess("where", ["bun"], { timeoutMs: 5_000 });
  if (where.code === 0) {
    const first = where.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0];
    if (first) {
      candidates.push(first);
      return { path: first, source: "path", version: versionOf(first), candidates };
    }
  }

  return { path: null, source: "none", version: null, candidates };
}

function versionOf(p: string): string | null {
  const m = /[\\/]bun[\\/]([^\\/]+)[\\/]/.exec(p);
  return m?.[1] ?? null;
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

export function compareVersionsDesc(a: string, b: string): number {
  const pa = a.split(/[.-]/).map((x) => Number(x) || 0);
  const pb = b.split(/[.-]/).map((x) => Number(x) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return a.localeCompare(b);
}
