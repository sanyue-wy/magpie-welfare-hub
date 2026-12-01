const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\bsk-[A-Za-z0-9][A-Za-z0-9_-]{5,}/g, "sk-***"],
  [/\bms-[A-Za-z0-9][A-Za-z0-9_-]{5,}/g, "ms-***"],
  [/\b(Authorization\s*[:=]\s*)([^\s,;"']+)/gi, "$1***"],
  [/\b(Bearer\s+)([A-Za-z0-9._~+\/-]{8,}=*)/gi, "$1***"],
  [/\b(Cookie\s*[:=]\s*)([^\r\n]+)/gi, "$1***"],
  [/\b(session\s*=\s*)([^\s,;"']+)/gi, "$1***"],
  [/\b(New-Api-User\s*[:=]\s*)([^\s,;"']+)/gi, "$1***"],
  [/\b(X-Welfare-Token\s*[:=]\s*)([^\s,;"']+)/gi, "$1***"],
  [/\b(X-Plugin-Token\s*[:=]\s*)([^\s,;"']+)/gi, "$1***"],
  /// Bare snake_case token assignments: `refresh_token=...`, `refresh_token: ...`.
  [/\b(refresh_token|access_token|auth_token|id_token)(\s*[:=]\s*)(["']?)([^\s,;"'&}\]]+)(["']?)/gi, "$1$2***"],
  [/(["'](?:apiKey|api_key|key|token|bearerToken|accessToken|access_token|auth_token|refreshToken|refresh_token|id_token|cookie|password)["']\s*:\s*")([^"]*)(")/gi, "$1***$3"],
];

/** Redact every known secret shape from free text (logs, errors, CLI echoes). */
export function redact(input: unknown): string {
  let text = typeof input === "string" ? input : safeStringify(input);
  for (const [re, replacement] of SECRET_PATTERNS) text = text.replace(re, replacement);
  return text;
}

/** Redact keys inside an arbitrary JSON-like value, preserving shape. */
export function redactDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[depth]";
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(apiKey|api_key|key|token|bearerToken|accessToken|access_token|auth_token|refreshToken|refresh_token|id_token|cookie|password|authorization)$/i.test(k)) {
        out[k] = "***";
      } else out[k] = redactDeep(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Keep a short prefix and the last 4 characters. Never returns the full key. */
export function maskKey(key: string | null | undefined): string {
  if (!key) return "";
  const raw = String(key).trim();
  if (raw.length <= 8) return raw.slice(0, 2) + "***";
  const prefix = raw.slice(0, raw.startsWith("sk-") ? 5 : 3);
  return `${prefix}…${raw.slice(-4)}`;
}

export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
