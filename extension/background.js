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

/** Read localStorage from the active tab, narrowly and defensively. */
async function readLocalStorage(tabId) {
  const [{ result } = {}] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const out = {};
      const keys = ["auth_token", "refresh_token", "refreshToken", "userId", "user_id", "new_api_user"];
      try {
        for (const key of keys) {
          const value = window.localStorage.getItem(key);
          if (typeof value === "string" && value.length <= 8192) out[key] = value;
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
  const cookies = await readCookies(url);
  let localStorage = {};
  try {
    localStorage = await readLocalStorage(tabId);
  } catch {
    // Some pages forbid script injection; capture the cookies we already have.
  }
  return callService("/api/extension/capture", {
    method: "POST",
    body: { origin: u.origin, cookies, localStorage },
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
