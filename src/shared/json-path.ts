/**
 * Tiny read-only path evaluator for capture hints.
 *
 * Grammar (kept deliberately small and mirrored by the MV3 extension):
 *   - `.`        separates object keys: `auth.tokens.refresh`
 *   - `[n]`      array index: `tokens[0].value`
 *   - `[*]`      first non-empty match: `tokens[*].value`
 *
 * A storage value may itself be a JSON string (`auth` = '{"tokens":{...}}');
 * when a descent hits a string that looks like JSON it is decoded. Only the
 * host page and this Service read these paths; the extension mirrors readPath.
 */
export function readPath(root: unknown, path: string): unknown {
  const tokens = tokenize(path);
  if (!tokens.length) return undefined;
  return evaluate(root, tokens, 0);
}

type Token = string | number | "*";

function tokenize(path: string): Token[] {
  const tokens: Token[] = [];
  const s = String(path ?? "");
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === ".") {
      i += 1;
      continue;
    }
    if (ch === "[") {
      const end = s.indexOf("]", i);
      if (end === -1) return [];
      const inner = s.slice(i + 1, end).trim();
      if (inner === "*") tokens.push("*");
      else if (/^\d+$/.test(inner)) tokens.push(Number(inner));
      else if (inner) tokens.push(inner);
      i = end + 1;
      continue;
    }
    let j = i;
    while (j < s.length && s[j] !== "." && s[j] !== "[") j += 1;
    const name = s.slice(i, j);
    if (name) tokens.push(name);
    i = j;
  }
  return tokens;
}

function evaluate(node: unknown, tokens: Token[], idx: number): unknown {
  if (idx >= tokens.length) return node;
  let cur = node;
  // A value that is a JSON string gets decoded before we descend into it.
  if (typeof cur === "string") {
    const parsed = tryJson(cur);
    if (parsed === undefined) return undefined;
    cur = parsed;
  }
  const token = tokens[idx];
  if (token === "*") {
    if (!Array.isArray(cur)) return undefined;
    for (const item of cur) {
      const found = evaluate(item, tokens, idx + 1);
      if (!isEmpty(found)) return found;
    }
    return undefined;
  }
  if (cur === null || typeof cur !== "object") return undefined;
  if (typeof token === "number") {
    if (!Array.isArray(cur)) return undefined;
    return evaluate(cur[token], tokens, idx + 1);
  }
  return evaluate((cur as Record<string, unknown>)[token], tokens, idx + 1);
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === "";
}

function tryJson(value: string): unknown {
  const text = value.trim();
  if (!text || (text[0] !== "{" && text[0] !== "[")) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
