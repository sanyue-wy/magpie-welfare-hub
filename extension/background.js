// Welfare Hub 伴侣 — MV3 service worker.
//
// Flow:
//   1. The user generates a 6-digit pairing code in the Magpie page.
//   2. The popup sends PAIR; this worker calls POST /api/extension/pair from
//      the extension's own origin, then stores the returned token in
//      chrome.storage.local (never any site's Cookie).
//   3. CAPTURE reads the active tab's cookies + localStorage. A host permission
//      for the site is requested from inside the click handler (see popup.js),
//      because Chrome only grants optional permissions from a user gesture.
//   4. Only 127.0.0.1/localhost Service ports are ever contacted.

const SERVICE_HOSTS = ["127.0.0.1", "localhost"];
const STORAGE_KEY = "welfareHub";
const DEFAULT_BASE = "http://127.0.0.1:4391";

/** Host permission patterns ignore ports; including one makes the pattern invalid. */
function originPattern(origin) {
  const u = new URL(origin);
  return `${u.protocol}//${u.hostname}/*`;
}

/** The other loopback spelling, so an IPv4/IPv6 or DNS quirk cannot block us. */
function alternateBase(origin) {
  try {
    const u = new URL(origin);
    const other =
      u.hostname === "127.0.0.1" ? "localhost" : u.hostname === "localhost" ? "127.0.0.1" : "";
    if (!other) return "";
    return `${u.protocol}//${other}${u.port ? `:${u.port}` : ""}`;
  } catch {
    return "";
  }
}

function isServiceUrl(url) {
  try {
    const u = new URL(url);
    return (u.protocol === "http:" || u.protocol === "https:") && SERVICE_HOSTS.includes(u.hostname);
  } catch {
    return false;
  }
}

async function getState() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  return data[STORAGE_KEY] || { baseUrl: "", token: "", origin: "" };
}

async function setState(patch) {
  const current = await getState();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEY]: next });
  return next;
}

/** Service base URL: explicit 127.0.0.1:4391 unless the user set another port. */
function normalizeBase(raw) {
  const value = String(raw || "").trim();
  if (!value) return DEFAULT_BASE;
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    return "";
  }
  if (!isServiceUrl(url.href)) return "";
  return url.origin;
}

async function request(base, path, options, state) {
  const headers = { "Content-Type": "application/json" };
  if (options.token !== false && state.token) headers["X-Extension-Token"] = state.token;
  let res;
  try {
    res = await fetch(base + path, {
      method: options.method || "GET",
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      credentials: "omit",
      cache: "no-store",
    });
  } catch {
    // fetch() gives no detail; flag it so callService can try the other host.
    const err = new Error(`连不上本地 Service（${base}）`);
    err.transport = true;
    throw err;
  }
  let data = {};
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    const message = (data && data.error && data.error.message) || `Service 返回 ${res.status}`;
    const err = new Error(message);
    err.status = res.status;
    err.code = data && data.error && data.error.code;
    throw err;
  }
  return data;
}

async function callService(path, options = {}) {
  const state = await getState();
  const primary = normalizeBase(options.base || state.baseUrl);
  if (!primary) throw new Error("Service 地址无效：只允许 127.0.0.1 或 localhost");
  // A DNS/IPv6 or local-proxy quirk on one loopback spelling should not decide
  // whether the user can pair, so try both before giving up. Only transport
  // failures fall through; an HTTP error is the Service answering and is final.
  const bases = [primary, alternateBase(primary)].filter(Boolean);
  let last;
  for (const base of bases) {
    try {
      return await request(base, path, options, state);
    } catch (err) {
      if (!err.transport) throw err;
      last = err;
    }
  }
  const err = new Error(
    `连不上本地 Service（${bases.join(" / ")}）。请确认 Magpie 公益站中心已打开；` +
      "若开着系统代理，请把 127.0.0.1 设为直连。",
  );
  err.transport = true;
  err.cause = last;
  throw err;
}

async function pair(code) {
  const data = await callService("/api/extension/pair", {
    method: "POST",
    body: { code },
    token: false,
  });
  await setState({ token: data.token, origin: data.origin });
  return data;
}

