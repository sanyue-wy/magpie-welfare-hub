import type { CurlParseResult, SiteType } from "../shared/types.ts";
import { normalizeOrigin } from "../shared/validate.ts";

/**
 * A JWT-shaped Bearer token (three base64url segments) is what the `/api/v1`
 * site type uses; an opaque New-API token is not. This only classifies the
 * token's *shape*, never its contents.
 */
function isJwtShaped(token: string): boolean {
  const parts = token.split(".");
  return parts.length === 3 && parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p) && p.length > 0);
}

/**
 * Safe, offline parser for "Copy as cURL" (bash / Windows cmd) and `fetch(...)`
 * snippets. It extracts management credentials only; bodies are ignored except
 * for a small set of header-like fields.
 *
 * Warnings are static strings: they never contain any part of the input, so a
 * secret can never leak through them.
 */
const WARNING = {
  unsupported: "无法识别的输入格式：请粘贴 cURL 或 fetch(...) 片段",
  noUrl: "未找到站点 URL（需要 http/https 地址）",
  badUrl: "站点 URL 无效，已忽略",
  insecure: "站点必须使用 https（仅本机回环地址允许 http 调试）",
  noCredentials: "未发现 Cookie、访问令牌或 API Key",
  authMaybeMgmt: "Authorization 可能是管理令牌",
  authOtherScheme: "Authorization 不是 Bearer 令牌，已忽略",
  fetchUrlLiteral: "fetch 的 URL 不是可解析的字符串字面量",
  fetchUrlTemplate: "fetch URL 包含模板插值，无法解析",
  fetchHeaders: "无法解析 fetch 的 headers，仅支持对象、数组或 new Headers(...)",
  templateValue: "headers 包含模板插值，部分值可能无法使用",
} as const;

type HeaderPair = [string, string];

interface Draft {
  url?: string;
  cookie?: string;
  accessToken?: string;
  refreshToken?: string;
  apiKey?: string;
  newApiUser?: string;
  xUserId?: string;
  warnings: string[];
}

const KNOWN_BODY_KEYS = new Set([
  "cookie",
  "authorization",
  "x-api-key",
  "new-api-user",
  "x-user-id",
  // A refresh token is not a header, but it is a credential: pasting the
  // site's own `/auth/refresh` request (or a localStorage dump) is the only
  // way to hand it over, and it never leaves the vault afterwards.
  "refresh_token",
  "refreshtoken",
  // `auth_token` is the key a Bearer backend stores its JWT under; a pasted
  // localStorage dump is `auth_token=...&refresh_token=...`.
  "auth_token",
]);

/** Map a body key to the logical header-like name `applyHeader` understands. */
const BODY_KEY_ALIAS: Record<string, string> = {
  refresh_token: "refresh-token",
  refreshtoken: "refresh-token",
  auth_token: "auth-token",
};

function warn(d: Draft, message: string): void {
  if (!d.warnings.includes(message)) d.warnings.push(message);
}

/** Apply one logical header, case-insensitively. Values are never logged. */
function applyHeader(d: Draft, rawName: string, rawValue: string): void {
  const name = rawName.trim().toLowerCase();
  const value = rawValue.trim();
  if (!name || name.startsWith(":")) return;

  if (name === "cookie") {
    if (value && !d.cookie) d.cookie = value;
    return;
  }
  if (name === "authorization") {
    const bearer = /^bearer\s+(.+)$/i.exec(value);
    if (bearer) {
      const token = bearer[1].trim();
      if (token) {
        if (!d.accessToken) d.accessToken = token;
        // Management tokens commonly start with `sk-` too; never guess an API key.
        if (/^sk-/i.test(token)) warn(d, WARNING.authMaybeMgmt);
      }
    } else if (value) {
      warn(d, WARNING.authOtherScheme);
    }
    return;
  }
  if (name === "refresh-token") {
    // Only a Bearer-JWT backend consumes this; the caller decides whether to
    // store it. Never log or echo the value.
    if (value && d.refreshToken === undefined) d.refreshToken = value;
    return;
  }
  if (name === "auth-token") {
    // localStorage `auth_token` from a Bearer backend; same slot as a Bearer
    // Authorization header.
    if (value && d.accessToken === undefined) d.accessToken = value;
    return;
  }
  if (name === "x-api-key") {
    if (value && d.apiKey === undefined) d.apiKey = value;
    return;
  }
  if (name === "new-api-user") {
    if (value && d.newApiUser === undefined) d.newApiUser = value;
    return;
  }
  if (name === "x-user-id") {
    if (value && d.xUserId === undefined) d.xUserId = value;
  }
}

