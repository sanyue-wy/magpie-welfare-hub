/** Small parsers shared by adapters. None of these log or echo a credential. */

export function extractData(parsed: unknown): any {
  if (parsed && typeof parsed === "object") {
    const obj = parsed as any;
    if (obj.data !== undefined) return obj.data;
    return obj;
  }
  return null;
}

export function numberField(data: any, key: string): number {
  const n = Number(data?.[key] ?? 0);
  return Number.isFinite(n) ? n : 0;
}

export function nullableNumber(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** New-API style `success/ok/code` failure envelope. */
export function apiSaysFailed(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object") return null;
  const obj = parsed as any;
  if (obj.success === false) return String(obj.message ?? obj.msg ?? "success=false");
  if (obj.ok === false) return String(obj.message ?? obj.msg ?? "ok=false");
  if (typeof obj.code === "number" && obj.code !== 0 && obj.code !== 200 && !obj.data) {
    return String(obj.message ?? obj.msg ?? `code=${obj.code}`);
  }
  return null;
}

export function messageOf(parsed: unknown, fallback: string): string {
  if (parsed && typeof parsed === "object") {
    const obj = parsed as any;
    const msg = obj.message ?? obj.msg ?? obj.data?.message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  return fallback;
}

/** Keep a short prefix and the last 4 characters. Never returns the full key. */
export function maskForDisplay(raw: string): string {
  if (raw.length <= 8) return raw.slice(0, 2) + "***";
  const prefix = raw.startsWith("sk-") ? raw.slice(0, 5) : raw.slice(0, 3);
  return `${prefix}…${raw.slice(-4)}`;
}

/** Read common New-API/one-api checked-in fields without assuming one schema. */
export function detectSelfCheckin(parsed: unknown, today: string): boolean {
  const data = extractData(parsed);
  if (!data || typeof data !== "object") return false;
  const obj = data as any;
  const flags = [
    obj.checked_in_today,
    obj.check_in_today,
    obj.is_checked_in,
    obj.today_signed_in,
    obj.sign_in_today,
    obj.checkin?.checked_in_today,
    obj.checkin?.today,
  ];
  if (flags.some((v) => v === true)) return true;
  const dates = [
    obj.checkin_date,
    obj.check_in_date,
    obj.last_checkin_date,
    obj.last_sign_in_date,
    obj.checkin?.date,
  ];
  return dates.some((v) => typeof v === "string" && v.slice(0, 10) === today);
}
