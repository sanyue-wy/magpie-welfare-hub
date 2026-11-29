const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;

/** Calendar day in UTC+8, independent of the machine time zone. */
export function dayKey(ts: number = Date.now()): string {
  const d = new Date(ts + UTC8_OFFSET_MS);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Start of a UTC+8 day as an epoch millisecond value. */
export function dayStart(day: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return Number.NaN;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0, 0) - UTC8_OFFSET_MS;
}

/** Difference in whole calendar days (b - a) in UTC+8. */
export function dayDiff(a: string, b: string): number {
  return Math.round((dayStart(b) - dayStart(a)) / 86_400_000);
}

export function previousDay(day: string): string {
  return dayKey(dayStart(day) - 1);
}

export function isIsoWithin(iso: string | null | undefined, now: number, windowMs: number): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && now - t >= 0 && now - t <= windowMs;
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;