function applyHeaderToken(d: Draft, raw: string): void {
  const idx = raw.indexOf(":");
  if (idx <= 0) return;
  applyHeader(d, raw.slice(0, idx), raw.slice(idx + 1));
}

function setCookie(d: Draft, value: string | undefined): void {
  if (value && !d.cookie) d.cookie = value;
}

/* -------------------------------------------------------------------------- */
/* Windows cmd normalisation                                                   */
/* -------------------------------------------------------------------------- */

function isWindowsCmd(text: string): boolean {
  return /\^\r?\n/.test(text) || /\^"/.test(text);
}

function preprocessWindowsCmd(text: string): string {
  // `^"` is cmd's escaped quote; `^` before a newline continues the command.
  return text
    .replace(/\^"/g, '"')
    .replace(/\^[ \t]*\r?\n/g, " ")
    .replace(/\r\n/g, "\n");
}

/* -------------------------------------------------------------------------- */
/* Shell-ish tokenizer (bash and Windows cmd)                                  */
/* -------------------------------------------------------------------------- */

type QuoteMode = "none" | "single" | "double" | "ansi";

const ANSI_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\0",
  "\\": "\\",
  "'": "'",
  '"': '"',
};

function tokenizeShell(input: string, cmd: boolean): string[] {
  const tokens: string[] = [];
  let cur = "";
  let has = false;
  let mode: QuoteMode = "none";
  let i = 0;

  const push = (): void => {
    if (has) {
      tokens.push(cur);
      cur = "";
      has = false;
    }
  };

  while (i < input.length) {
    const ch = input[i];

    if (mode === "single") {
      if (ch === "'") {
        mode = "none";
        i++;
      } else {
        cur += ch;
        i++;
        has = true;
      }
      continue;
    }

    if (mode === "double" || mode === "ansi") {
      if (ch === "\\") {
        const next = input[i + 1];
        if (next === undefined) {
          i++;
          continue;
        }
        if (next === "\n") {
          i += 2;
          continue;
        }
        if (next === "\r") {
          i += input[i + 2] === "\n" ? 3 : 2;
          continue;
        }
        if (mode === "double") {
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            cur += next;
            i += 2;
            has = true;
            continue;
          }
          // Keep otherwise (e.g. a Windows path or `\n` in JSON).
          cur += "\\";
          cur += next;
          i += 2;
          has = true;
          continue;
        }
        // ANSI-C quoting.
        if (next in ANSI_ESCAPES) {
          cur += ANSI_ESCAPES[next];
          i += 2;
          has = true;
          continue;
        }
        if (next === "x") {
          const hex = input.slice(i + 2, i + 4);
          if (/^[0-9a-fA-F]{2}$/.test(hex)) {
            cur += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            has = true;
            continue;
          }
        }
        cur += next;
        i += 2;
        has = true;
        continue;
      }
      const closing = mode === "double" ? '"' : "'";
      if (ch === closing) {
        // In cmd, `""` inside a quoted argument is one literal quote.
        if (cmd && mode === "double" && input[i + 1] === '"') {
          cur += '"';
          i += 2;
          has = true;
          continue;
        }
        mode = "none";
        i++;
        continue;
      }
      cur += ch;
      i++;
      has = true;
      continue;
    }

    // Unquoted.
    if (ch === "'") {
      mode = "single";
      i++;
      has = true;
      continue;
    }
    if (ch === '"') {
      mode = "double";
      i++;
      has = true;
      continue;
    }
    if (ch === "$" && input[i + 1] === "'") {
      mode = "ansi";
      i += 2;
      has = true;
      continue;
    }
    if (ch === "\\" && !cmd) {
      const next = input[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "\r") {
        i += input[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      cur += next;
      i += 2;
      has = true;
      continue;
    }
    if (cmd && ch === "^") {
      const next = input[i + 1];
      if (next === undefined) {
        i++;
        continue;
      }
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "\r") {
        i += input[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      cur += next;
      i += 2;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      i++;
      continue;
    }
    cur += ch;
    i++;
    has = true;
  }

  push();
  return tokens;
}

/* -------------------------------------------------------------------------- */
/* cURL                                                                        */
/* -------------------------------------------------------------------------- */

const VALUE_FLAGS = new Set([
  "-o", "--output",
  "-A", "--user-agent",
  "-e", "--referer",
  "-x", "--proxy", "--proxy-user", "-U",
  "-u", "--user",
  "-m", "--max-time", "--connect-timeout",
  "-T", "--upload-file",
  "-w", "--write-out",
  "-X", "--request",
  "-c", "--cookie-jar",
  "-E", "--cert", "--cert-type", "--key", "--key-type", "--pass", "--cacert", "--capath",
  "--resolve", "--connect-to", "--interface", "--local-port",
  "--retry", "--retry-delay", "--retry-max-time", "--limit-rate", "--max-filesize",
  "--http-version", "--dns-servers", "--tls-max", "--ciphers", "--engine",
  "--form", "-F", "--form-string", "--url-query", "--header-file",
  "--oauth2-bearer", "--proto", "--proto-redir",
]);

const DATA_FLAGS = new Set([
  "-d", "--data",
  "--data-raw", "--data-binary", "--data-urlencode",
  "--json", "--json-file",
]);

const DATA_FLAG_NAMES = [
  "--data",
  "--data-raw",
  "--data-binary",
  "--data-urlencode",
  "--json",
  "--json-file",
];

/** Extract only header-like credentials from a request body, never the whole body. */
function scanBody(d: Draft, body: string): void {
  const text = body.trim();
  if (!text) return;

  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      const objects = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of objects) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        for (const [key, value] of Object.entries(item as Record<string, unknown>)) {
          const lower = key.toLowerCase();
          if (!KNOWN_BODY_KEYS.has(lower)) continue;
          if (typeof value === "string" || typeof value === "number") {
            applyHeader(d, BODY_KEY_ALIAS[lower] ?? key, String(value));
          }
        }
      }
      return;
    } catch {
      // Not JSON; fall back to a conservative key/value scan below.
    }
  }

  const re =
    /(?:^|[?&\s,;{])\s*["']?(cookie|authorization|x-api-key|new-api-user|x-user-id|refresh_token|refreshToken|auth_token)["']?\s*[:=]\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s&,;}]+)/gi;
  for (const match of text.matchAll(re)) {
    let value = match[2];
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    applyHeader(d, BODY_KEY_ALIAS[match[1].toLowerCase()] ?? match[1], value);
  }
}

function parseCurl(text: string): Draft {
  const d: Draft = { warnings: [] };
  const cmd = isWindowsCmd(text);
  const tokens = tokenizeShell(cmd ? preprocessWindowsCmd(text) : text, cmd);

  let start = 0;
  const curlIndex = tokens.findIndex((t) => /^(?:.*[\\/])?curl(?:\.exe)?$/i.test(t));
  if (curlIndex >= 0) start = curlIndex + 1;

  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];

    if (token === "-H" || token === "--header") {
      const value = tokens[++i];
      if (value !== undefined) applyHeaderToken(d, value);
      continue;
    }
    if (token.startsWith("--header=")) {
      applyHeaderToken(d, token.slice("--header=".length));
      continue;
    }
    if (!token.startsWith("--") && token.startsWith("-H") && token.length > 2) {
      applyHeaderToken(d, token.slice(2));
      continue;
    }

    if (token === "-b" || token === "--cookie") {
      setCookie(d, tokens[++i]);
      continue;
    }
    if (token.startsWith("--cookie=")) {
      setCookie(d, token.slice("--cookie=".length));
      continue;
    }
    if (!token.startsWith("--") && token.startsWith("-b") && token.length > 2) {
      setCookie(d, token.slice(2));
      continue;
    }

    if (token === "--url") {
      const value = tokens[++i];
      if (value && d.url === undefined) d.url = value;
      continue;
    }
    if (token.startsWith("--url=")) {
      if (d.url === undefined) d.url = token.slice("--url=".length);
      continue;
    }

    if (DATA_FLAGS.has(token)) {
      const value = tokens[++i];
      if (value) scanBody(d, value);
      continue;
    }
    let dataInline: string | undefined;
    for (const flag of DATA_FLAG_NAMES) {
      if (token.startsWith(flag + "=")) {
        dataInline = token.slice(flag.length + 1);
        break;
      }
    }
    if (dataInline !== undefined) {
      scanBody(d, dataInline);
      continue;
    }
    if (!token.startsWith("--") && token.startsWith("-d") && token.length > 2) {
      scanBody(d, token.slice(2));
      continue;
    }

    if (VALUE_FLAGS.has(token)) {
      i++;
      continue;
    }
    if (token.startsWith("-")) {
      // Unknown flag: ignore it (and do not treat it as a URL).
      continue;
    }

    if (d.url === undefined && /^https?:\/\//i.test(token)) d.url = token;
  }

  return d;
}

