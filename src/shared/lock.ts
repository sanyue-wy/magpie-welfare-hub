import { open, readFile, stat, unlink } from "node:fs/promises";
import { ensureDir } from "./json.ts";

export interface LockOptions {
  staleMs?: number;
  now?: () => number;
}

export interface LockHandle {
  release(): Promise<void>;
}

/**
 * Cross-process check-in lock. Acquire with O_EXCL; if the holder is older than
 * staleMs (default 10 minutes) take it over, retrying once. Returns null when
 * another live holder owns the lock, in which case the caller skips the work.
 */
export async function acquireCheckinLock(
  path: string,
  opts: LockOptions = {},
): Promise<LockHandle | null> {
  const staleMs = opts.staleMs ?? 10 * 60_000;
  const now = opts.now ?? Date.now;
  await ensureDir(path.replace(/[\\/][^\\/]+$/, ""));

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(path, "wx");
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: now() }));
      await handle.close();
      let released = false;
      return {
        async release() {
          if (released) return;
          released = true;
          await unlink(path).catch(() => {});
        },
      };
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
      let age = Infinity;
      try {
        const st = await stat(path);
        age = now() - st.mtimeMs;
      } catch {}
      if (age <= staleMs) return null;
      // Stale: remove and retry exactly once.
      try {
        await unlink(path);
      } catch {}
      if (attempt === 1) return null;
    }
  }
  return null;
}

export async function readLockOwner(path: string): Promise<{ pid?: number; at?: number } | null> {
  try {
    const raw = await readFile(path, "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
