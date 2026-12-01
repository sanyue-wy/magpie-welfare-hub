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
  if (!value) return "http://127.0.0.1:4391";
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(value) ? value : `http://${value}`);
  } catch {
    return "";
  }
  if (!isServiceUrl(url.href)) return "";
  return url.origin;
}

async function callService(path, options = {}) {
  const state = await getState();
  const base = normalizeBase(state.baseUrl);
  if (!base) throw new Error("Service 地址无效：只允许 127.0.0.1 或 localhost");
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
    throw new Error("连不上本地 Service，请确认 Magpie 公益站中心已打开");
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
  const granted = await chrome.permissions.contains({ origins: [`${u.origin}/*`] });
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