/* -------------------------------------------------------------------------- */
/* fetch(...)                                                                  */
/* -------------------------------------------------------------------------- */

interface JsString {
  value: string;
  end: number;
  interpolated: boolean;
}

const SIMPLE_ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  v: "\v",
  "0": "\0",
};

function readJsString(src: string, start: number): JsString | null {
  const quote = src[start];
  if (quote !== '"' && quote !== "'" && quote !== "`") return null;

  let out = "";
  let interpolated = false;
  let i = start + 1;

  while (i < src.length) {
    const ch = src[i];

    if (quote === "`" && ch === "$" && src[i + 1] === "{") {
      interpolated = true;
      const close = findMatching(src, i + 1, "{", "}");
      if (close === -1) {
        out += src.slice(i);
        return { value: out, end: src.length, interpolated };
      }
      out += src.slice(i, close + 1);
      i = close + 1;
      continue;
    }

    if (ch === "\\") {
      const next = src[i + 1];
      if (next === undefined) {
        i++;
        break;
      }
      if (next === "\n") {
        i += 2;
        continue;
      }
      if (next === "\r") {
        i += src[i + 2] === "\n" ? 3 : 2;
        continue;
      }
      if (next === "x") {
        const hex = src.slice(i + 2, i + 4);
        if (/^[0-9a-fA-F]{2}$/.test(hex)) {
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
          continue;
        }
      }
      if (next === "u") {
        if (src[i + 2] === "{") {
          const close = src.indexOf("}", i + 3);
          const hex = close === -1 ? "" : src.slice(i + 3, close);
          if (/^[0-9a-fA-F]{1,6}$/.test(hex)) {
            out += String.fromCodePoint(parseInt(hex, 16));
            i = close + 1;
            continue;
          }
        } else {
          const hex = src.slice(i + 2, i + 6);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 6;
            continue;
          }
        }
      }
      if (next in SIMPLE_ESCAPES) {
        out += SIMPLE_ESCAPES[next];
        i += 2;
        continue;
      }
      // Unknown JS escape: the backslash is dropped (`\"` -> `"`, `\/` -> `/`).
      out += next;
      i += 2;
      continue;
    }

    if (ch === quote) return { value: out, end: i + 1, interpolated };
    out += ch;
    i++;
  }

  return { value: out, end: src.length, interpolated };
}