/** Cookie list for one URL, filtered to the tab's host by the Service as well. */
async function readCookies(url) {
  const cookies = await chrome.cookies.getAll({ url });
  return cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path }));
}

/** Canonical vault keys the Service understands, keyed by a hint's `as`. */
const AS_KEY = { bearer: "auth_token", refresh: "refresh_token", userId: "userId" };

/**
 * Narrowed fallback capture plan, used only when the Service has no capture
 * hints for an origin (an unregistered site) or the hints endpoint is
 * unreachable. Each entry reads `path` from the page storage and re-keys it to
 * the canonical name the Service's `localStorageCredential` understands,
 * exactly like a hinted path does.
 *
 * Deliberately narrow and kept in sync with the Service's `emptyCaptureHints`:
 * it must NOT include a bare `token` (a site's unrelated storage must never be
 * turned into a credential), and `user.id` is read but mapped to `userId`.
 */
const LEGACY_PLAN = [
  { path: "user.id", as: "userId" },
  { path: "auth_token", as: "bearer" },
  { path: "refresh_token", as: "refresh" },
  { path: "refreshToken", as: "refresh" },
  { path: "userId", as: "userId" },
];

/**
 * Ask the Service which nested storage paths and cookies this origin needs.
 * `storage[].path` may be dotted and index arrays (`[0]` / `[*]`). An origin
 * with no hints, or any failure (Service down, unknown origin, bad response),
 * returns null so capture falls back to the legacy flat keys: a site must never
 * become uncapturable just because the hints endpoint is unavailable.
 */
async function readCaptureHints(origin) {
  try {
    const data = await callService(
      `/api/extension/capture-hints?origin=${encodeURIComponent(origin)}`,
    );
    const storage = Array.isArray(data.storage) ? data.storage : [];
    const cookies = Array.isArray(data.cookies) ? data.cookies : [];
    if (!storage.length && !cookies.length) return null;
    return { storage, cookies };
  } catch {
    return null;
  }
}

/**
 * Read hinted paths from one Storage area of the active tab. The injected
 * function is self-contained (it may not close over anything). It walks a
 * dotted/indexed path, JSON-parsing string intermediates; `[*]` takes the first
 * non-empty element. Each value lands under its canonical key so the Service's
 * normalizeCapture stays unchanged. Everything is best-effort: a page that
 * blocks injection or a storage area that throws simply yields nothing.
 */
async function readStorage(tabId, area, hints) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [{ area, hints }],
    func: (cfg) => {
      const out = {};
      const parsePath = (path) => {
        const segs = [];
        const re = /([^.\[\]]+)|\[(\d+|\*)\]/g;
        let m;
        while ((m = re.exec(path))) {
          if (m[1] !== undefined) segs.push(m[1]);
          else segs.push(m[2] === "*" ? "*" : Number(m[2]));
        }
        return segs;
      };
      const walk = (store, path) => {
        const segs = parsePath(path);
        if (!segs.length) return null;
        const raw = store.getItem(String(segs[0]));
        if (raw === null || raw === undefined) return null;
        if (segs.length === 1) return raw;
        let node;
        try {
          node = JSON.parse(raw);
        } catch {
          return null;
        }
        for (let i = 1; i < segs.length; i++) {
          if (typeof node === "string") {
            try {
              node = JSON.parse(node);
            } catch {
              return null;
            }
          }
          const seg = segs[i];
          if (seg === "*") {
            if (!Array.isArray(node)) return null;
            node = node.find((el) => el !== null && el !== undefined && el !== "");
          } else if (typeof seg === "number") {
            node = Array.isArray(node) ? node[seg] : undefined;
          } else {
            node = node && typeof node === "object" ? node[seg] : undefined;
          }
          if (node === null || node === undefined) return null;
        }
        if (typeof node === "string") return node;
        if (typeof node === "number" || typeof node === "boolean") return String(node);
        return null;
      };
      try {
        const store = cfg.area === "session" ? window.sessionStorage : window.localStorage;
        for (const hint of cfg.hints) {
          const value = walk(store, hint.path);
          if (typeof value === "string" && value.length <= 8192) out[hint.key] = value;
        }
      } catch {
        // A storage-blocked page simply yields nothing; the cookie path remains.
      }
      return out;
    },
  });
  return result || {};
}

