export function mergeResponseCookies(
  currentCookie: string,
  setCookies: string[],
  requestUrl: string,
  now: number = Date.now(),
): string {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return currentCookie;
  }

  const cookies = new Map<string, string>();
  for (const part of currentCookie.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) cookies.set(name, value);
  }

  for (const raw of setCookies) {
    let cookie: any;
    try {
      cookie = Bun.Cookie.parse(raw);
    } catch {
      continue;
    }

    const name = String(cookie.name ?? "").trim();
    if (!name) continue;

    const domain = typeof cookie.domain === "string"
      ? cookie.domain.replace(/^\./, "").toLowerCase()
      : "";
    const host = url.hostname.replace(/\.$/, "").toLowerCase();
    if (domain && host !== domain && !host.endsWith(`.${domain}`)) continue;
    if (cookie.secure === true && url.protocol !== "https:") continue;

    const path = typeof cookie.path === "string" && cookie.path.startsWith("/")
      ? cookie.path
      : defaultCookiePath(url.pathname);
    if (!pathMatches(url.pathname, path)) continue;

    const maxAge = cookie.maxAge === null || cookie.maxAge === undefined
      ? Number.NaN
      : Number(cookie.maxAge);
    const expiresAt = cookie.expires instanceof Date
      ? cookie.expires.getTime()
      : typeof cookie.expires === "string"
        ? Date.parse(cookie.expires)
        : typeof cookie.expires === "number"
          ? cookie.expires
          : Number.NaN;
    const expired = Number.isFinite(maxAge) && maxAge <= 0
      ? true
      : Number.isFinite(maxAge) && maxAge > 0
        ? false
        : Number.isFinite(expiresAt) && expiresAt <= now;

    if (expired) cookies.delete(name);
    else cookies.set(name, String(cookie.value ?? ""));
  }

  return [...cookies].map(([name, value]) => `${name}=${value}`).join("; ");
}

function defaultCookiePath(pathname: string): string {
  if (!pathname.startsWith("/") || pathname === "/") return "/";
  const lastSlash = pathname.lastIndexOf("/");
  return lastSlash <= 0 ? "/" : pathname.slice(0, lastSlash);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  return requestPath === cookiePath ||
    (requestPath.startsWith(cookiePath) && (cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/"));
}