function skipSpaceAndComments(src: string, start: number): number {
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    break;
  }
  return i;
}

function findMatching(src: string, openIndex: number, openChar: string, closeChar: string): number {
  let depth = 0;
  let i = openIndex;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const s = readJsString(src, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function findTopLevelComma(src: string): number {
  let depth = 0;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const s = readJsString(src, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth === 0) return -1;
      depth--;
    } else if (ch === "," && depth === 0) return i;
    i++;
  }
  return -1;
}

/** Find `<key>:` outside strings and return the index just after the colon. */
function findProperty(src: string, key: string): number {
  const wanted = key.toLowerCase();
  let i = 0;

  while (i < src.length) {
    const ch = src[i];

    if (ch === '"' || ch === "'" || ch === "`") {
      const s = readJsString(src, i);
      if (!s) {
        i++;
        continue;
      }
      const after = skipSpaceAndComments(src, s.end);
      if (s.value.trim().toLowerCase() === wanted && src[after] === ":") return after + 1;
      i = s.end;
      continue;
    }
    if (ch === "/" && src[i + 1] === "/") {
      const nl = src.indexOf("\n", i + 2);
      i = nl === -1 ? src.length : nl + 1;
      continue;
    }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 2;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j++;
      const ident = src.slice(i, j);
      if (ident.toLowerCase() === wanted) {
        const after = skipSpaceAndComments(src, j);
        if (src[after] === ":") return after + 1;
      }
      i = j;
      continue;
    }
    i++;
  }

  return -1;
}

