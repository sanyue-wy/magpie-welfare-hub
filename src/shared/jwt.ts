/**
 * Minimal, offline JWT payload reader. It never verifies a signature and never
 * logs or returns the token itself: only `exp` and `iat` are extracted so the
 * card can tell a genuinely short-lived token from a long one that is merely
 * about to expire.
 */
export interface JwtExpiry {
  /** Epoch milliseconds, or null when the token has no numeric `exp`. */
  expMs: number | null;
  /** Seconds until expiry (negative when already expired); null without `exp`. */
  remainingSec: number | null;
  /** `exp - iat` in seconds, i.e. how long this token was issued for. */
  lifetimeSec: number | null;
}

const NO_EXPIRY: JwtExpiry = { expMs: null, remainingSec: null, lifetimeSec: null };

export function readJwtExpiry(token: string, nowMs: number = Date.now()): JwtExpiry {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return NO_EXPIRY;
  let payload: any;
  try {
    payload = JSON.parse(base64UrlDecode(parts[1]));
  } catch {
    return NO_EXPIRY;
  }
  const exp = Number(payload?.exp);
  if (!Number.isFinite(exp) || exp <= 0) return NO_EXPIRY;
  const expMs = exp * 1000;
  const iat = Number(payload?.iat);
  const lifetimeSec =
    Number.isFinite(iat) && iat > 0 && exp > iat ? Math.round(exp - iat) : null;
  return { expMs, remainingSec: Math.round((expMs - nowMs) / 1000), lifetimeSec };
}

function base64UrlDecode(input: string): string {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
  return new TextDecoder().decode(base64Decode(padded));
}

function base64Decode(b64: string): Uint8Array {
  // Buffer exists under Bun and Node; the page never imports this module.
  return Uint8Array.from(Buffer.from(b64, "base64"));
}
