import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  let lastErr: any;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const raw = await readFile(path, "utf8");
      if (!raw.trim()) return fallback;
      return JSON.parse(raw) as T;
    } catch (err: any) {
      lastErr = err;
      if (err?.code === "ENOENT") return fallback;
      // On Windows a rename can race a just-finished read; retry briefly.
      if (attempt < 3) await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
    }
  }
  // A corrupt local file must not take the plugin host down.
  if (lastErr?.code === "ENOENT") return fallback;
  return fallback;
}

export async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

/** Atomic JSON write: temp file in the same directory, then rename. */
export async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  try {
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

const queues = new Map<string, Promise<unknown>>();

/** Serialise read-modify-write cycles per file inside this process. */
export function withFileLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(path) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  queues.set(path, next);
  // Cleanup must not create an unhandled rejection when fn throws.
  next.then(
    () => {
      if (queues.get(path) === next) queues.delete(path);
    },
    () => {
      if (queues.get(path) === next) queues.delete(path);
    },
  );
  return next;
}

export async function updateJson<T>(
  path: string,
  fallback: T,
  fn: (current: T) => T | Promise<T>,
): Promise<T> {
  return withFileLock(path, async () => {
    const current = await readJson<T>(path, fallback);
    const next = await fn(current);
    await writeJsonAtomic(path, next);
    return next;
  });
}