/** Skip an expression until a top-level comma or closing delimiter. */
function skipToNextEntry(src: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < src.length) {
    const ch = src[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const s = readJsString(src, i);
      i = s ? s.end : i + 1;
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") depth++;
    else if (ch === "}" || ch === "]" || ch === ")") {
      if (depth === 0) return i;
      depth--;
    } else if (ch === "," && depth === 0) return i;
    i++;
  }
  return i;
}

function parseHeadersObject(
  src: string,
  start: number,
): { pairs: HeaderPair[]; interpolated: boolean } {
  const pairs: HeaderPair[] = [];
  let interpolated = false;
  let i = start + 1;

  while (i < src.length) {
    i = skipSpaceAndComments(src, i);
    if (i >= src.length) break;
    if (src[i] === "}") break;
    if (src[i] === ",") {
      i++;
      continue;
    }
    if (src.startsWith("...", i)) {
      i = skipToNextEntry(src, i + 3);
      if (src[i] === ",") i++;
      continue;
    }

    let key = "";
    if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
      const s = readJsString(src, i);
      if (!s) break;
      key = s.value;
      if (s.interpolated) interpolated = true;
      i = s.end;
    } else {
      const keyStart = i;
      while (i < src.length && !/[\s:,{}]/.test(src[i])) i++;
      key = src.slice(keyStart, i);
    }

    i = skipSpaceAndComments(src, i);
    if (src[i] !== ":") {
      i = skipToNextEntry(src, i);
      if (src[i] === ",") i++;
      continue;
    }
    i = skipSpaceAndComments(src, i + 1);

    let value = "";
    if (src[i] === '"' || src[i] === "'" || src[i] === "`") {
      const s = readJsString(src, i);
      if (!s) break;
      i = s.end;
      // A concatenation such as `"Bearer " + token` is dynamic, not a usable value.
      const after = skipSpaceAndComments(src, i);
      if (s.interpolated || src[after] === "+") {
        interpolated = true;
        value = "";
      } else {
        value = s.value;
      }
    } else if (src[i] === "{" || src[i] === "[") {
      const closeChar = src[i] === "{" ? "}" : "]";
      const end = findMatching(src, i, src[i], closeChar);
      i = end === -1 ? src.length : end + 1;
      value = "";
      interpolated = true;
    } else {
      const valueStart = i;
      while (i < src.length && !/[,}]/.test(src[i])) i++;
      const raw = src.slice(valueStart, i).trim();
      // Only numeric bare values are usable; identifiers are variable references.
      value = /^-?\d+$/.test(raw) ? raw : "";
      if (!value) interpolated = true;
    }

    if (key && value) pairs.push([key, value]);

    i = skipSpaceAndComments(src, i);
    if (src[i] === ",") {
      i++;
      continue;
    }
    if (src[i] === "}") break;
    i = skipToNextEntry(src, i);
    if (src[i] === ",") i++;
  }

  return { pairs, interpolated };
}