async function capture({ tabId, url }) {
  if (!tabId || !url) throw new Error("没有可采集的活动标签页");
  const u = new URL(url);
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("当前标签页不是 http/https 页面");
  }
  const granted = await chrome.permissions.contains({ origins: [originPattern(u.origin)] });
  if (!granted) throw new Error("缺少该站点的访问权限，请在弹窗里点「授权并采集」");

  // Hints first: the Service knows which nested paths and cookies this origin
  // needs. `null` means it had none (an unregistered site), so we fall back to
  // the narrowed LEGACY_PLAN below.
  const hints = await readCaptureHints(u.origin);
  const hintsFor = (area) =>
    (hints ? hints.storage : [])
      .filter((h) => h && typeof h.path === "string" && (h.area || "local") === area)
      .map((h) => ({ path: h.path, key: AS_KEY[h.as] || h.path }));

  const localHints = hintsFor("local");
  const sessionHints = hintsFor("session");
  const localPlan = localHints.length
    ? localHints
    : LEGACY_PLAN.map((h) => ({ path: h.path, key: AS_KEY[h.as] || h.path }));

  // Cookies include HttpOnly ones (chrome.cookies reads their real values); the
  // hinted names narrow the set, otherwise the whole jar goes as before.
  let cookies = [];
  try {
    cookies = await readCookies(url);
    if (hints && hints.cookies.length) {
      const wanted = new Set(hints.cookies.map((c) => c && c.name).filter(Boolean));
      const narrowed = cookies.filter((c) => wanted.has(c.name));
      // A whitelist that matches nothing means the hint is stale or wrong; the
      // full same-origin jar is strictly more useful than an empty capture.
      cookies = narrowed.length ? narrowed : cookies;
    }
  } catch {
    // A cookie read can fail on odd tab states; storage capture may still work.
  }

  let localStorage = {};
  try {
    localStorage = await readStorage(tabId, "local", localPlan);
  } catch {
    // Some pages forbid script injection; capture the cookies we already have.
  }
  let sessionStorage = {};
  if (sessionHints.length) {
    try {
      sessionStorage = await readStorage(tabId, "session", sessionHints);
    } catch {
      // sessionStorage is best-effort; the local results stand on their own.
    }
  }

  return callService("/api/extension/capture", {
    method: "POST",
    body: { origin: u.origin, cookies, localStorage, sessionStorage },
  });
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    try {
      switch (message && message.type) {
        case "STATUS":
          sendResponse({ ok: true, state: await getState() });
          return;
        case "SET_BASE": {
          const base = normalizeBase(message.baseUrl);
          if (!base) throw new Error("Service 地址无效：只允许 127.0.0.1 或 localhost");
          sendResponse({ ok: true, state: await setState({ baseUrl: base }) });
          return;
        }
        case "PING": {
          const base = normalizeBase(message.baseUrl || (await getState()).baseUrl);
          if (!base) throw new Error("Service 地址无效：只允许 127.0.0.1 或 localhost");
          const started = Date.now();
          const health = await callService("/api/health", { token: false, base });
          const granted = await chrome.permissions.contains({ origins: [originPattern(base)] });
          sendResponse({ ok: true, base, version: health.version, ms: Date.now() - started, granted });
          return;
        }
        case "PAIR":
          sendResponse({ ok: true, result: await pair(String(message.code || "").trim()) });
          return;
        case "CAPTURE":
          sendResponse({ ok: true, result: await capture({ tabId: message.tabId, url: message.url }) });
          return;
        case "REVOKE_LOCAL":
          sendResponse({ ok: true, state: await setState({ token: "" }) });
          return;
        default:
          sendResponse({ ok: false, error: "未知请求" });
      }
    } catch (err) {
      sendResponse({
        ok: false,
        error: (err && err.message) || String(err),
        code: err && err.code,
        status: err && err.status,
      });
    }
  })();
  return true; // keep the message channel open for the async reply
});