function parseHeadersArray(
  src: string,
  start: number,
): { pairs: HeaderPair[]; interpolated: boolean } {
  const pairs: HeaderPair[] = [];
  let interpolated = false;
  let i = start + 1;

  while (i < src.length) {
    i = skipSpaceAndComments(src, i);
    if (i >= src.length) break;
    if (src[i] === "]") break;
    if (src[i] === ",") {
      i++;
      continue;
    }

    if (src[i] === "[") {
      const tupleStart = i;
      let j = skipSpaceAndComments(src, i + 1);
      const name = readJsString(src, j);
      if (name) {
        j = skipSpaceAndComments(src, name.end);
        if (src[j] === ",") {
          j = skipSpaceAndComments(src, j + 1);
          const value = readJsString(src, j);
          if (value) {
            if (name.interpolated || value.interpolated) interpolated = true;
            else if (name.value && value.value) pairs.push([name.value, value.value]);
          }
        }
      }
      const end = findMatching(src, tupleStart, "[", "]");
      i = end === -1 ? src.length : end + 1;
      continue;
    }

    if (src[i] === "{") {
      const obj = parseHeadersObject(src, i);
      if (obj.interpolated) interpolated = true;
      const name = obj.pairs.find(([k]) => k.toLowerCase() === "name");
      const value = obj.pairs.find(([k]) => k.toLowerCase() === "value");
      if (name && value) pairs.push([name[1], value[1]]);
      const end = findMatching(src, i, "{", "}");
      i = end === -1 ? src.length : end + 1;
      continue;
    }

    i = skipToNextEntry(src, i);
    if (src[i] === ",") i++;
  }

  return { pairs, interpolated };
}

function parseHeadersValue(
  src: string,
  position: number,
): { pairs: HeaderPair[]; interpolated: boolean } | null {
  const i = skipSpaceAndComments(src, position);

  const wrapped = /^(?:new\s+)?Headers\s*\(/i.exec(src.slice(i));
  if (wrapped) {
    const openIndex = i + wrapped[0].length - 1;
    const closeIndex = findMatching(src, openIndex, "(", ")");
    if (closeIndex === -1) return null;
    return parseHeadersValue(src, openIndex + 1);
  }

  if (src[i] === "{") return parseHeadersObject(src, i);
  if (src[i] === "[") return parseHeadersArray(src, i);
  return null;
}

function parseFetch(text: string): Draft {
  const d: Draft = { warnings: [] };

  let src = text;
  // Snippet pasted from a JSON/JS string: unescape its outermost quotes.
  if (/fetch\s*\(\s*\\["'`]/.test(src)) {
    src = src.replace(/\\"/g, '"').replace(/\\'/g, "'").replace(/\\`/g, "`");
  }

  const call = /fetch\s*\(/i.exec(src);
  if (!call) {
    warn(d, WARNING.unsupported);
    return d;
  }

  const openIndex = call.index + call[0].length - 1;
  const closeIndex = findMatching(src, openIndex, "(", ")");
  const args = src.slice(openIndex + 1, closeIndex === -1 ? src.length : closeIndex);

  let i = skipSpaceAndComments(args, 0);
  let url = readJsString(args, i);

  if (!url) {
    const request = /^new\s+Request\s*\(\s*/i.exec(args.slice(i));
    if (request) {
      url = readJsString(args, i + request[0].length);
    }
  }

  if (url) {
    d.url = url.value;
    if (url.interpolated) warn(d, WARNING.fetchUrlTemplate);
  } else {
    warn(d, WARNING.fetchUrlLiteral);
  }

  let rest = "";
  if (url) {
    const after = skipSpaceAndComments(args, url.end);
    if (args[after] === ",") rest = args.slice(after + 1);
  } else {
    const comma = findTopLevelComma(args);
    if (comma >= 0) rest = args.slice(comma + 1);
  }

  if (rest) {
    const headersAt = findProperty(rest, "headers");
    if (headersAt >= 0) {
      const headers = parseHeadersValue(rest, headersAt);
      if (!headers) {
        warn(d, WARNING.fetchHeaders);
      } else {
        for (const [name, value] of headers.pairs) applyHeader(d, name, value);
        if (headers.interpolated) warn(d, WARNING.templateValue);
      }
    }
  }

  return d;
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                  */
/* -------------------------------------------------------------------------- */

function resolveOrigin(d: Draft): string | undefined {
  if (!d.url) {
    warn(d, WARNING.noUrl);
    return undefined;
  }

  let url: URL;
  try {
    url = new URL(d.url.trim());
  } catch {
    warn(d, WARNING.badUrl);
    return undefined;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    warn(d, WARNING.badUrl);
    return undefined;
  }
  if (url.username || url.password || !url.hostname) {
    warn(d, WARNING.badUrl);
    return undefined;
  }

  // Drop path/query/hash before validation; normalizeOrigin enforces https
  // except for loopback debugging addresses.
  const { origin, issue } = normalizeOrigin(url.origin);
  if (!origin) {
    if (issue && issue.includes("https")) warn(d, WARNING.insecure);
    else warn(d, WARNING.badUrl);
    return undefined;
  }
  return origin;
}

export function parseCurlOrFetch(text: string): CurlParseResult {
  const input = typeof text === "string" ? text : "";
  if (!input.trim()) return { warnings: [WARNING.unsupported] };

  const trimmed = input.trimStart();
  const startsFetch = /^(?:await\s+)?fetch\s*\(/i.test(trimmed);
  const hasFetch = /\bfetch\s*\(/i.test(input);
  const hasCurl = /(?:^|[\s;])curl(?:\.exe)?(?:\s|$)/i.test(input);

  let draft: Draft;
  if (startsFetch) draft = parseFetch(input);
  else if (hasCurl) draft = parseCurl(input);
  else if (hasFetch) draft = parseFetch(input);
  else return { warnings: [WARNING.unsupported] };

  const origin = resolveOrigin(draft);
  const userId = draft.newApiUser ?? draft.xUserId;
  if (!draft.cookie && !draft.accessToken && !draft.apiKey) {
    warn(draft, WARNING.noCredentials);
  }

  const result: CurlParseResult = { warnings: draft.warnings };
  if (origin) result.origin = origin;
  if (draft.accessToken) result.accessToken = draft.accessToken;
  if (draft.refreshToken) result.refreshToken = draft.refreshToken;
  if (draft.cookie) result.cookie = draft.cookie;
  if (userId) result.userId = userId;
  if (draft.apiKey) result.apiKey = draft.apiKey;
  // A JWT-shaped Bearer token points at the `/api/v1` backend; New-API tokens
  // are opaque. The page uses this to offer the right site type on import.
  const hint: SiteType | undefined = draft.accessToken && isJwtShaped(draft.accessToken)
    ? "xingchiapi"
    : undefined;
  if (hint) result.adapterHint = hint;
  return result;
}
