"use strict";

/*
 * Welfare Hub page controller.
 *
 * Security notes:
 * - All markup is built with createElement + textContent; no markup-string or
 *   HTML-parsing APIs are used anywhere in this file.
 * - No inline styles or event handlers (Magpie CSP: script-src 'self',
 *   style-src 'self'). All presentation lives in app.css.
 * - API keys, cookies and tokens are never written to browser storage, URLs,
 *   console output or persistent DOM attributes. The only place a full key
 *   appears is a transient read-only input that is cleared on dialog close or
 *   after 60 seconds.
 */

(() => {
  // ---------------------------------------------------------------------------
  // Session bootstrap (preserves the nonce handshake expected by the Service)
  // ---------------------------------------------------------------------------
  const nonceMeta = document.querySelector('meta[name="welfare-nonce"]');
  const PAGE_NONCE =
    nonceMeta && nonceMeta.content && nonceMeta.content !== "__PLUGIN_NONCE__"
      ? nonceMeta.content
      : "";
  let API_TOKEN = "";

  // Every URL is relative to this page so magpie web path-prefix proxying works.
  const APP_BASE = new URL("./", location.href);
  function apiUrl(path) {
    return new URL(String(path).replace(/^\/+/, ""), APP_BASE);
  }

  async function openSession() {
    if (!PAGE_NONCE) throw new Error("页面 nonce 缺失，请刷新页面");
    let res;
    try {
      res = await fetch(apiUrl("api/session"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nonce: PAGE_NONCE }),
        credentials: "omit",
        redirect: "error",
      });
    } catch {
      throw serviceDown();
    }
    let data = {};
    try {
      data = await res.json();
    } catch {}
    if (!res.ok || !data.token) {
      const err = new Error((data && data.error && data.error.message) || `会话握手失败 HTTP ${res.status}`);
      err.status = res.status;
      err.code = data && data.error && data.error.code;
      throw err;
    }
    API_TOKEN = String(data.token);
  }

  function serviceDown(message) {
    const err = new Error(message || "本地 Service 暂时不可达，请稍后重试或刷新页面");
    err.code = "service_unreachable";
    err.status = 0;
    return err;
  }

  // ---------------------------------------------------------------------------
  // Connection state machine (no automatic reload)
  // ---------------------------------------------------------------------------
  // A restarted Service may be briefly unreachable, or it may reject our session
  // with 401. A page reload is the ONLY way to mint a fresh single-use nonce, so
  // we never reload on our own: we surface a connection state and let the user
  // decide (one click = one reload). Recovery re-sends idempotent GETs only; a
  // check-in or any other write is never replayed automatically.
  const CONN = {
    CONNECTING: "connecting",
    OK: "ok",
    RECONNECTING: "reconnecting",
    DISCONNECTED: "disconnected",
    FAILED: "failed",
  };
  const HEALTH_POLL_START_MS = 750;
  const HEALTH_POLL_CAP = 40;
  const HEALTH_POLL_MAX_MS = 5_000;
  // Best-effort marker so a user-initiated reload (exactly one reconnect click
  // = one attempt) is recognisable afterwards. Storage may be unavailable — a
  // real Magpie frame is opaque origin and throws SecurityError on
  // sessionStorage — and then we cannot prove a recent reload, so we treat it
  // as "no recent reload" and let enterReconnecting() fall through to the
  // BOUNDED health poll below. This cannot loop: the poll is a singleton, issues
  // GETs only, and is capped (HEALTH_POLL_CAP). The reload loop was already
  // eliminated by construction — the reconnect banner is the ONLY reload entry
  // point; no automatic call to reload exists anywhere else in this file.
  const RECOVERY_STAMP_KEY = "welfare-recover-at";
  const RECOVERY_RELOAD_GUARD_MS = 15_000;

  let connState = CONN.CONNECTING;
  let healthPoll = null; // { tries, timer } while polling /api/health

  function isAuthError(err) {
    return (
      !!err &&
      (err.status === 401 ||
        err.code === "unauthorized" ||
        err.code === "invalid_nonce" ||
        err.code === "session_expired")
    );
  }
  // Locked front-end error contract (contracts/api.md §3):
  //   status 0 / any 5xx without a local error.code         -> "unreachable"
  //   502 + upstream_unreachable|upstream_timeout|refresh_transient -> "upstream"
  //   409 + refresh_busy                                     -> "refresh_busy"
  // Everything else (incl. a 5xx that carries a local code) -> "other".
  // The pure classifier lives in capture-errors.js so it stays unit-tested;
  // this wrapper keeps a local fallback if that script failed to load.
  function apiErrorKind(err) {
    if (typeof globalThis.welfareApiErrorKind === "function") {
      return globalThis.welfareApiErrorKind(err && err.status, err && err.code);
    }
    const s = Number(err && err.status);
    const c = err && err.code ? String(err.code) : "";
    if (c === "service_unreachable" || s === 0 || (s >= 500 && !c)) return "unreachable";
    if (s === 502) return "upstream";
    if (s === 409 && c === "refresh_busy") return "refresh_busy";
    return "other";
  }
  function isUnreachable(err) {
    return apiErrorKind(err) === "unreachable";
  }

  // Strip any userinfo from a proxy value, keeping only `host:port`. Defense in
  // depth: even if a credential ever reached here, it never reaches the DOM.
  function proxyDisplay(value) {
    if (typeof globalThis.welfareProxyDisplay === "function") {
      return globalThis.welfareProxyDisplay(value);
    }
    return String(value == null ? "" : value).trim();
  }

  function firstString(obj, keys) {
    for (const key of keys) {
      const v = obj && obj[key];
      if (typeof v === "string" && v.trim()) return v.trim();
    }
    return "";
  }

  const UPSTREAM_LABEL = {
    upstream_unreachable: "上游站点不可达",
    upstream_timeout: "上游站点超时",
    refresh_transient: "刷新令牌暂时失败",
  };

  /**
   * Turn a failed site action into a per-card note, or null when the error is
   * not one of the two upstream kinds (then the default toast handles it).
   * Detail keys are read tolerantly; every value is reduced to a credential-free
   * form and the raw upstream status is shown as-is.
   */
  function siteErrorFrom(err) {
    const kind = apiErrorKind(err);
    if (kind === "refresh_busy") {
      return { kind, code: "refresh_busy", title: "刷新进行中，请稍后重试。" };
    }
    if (kind !== "upstream") return null;
    const d = (err && err.detail) || {};
    const host = firstString(d, ["host", "targetHost", "hostname"]);
    const rawStatus = d.status != null ? d.status : d.upstreamStatus;
    const status = Number(rawStatus);
    const viaProxy = proxyDisplay(firstString(d, ["viaProxy", "proxyHostPort", "proxy", "proxyUrl"]));
    const parts = [UPSTREAM_LABEL[err && err.code] || "上游请求失败"];
    if (host) parts.push(`目标主机 ${host}`);
    if (Number.isFinite(status)) parts.push(`上游状态码 ${status}`);
    parts.push(viaProxy ? `走代理 ${viaProxy}` : "本次直连");
    return { kind, code: err && err.code, title: parts.join(" · ") };
  }

  function siteActionError(id) {
    return (err) => {
      const info = siteErrorFrom(err);
      if (!info) return false; // not ours: let runAction show the default toast
      state.siteErrors[id] = info;
      renderSites();
      return true; // shown on the card; no duplicate toast
    };
  }

  function recentlyReloaded() {
    try {
      const at = Number(sessionStorage.getItem(RECOVERY_STAMP_KEY) || 0);
      return Number.isFinite(at) && at > 0 && Date.now() - at < RECOVERY_RELOAD_GUARD_MS;
    } catch {
      // Storage unreadable (opaque frame): we cannot prove a recent reload, so
      // don't block recovery — hand it to the bounded singleton poll below,
      // which is what actually guarantees no loop.
      return false;
    }
  }
  function markRecoveryIntent() {
    try {
      sessionStorage.setItem(RECOVERY_STAMP_KEY, String(Date.now()));
    } catch {
      /* in-memory state still prevents loops */
    }
  }

  function setConnState(next) {
    connState = next;
    if (next === CONN.OK) setConn("已连接", "ok");
    else if (next === CONN.RECONNECTING) setConn("服务重连中…", "pending");
    else if (next === CONN.DISCONNECTED) setConn("会话已断开", "bad");
    else if (next === CONN.FAILED) setConn("连接失败", "bad");
    else setConn("连接中…", "pending");
    if (next === CONN.DISCONNECTED) showSessionBanner("disconnected");
    else if (next === CONN.FAILED) showSessionBanner("failed");
    else hideSessionBanner();
  }

  function showSessionBanner(kind) {
    const banner = el("session-banner");
    if (!banner) return;
    setText("session-banner-text", kind === "failed" ? "无法连接本地服务，点击重试" : "会话已断开，点击重新连接");
    const btn = el("session-reconnect");
    if (btn) btn.textContent = kind === "failed" ? "重试" : "重新连接";
    banner.hidden = false;
  }
  function hideSessionBanner() {
    const banner = el("session-banner");
    if (banner) banner.hidden = true;
  }

  function enterReconnecting() {
    if (connState === CONN.DISCONNECTED) return; // never downgrade a hard disconnect
    if (connState === CONN.RECONNECTING) return;
    if (recentlyReloaded()) {
      // The user just reloaded (one reconnect click = one attempt) and it still
      // fails: surface that instead of spinning silently.
      stopHealthPoll();
      setConnState(CONN.FAILED);
      return;
    }
    setConnState(CONN.RECONNECTING);
    startHealthPoll();
  }
  function enterDisconnected() {
    if (connState === CONN.DISCONNECTED) return;
    stopHealthPoll();
    setConnState(CONN.DISCONNECTED);
  }
  function enterFailed() {
    stopHealthPoll();
    setConnState(CONN.FAILED);
  }

  function stopHealthPoll() {
    if (!healthPoll) return;
    if (healthPoll.timer) clearTimeout(healthPoll.timer);
    healthPoll = null;
  }

  function startHealthPoll() {
    if (healthPoll) return; // singleton: the in-memory anti-loop guard
    healthPoll = { tries: 0, timer: 0 };
    function scheduleNext() {
      if (!healthPoll) return;
      if (healthPoll.tries >= HEALTH_POLL_CAP) {
        enterFailed();
        return;
      }
      const delay = Math.min(HEALTH_POLL_START_MS * Math.pow(1.5, healthPoll.tries - 1), HEALTH_POLL_MAX_MS);
      healthPoll.timer = setTimeout(tick, delay);
    }
    async function tick() {
      if (!healthPoll) return;
      healthPoll.tries += 1;
      let up = false;
      try {
        const res = await fetch(apiUrl("api/health"), {
          credentials: "omit",
          redirect: "error",
          cache: "no-store",
        });
        if (res.ok) {
          const data = await res.json().catch(() => null);
          up = !!(data && data.ok);
        }
      } catch {}
      if (!healthPoll) return;
      if (up) {
        const verdict = await attemptRecovery();
        if (!healthPoll) return; // a terminal state already stopped us
        if (verdict === "down") scheduleNext();
        else stopHealthPoll();
        return;
      }
      scheduleNext();
    }
    healthPoll.timer = setTimeout(tick, HEALTH_POLL_START_MS);
  }

  // Re-send only idempotent GETs once the Service answers again. Writes are
  // never replayed. Returns "ok" | "auth" | "down".
  async function attemptRecovery() {
    try {
      if (!API_TOKEN) await openSession();
      await runActiveIdempotentLoads();
      if (connState === CONN.OK) return "ok";
      if (connState === CONN.DISCONNECTED) return "auth";
      return "down";
    } catch (err) {
      return isAuthError(err) ? "auth" : "down";
    }
  }

  async function runActiveIdempotentLoads() {
    // refreshAll (站点列表 / 概览) is the authoritative idempotent GET and also
    // settles the connection state; run it first.
    await refreshAll(true);
    if (connState === CONN.DISCONNECTED || connState === CONN.RECONNECTING) return;
    // Re-run the loaders of whichever panel is on screen. Per-site balance /
    // token GETs are user-triggered and are deliberately NOT auto-drained here,
    // to avoid a thundering herd (and they are never writes).
    const settingsPanel = el("panel-settings");
    if (settingsPanel && !settingsPanel.hidden) await loadSettings(true);
    const logsPanel = el("panel-logs");
    if (logsPanel && !logsPanel.hidden) await loadLogs();
  }

  // ---- Dirty-state detection (used to confirm before a user-initiated reload)
  const DIRTY_DIALOGS = ["add-dialog", "edit-dialog", "token-dialog", "cred-dialog"];
  const DIRTY_FREE_INPUTS = ["remote-token", "proxy-auth"];

  function captureFormSnapshot(rootId) {
    const root = el(rootId);
    const snap = {};
    if (!root) return snap;
    for (const n of root.querySelectorAll("input, select, textarea")) {
      if (!n.id) continue;
      snap[n.id] = n.type === "checkbox" ? String(!!n.checked) : String(n.value == null ? "" : n.value);
    }
    return snap;
  }
  function formSnapshotChanged(snap) {
    if (!snap) return false;
    for (const id of Object.keys(snap)) {
      const n = el(id);
      if (!n) continue;
      const cur = n.type === "checkbox" ? String(!!n.checked) : String(n.value == null ? "" : n.value);
      if (cur !== snap[id]) return true;
    }
    return false;
  }
  function hasDirtyState() {
    // Any open entry popup: per contract a reload while one is open must confirm.
    for (const id of DIRTY_DIALOGS) {
      const d = el(id);
      if (d && d.open) return true;
    }
    // Free-standing entry fields outside any popup.
    for (const id of DIRTY_FREE_INPUTS) {
      const n = el(id);
      if (n && String(n.value == null ? "" : n.value).trim() !== "") return true;
    }
    // Settings edited but not yet saved.
    return formSnapshotChanged(state.settingsSnapshot);
  }

  // The ONLY place a reload may happen: a user click on the reconnect banner.
  async function onReconnectClick() {
    if (hasDirtyState()) {
      const ok = await askConfirm(
        "当前有未保存的输入或打开的弹窗，重新连接会刷新页面并可能丢失这些内容。确定继续？",
        "重新连接",
      );
      if (!ok) return;
    }
    markRecoveryIntent();
    location.reload();
  }

  async function requestOnce(path, opts) {
    const url = apiUrl(path);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }
    const headers = { "X-Plugin-Token": API_TOKEN };
    let body;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    let res;
    try {
      res = await fetch(url, {
        method: opts.method || "GET",
        headers,
        body,
        credentials: "omit",
        redirect: "error",
      });
    } catch {
      // A restarting Service refuses the connection; the browser only reports
      // `Failed to fetch`, which says nothing actionable to the user.
      throw serviceDown();
    }
    let data = {};
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) {
      const message = (data && data.error && data.error.message) || `HTTP ${res.status}`;
      const err = new Error(message);
      err.status = res.status;
      err.code = data && data.error && data.error.code;
      err.detail = data && data.error && data.error.detail;
      throw err;
    }
    return data;
  }

  async function api(path, opts = {}) {
    if (!API_TOKEN) {
      try {
        await openSession();
      } catch (err) {
        // A spent/unknown nonce (Service restarted) or a refused connection:
        // classify for the connection state machine. Never reload here.
        if (isAuthError(err)) enterDisconnected();
        else enterReconnecting();
        throw err;
      }
    }
    const method = (opts.method || "GET").toUpperCase();
    // A host-driven Service restart usually lasts a second or two. Retry only
    // idempotent GETs, so a capture or a check-in is never run twice.
    const attempts = method === "GET" ? 3 : 1;
    let lastErr;
    for (let i = 0; i < attempts; i += 1) {
      try {
        return await requestOnce(path, opts);
      } catch (err) {
        lastErr = err;
        if (err && err.code === "service_unreachable" && i < attempts - 1) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          continue;
        }
        break;
      }
    }
    if (lastErr && lastErr.status === 401) {
      // The session is gone (or the nonce was spent). Only a user-initiated
      // reload can mint a fresh nonce, so show the banner and stop.
      enterDisconnected();
      const err = new Error("会话已断开，请点击顶部「重新连接」");
      err.code = "session_expired";
      err.status = 401;
      throw err;
    }
    if (lastErr && lastErr.code === "service_unreachable") enterReconnecting();
    throw lastErr;
  }

  // ---------------------------------------------------------------------------
  // State + tiny DOM helpers
  // ---------------------------------------------------------------------------
  const state = {
    overview: null,
    sites: [],
    counts: null,
    warnings: [],
    recentLogs: [],
    providerIds: new Set(),
    siteQuickFilter: "all",
    logs: [],
    logsLoaded: false,
    settingsLoaded: false,
    settings: null,
    hasRemoteToken: false,
    clearRemoteToken: false,
    hasProxyAuth: false,
    clearProxyAuth: false,
    drafts: [],
    // Per-site transient error notes (upstream / refresh_busy), keyed by site id.
    siteErrors: {},
    editId: "",
    editHasProxyAuth: false,
    editClearProxyAuth: false,
    settingsSnapshot: null,
  };

  const wizard = {
    discovery: null,
    draft: null,
    desired: { mode: "manual_link", deploy: "local_only" },
    finalSaved: false,
    credPanel: null,
  };

  const ID_RE = /^[a-z0-9][a-z0-9_-]{1,31}$/;
  const TOKEN_CLEARS = [];

  const el = (id) => document.getElementById(id);

  function h(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "class") node.className = v;
        else if (k === "text") node.textContent = String(v);
        else if (k === "on" && typeof v === "object") {
          for (const [ev, fn] of Object.entries(v)) if (typeof fn === "function") node.addEventListener(ev, fn);
        } else if (k === "dataset") Object.assign(node.dataset, v);
        else if (k === "value") node.value = String(v);
        else if (k === "checked") node.checked = !!v;
        else if (k === "disabled") node.disabled = !!v;
        else if (k === "hidden") node.hidden = !!v;
        else node.setAttribute(k, String(v));
      }
    }
    appendChildren(node, children);
    return node;
  }

  function appendChildren(node, children) {
    for (const c of children.flat(Infinity)) {
      if (c === undefined || c === null || c === false) continue;
      node.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
  }

  function setText(id, text) {
    const node = el(id);
    if (node) node.textContent = String(text == null ? "" : text);
  }

  function setVal(id, value) {
    const node = el(id);
    if (!node) return;
    node.value = value == null ? "" : String(value);
  }

  function val(id) {
    const node = el(id);
    return node ? String(node.value == null ? "" : node.value) : "";
  }

  function num(value, fallback) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function badge(text, cls) {
    return h("span", { class: "badge " + (cls || "muted"), text: String(text) });
  }

  // ---------------------------------------------------------------------------
  // Formatting + labels
  // ---------------------------------------------------------------------------
  const AUTH_LABELS = {
    ok: "凭据正常",
    unauthenticated: "未登录",
    needs_relogin: "需重新登录",
    apikey_invalid: "Key 失效",
  };
  const MODE_LABELS = {
    http_auto: "HTTP 自动",
    browser_assist: "浏览器辅助",
    manual_link: "手动链接",
    none: "不签到",
  };
  const DEPLOY_LABELS = {
    local_only: "仅本地",
    remote_only: "仅远端",
    both: "本地+远端",
  };
  const TODAY_LABELS = { ok: "已签到", manual: "已打卡", fail: "失败", none: "未签到" };

  /**
   * Bearer-token expiry hint. The Service sends `token` only for Bearer-JWT
   * sites; New-API cards are unchanged.
   *
   * `shortLived` means the token was *issued* for under a day, which is a
   * property of the site, not a failure — so it is a warning, and only when
   * nothing can refresh it. A long-lived token in its last day is
   * `expiringSoon`: a quiet relogin nudge, never a red state.
   */
  function tokenNote(token) {
    if (!token) return null;
    if (token.expired) {
      return {
        cls: "tone-bad-text",
        text: token.refreshable
          ? "站点令牌已过期；下次调用会先尝试刷新，失败则需重新登录。"
          : "站点令牌已过期，请重新登录或粘贴新的 cURL。",
      };
    }
    if (token.shortLived) {
      if (token.refreshable) {
        return {
          cls: "muted",
          text: "自动续期已就绪：该站令牌有效期不足 24 小时，调用前会自动刷新，无需处理。",
        };
      }
      const when = token.expiresAt ? formatDateTime(token.expiresAt) : "不足 24 小时";
      return {
        cls: "tone-warn-text",
        text: `该站令牌有效期较短（${when} 到期）；用伴侣扩展采集一次即可开启自动续期。`,
      };
    }
    if (token.expiringSoon) {
      const when = token.expiresAt ? formatDateTime(token.expiresAt) : "不足 24 小时";
      return {
        cls: "tone-warn-text",
        text: token.refreshable
          ? `令牌 ${when} 到期，调用前会自动刷新。`
          : `令牌 ${when} 到期；到期后需重新登录或粘贴新的 cURL。`,
      };
    }
    if (token.expiresAt) {
      const extra = token.refreshable ? "（可自动刷新）" : "";
      return { cls: "muted", text: `令牌 ${formatDateTime(token.expiresAt)} 到期${extra}` };
    }
    return null;
  }

  function formatDateTime(iso) {
    const d = new Date(String(iso));
    if (Number.isNaN(d.getTime())) return String(iso);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function labelAuth(s) {
    return AUTH_LABELS[s] || "未知状态";
  }
  function authClass(s) {
    if (s === "ok") return "ok";
    if (s === "unauthenticated") return "warn";
    if (s === "needs_relogin" || s === "apikey_invalid") return "bad";
    return "muted";
  }
  function labelMode(s) {
    return MODE_LABELS[s] || String(s || "未知");
  }
  function labelDeploy(s) {
    return DEPLOY_LABELS[s] || String(s || "未知");
  }
  function labelToday(s) {
    return TODAY_LABELS[s] || "未签到";
  }
  function todayClass(s) {
    if (s === "ok") return "ok";
    if (s === "manual") return "info";
    if (s === "fail") return "bad";
    return "muted";
  }

  function formatNumber(n) {
    if (!Number.isFinite(n)) return "—";
    try {
      return Number(n).toLocaleString("zh-CN");
    } catch {
      return String(n);
    }
  }
  function formatUsd(n) {
    if (!Number.isFinite(n)) return "—";
    const abs = Math.abs(n);
    const digits = abs >= 100 ? 1 : abs >= 1 ? 2 : 4;
    return "$" + n.toFixed(digits);
  }
  function formatSignedUsd(n) {
    if (!Number.isFinite(n)) return "—";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return sign + formatUsd(Math.abs(n));
  }

  function utc8Today() {
    const d = new Date(Date.now() + 8 * 3600 * 1000);
    return d.toISOString().slice(0, 10);
  }
  function renderDate() {
    const iso = (state.overview && state.overview.today) || utc8Today();
    const weekday = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    let wk = "";
    const t = Date.parse(iso + "T00:00:00Z");
    if (Number.isFinite(t)) wk = weekday[new Date(t).getUTCDay()];
    const node = el("today-label");
    if (node) {
      node.textContent = `UTC+8 ${iso} ${wk}`.trim();
      node.setAttribute("datetime", iso);
    }
  }
  function formatTs(ts) {
    const t = Date.parse(ts);
    if (!Number.isFinite(t)) return String(ts || "");
    const d = new Date(t + 8 * 3600 * 1000);
    return d.toISOString().slice(5, 19).replace("T", " ");
  }

  // ---------------------------------------------------------------------------
  // Theme (host-supplied ?theme= wins on load; no persistence)
  // ---------------------------------------------------------------------------
  function resolveInitialTheme() {
    const fromUrl = new URLSearchParams(location.search).get("theme");
    if (fromUrl === "dark" || fromUrl === "light") return fromUrl;
    try {
      if (matchMedia("(prefers-color-scheme: dark)").matches) return "dark";
    } catch {}
    return "light";
  }
  let currentTheme = resolveInitialTheme();
  function applyTheme(theme) {
    currentTheme = theme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = currentTheme;
    const btn = el("theme-toggle");
    if (btn) {
      btn.setAttribute("aria-label", currentTheme === "dark" ? "切换到浅色主题" : "切换到深色主题");
      btn.textContent = currentTheme === "dark" ? "☀" : "◐";
    }
  }

  // ---------------------------------------------------------------------------
  // Status + toast
  // ---------------------------------------------------------------------------
  function setConn(text, kind) {
    const node = el("conn");
    if (!node) return;
    node.textContent = text;
    node.className = "conn conn-" + (kind || "pending");
  }

  let toastTimer = 0;
  function toast(message, bad) {
    const box = el("toast");
    if (!box) return;
    box.textContent = String(message == null ? "" : message);
    box.classList.toggle("is-bad", !!bad);
    box.classList.add("is-visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove("is-visible"), bad ? 6500 : 3800);
  }

  async function runAction(btn, fn, onError) {
    if (btn && btn.dataset && btn.dataset.busy === "1") return;
    const wasDisabled = btn ? btn.disabled : false;
    if (btn) {
      btn.dataset.busy = "1";
      btn.disabled = true;
      btn.classList.add("is-busy");
      btn.setAttribute("aria-busy", "true");
    }
    try {
      await fn();
    } catch (err) {
      // Let the caller restore its own status line first; otherwise a failed
      // action leaves the panel stuck on "正在读取…" forever.
      let handled = false;
      if (typeof onError === "function") {
        try {
          handled = onError(err) !== false;
        } catch {
          handled = false;
        }
      }
      // An auth failure already surfaced the reconnect banner; don't stack a
      // second toast on top of it. The banner carries the one instruction.
      if (!handled && !isAuthError(err)) toast((err && err.message) || "操作失败", true);
    } finally {
      if (btn) {
        delete btn.dataset.busy;
        btn.disabled = wasDisabled;
        btn.classList.remove("is-busy");
        btn.removeAttribute("aria-busy");
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Dialogs
  // ---------------------------------------------------------------------------
  function openDialog(id) {
    const d = el(id);
    if (!d) return;
    if (!d.open) {
      try {
        d.showModal();
      } catch {
        d.setAttribute("open", "");
      }
    }
  }
  function closeDialog(id) {
    const d = el(id);
    if (!d) return;
    if (d.open) d.close();
    else d.removeAttribute("open");
  }
  function clearTransientKeys() {
    for (const fn of TOKEN_CLEARS) {
      try {
        fn();
      } catch {}
    }
    TOKEN_CLEARS.length = 0;
  }

  /**
   * Promise-based confirmation using the page's own <dialog>. Inside the
   * Magpie desktop webview turns the native confirm() into a no-op that
   * returns false, so every destructive action used to be silently cancelled.
   */
  function askConfirm(message, okText) {
    return new Promise((resolve) => {
      const dlg = el("confirm-dialog");
      const ok = el("confirm-ok");
      if (!dlg || !ok) {
        resolve(false);
        return;
      }
      setText("confirm-message", message || "");
      ok.textContent = okText || "确认";
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        ok.removeEventListener("click", onOk);
        dlg.removeEventListener("close", onClose);
        closeDialog("confirm-dialog");
        resolve(value);
      };
      const onOk = () => finish(true);
      const onClose = () => finish(false);
      ok.addEventListener("click", onOk);
      dlg.addEventListener("close", onClose);
      openDialog("confirm-dialog");
    });
  }

  // ---------------------------------------------------------------------------
  // Overview rendering
  // ---------------------------------------------------------------------------
  const COUNT_DEFS = [
    ["sites", "总站点", "", "all"],
    ["checkedToday", "今日完成", "ok", "done"],
    ["attention", "需要处理", "warn", "attention"],
    ["remoteEligible", "可远端同步", "info", "remote"],
  ];

  function siteIsDone(site) {
    const status = site && site.checkin && site.checkin.status;
    return status === "ok" || status === "manual";
  }

  function siteNeedsAttention(site) {
    return Boolean(
      site && (
        site.adapterMissing ||
        site.authState === "needs_relogin" ||
        site.authState === "apikey_invalid" ||
        (site.checkin && site.checkin.status === "fail")
      ),
    );
  }

  function countValue(key, counts, sites) {
    if (key === "attention") return sites.filter(siteNeedsAttention).length;
    if (key === "sites" && !Number.isFinite(counts.sites)) return sites.length;
    if (key === "checkedToday" && !Number.isFinite(counts.checkedToday)) return sites.filter(siteIsDone).length;
    if (key === "remoteEligible" && !Number.isFinite(counts.remoteEligible)) {
      return sites.filter((site) => site && site.remoteEligible).length;
    }
    return Number.isFinite(counts[key]) ? counts[key] : 0;
  }

  function renderCounts() {
    const box = el("counts");
    if (!box) return;
    const counts = state.counts || {};
    const sites = Array.isArray(state.sites) ? state.sites : [];
    box.replaceChildren();
    for (const [key, label, tone, filter] of COUNT_DEFS) {
      const value = countValue(key, counts, sites);
      const active = state.siteQuickFilter === filter;
      const tile = h("button", {
        class: "count" + (tone ? " tone-" + tone : "") + (active ? " is-active" : ""),
        type: "button",
        "aria-pressed": active ? "true" : "false",
        "aria-label": `${label}，${formatNumber(value)}，点击筛选站点`,
      });
      tile.append(
        h("span", { class: "count-value", text: formatNumber(value) }),
        h("span", { class: "count-label", text: label }),
      );
      tile.addEventListener("click", () => {
        state.siteQuickFilter = state.siteQuickFilter === filter && filter !== "all" ? "all" : filter;
        const status = el("site-status-filter");
        if (status) status.value = "";
        renderCounts();
        renderSites();
      });
      box.append(tile);
    }
  }

  function renderWarnings() {
    const box = el("warnings");
    if (!box) return;
    const list = Array.isArray(state.warnings) ? state.warnings : [];
    if (!list.length) {
      box.hidden = true;
      box.replaceChildren();
      return;
    }
    box.hidden = false;
    box.replaceChildren(
      h("p", { class: "warnings-title", text: "需要注意" }),
      h("ul", { class: "warnings-list" }, list.map((w) => h("li", { text: String(w) }))),
    );
  }

  // ---------------------------------------------------------------------------
  // Commands
  // ---------------------------------------------------------------------------
  function siteEnc(id) {
    return encodeURIComponent(String(id));
  }

  async function doDryRun(id) {
    const data = await api(`api/sites/${siteEnc(id)}/checkin`, { method: "POST", body: { dryRun: true } });
    const r = (data && data.result) || {};
    toast(r.ok ? `预检通过：${r.message || r.status || "ok"}` : `预检未通过：${r.message || r.status || "失败"}`, !r.ok);
    await refreshAll(true);
  }

  async function doHttpCheckin(id) {
    const data = await api(`api/sites/${siteEnc(id)}/checkin`, { method: "POST", body: { dryRun: false } });
    const r = (data && data.result) || {};
    toast(r.ok ? `签到成功：${r.message || r.status || "ok"}` : `签到失败：${r.message || r.status || "失败"}`, !r.ok);
    await refreshAll(true);
  }

  async function doAssist(id) {
    const data = await api(`api/sites/${siteEnc(id)}/checkin/assist`, { method: "POST" });
    const launch = (data && data.launch) || {};
    toast(launch.attached ? "已打开签到页（调试已附加），完成后点「签完刷新」" : "已打开签到页，完成后点「签完刷新」");
  }

  async function doConfirm(id) {
    const data = await api(`api/sites/${siteEnc(id)}/checkin/confirm`, { method: "POST", body: {} });
    const r = (data && data.result) || {};
    toast(r.ok ? `已确认签到：${r.message || r.status || "ok"}` : `确认失败：${r.message || r.status || "失败"}`, !r.ok);
    await refreshAll(true);
  }

  async function doManual(id) {
    const data = await api(`api/sites/${siteEnc(id)}/manual-checkin`, { method: "POST", body: {} });
    const r = (data && data.result) || {};
    toast(r.ok ? `已记录人工打卡：${r.message || r.status || "manual"}` : `打卡失败：${r.message || r.status || "失败"}`, !r.ok);
    await refreshAll(true);
  }

  async function doBalance(id) {
    const data = await api(`api/sites/${siteEnc(id)}/balance`);
    const b = (data && data.balance) || {};
    toast(b.ok ? `余额 ${formatUsd(b.remainingUsd)} · 今日 ${formatSignedUsd(b.todayChangeUsd)}` : `余额读取失败：${b.error || "未知错误"}`, !b.ok);
    await refreshAll(true);
  }

  async function doModels(id) {
    const data = await api(`api/sites/${siteEnc(id)}/models`, { method: "POST" });
    const r = (data && data.result) || {};
    toast(r.ok ? `已拉取 ${Array.isArray(r.models) ? r.models.length : 0} 个模型` : `模型目录失败：${r.message || r.status || "未知"}`, !r.ok);
    await refreshAll(true);
  }

  async function doOpen(id, target) {
    await api(`api/sites/${siteEnc(id)}/open`, { method: "POST", body: { target } });
    toast(target === "checkin" ? "已在本机浏览器打开签到页" : "已在本机浏览器打开站点");
  }

  async function doMagpieAdd(id) {
    await api(`api/magpie/sites/${siteEnc(id)}/add`, { method: "POST" });
    toast("已加入本机 Magpie Provider");
    await refreshAll(true);
  }

  async function doMagpieRemove(id) {
    await api(`api/magpie/sites/${siteEnc(id)}`, { method: "DELETE" });
    toast("已从本机 Magpie 移除");
    await refreshAll(true);
  }

  async function doRemoteSync(id) {
    const data = await api(`api/remote/sync/${siteEnc(id)}`, { method: "POST" });
    const r = (data && data.result) || {};
    toast(r.message || (r.ok ? "远端同步成功" : "远端同步失败"), !r.ok);
    await refreshAll(true);
  }

  async function doRemoteRemove(id) {
    const data = await api(`api/remote/sites/${siteEnc(id)}`, { method: "DELETE" });
    const r = (data && data.result) || {};
    toast(r.message || (r.ok ? "远端移除成功" : "远端移除失败"), !r.ok);
    await refreshAll(true);
  }

  async function doDelete(id) {
    const ok = await askConfirm(
      `删除站点 ${id}？将同时删除本地凭据与签到记录，且无法撤销。`,
      "删除站点",
    );
    if (!ok) return false;
    await api(`api/sites/${siteEnc(id)}`, { method: "DELETE" });
    toast("站点已删除");
    closeDialog("edit-dialog");
    await refreshAll(true);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Site cards
  // ---------------------------------------------------------------------------
  function actionButton(label, variant, fn, opts = {}) {
    const b = h("button", { class: "btn btn-sm " + (variant || "ghost"), type: "button", text: label });
    if (opts.title) b.title = opts.title;
    if (opts.disabled) b.disabled = true;
    b.addEventListener("click", async () => {
      if (opts.confirm && !(await askConfirm(opts.confirm))) return;
      // A fresh attempt supersedes the card's previous error note.
      if (opts.siteId && state.siteErrors) delete state.siteErrors[opts.siteId];
      runAction(b, fn, opts.onError);
    });
    return b;
  }

  function metric(label, value, tone, title) {
    const node = h(
      "div",
      { class: "metric" },
      h("span", { class: "metric-label", text: label }),
      h("strong", { class: "metric-value" + (tone ? " tone-" + tone : ""), text: value }),
    );
    if (title) node.title = title;
    return node;
  }

  function primaryActions(site) {
    const id = String(site.id || "");
    const mode = Object.prototype.hasOwnProperty.call(MODE_LABELS, site.checkinMode)
      ? site.checkinMode
      : "manual_link";
    // Every button on the card clears this site's stale error note and routes an
    // upstream/refresh_busy failure to the card instead of a generic toast.
    const actOpts = { siteId: id, onError: siteActionError(id) };
    if (mode === "http_auto") {
      return [
        actionButton("预检", "ghost", () => doDryRun(id), actOpts),
        actionButton("签到", "primary", () => doHttpCheckin(id), {
          ...actOpts,
          confirm: `确认为「${site.name || id}」执行 HTTP 自动签到？`,
        }),
        actionButton("刷新余额", "ghost", () => doBalance(id), actOpts),
      ];
    }
    if (mode === "browser_assist") {
      return [
        actionButton("打开签到页", "primary", () => doAssist(id), actOpts),
        actionButton("签完刷新", "ghost", () => doConfirm(id), actOpts),
        actionButton("刷新余额", "ghost", () => doBalance(id), actOpts),
      ];
    }
    if (mode === "manual_link") {
      return [
        actionButton("打开签到页", "primary", () => doOpen(id, "checkin"), actOpts),
        actionButton("人工打卡", "ghost", () => doManual(id), actOpts),
        actionButton("刷新余额", "ghost", () => doBalance(id), actOpts),
      ];
    }
    return [actionButton("刷新余额", "ghost", () => doBalance(id), actOpts)];
  }

  function moreActions(site) {
    const id = String(site.id || "");
    const mode = Object.prototype.hasOwnProperty.call(MODE_LABELS, site.checkinMode)
      ? site.checkinMode
      : "manual_link";
    const actOpts = { siteId: id, onError: siteActionError(id) };
    const out = [
      actionButton("令牌", "ghost", () => openTokenDialog(id)),
      actionButton("模型目录", "ghost", () => doModels(id), actOpts),
      actionButton("凭据", "ghost", () => openCredDialog(id)),
      actionButton("打开站点", "ghost", () => doOpen(id, "site")),
    ];
    if (mode === "browser_assist") {
      out.push(
        actionButton("外部打开签到页", "ghost", () => doOpen(id, "checkin"), {
          ...actOpts,
          title: "用系统浏览器打开签到页",
        }),
      );
      out.push(actionButton("人工打卡", "ghost", () => doManual(id), { ...actOpts, title: "浏览器辅助失败时的兜底" }));
    }
    if (state.providerIds.has(id)) {
      out.push(actionButton("移出 Magpie", "ghost", () => doMagpieRemove(id), actOpts));
    } else {
      out.push(actionButton("加入 Magpie", "ghost", () => doMagpieAdd(id), actOpts));
    }
    out.push(
      actionButton(
        "同步远端",
        "ghost",
        () => doRemoteSync(id),
        site.remoteEligible
          ? actOpts
          : { ...actOpts, disabled: true, title: "需要 API Key、可用模型目录与余额" },
      ),
    );
    out.push(actionButton("移除远端", "ghost", () => doRemoteRemove(id), actOpts));
    out.push(actionButton("编辑", "ghost", () => openEditDialog(id)));
    out.push(actionButton("删除", "danger", () => doDelete(id)));
    return out;
  }

  /** The card's transient error note (upstream / refresh_busy), dismissable. */
  function siteErrorBlock(id, info) {
    const box = h("div", { class: "site-error site-error-" + info.kind, role: "alert" });
    box.append(h("p", { class: "site-error-title", text: info.title }));
    const clear = h("button", { class: "btn btn-sm ghost", type: "button", text: "清除提示" });
    clear.addEventListener("click", () => {
      delete state.siteErrors[id];
      renderSites();
    });
    box.append(clear);
    return box;
  }

  function siteCard(site) {
    const id = String(site.id || "");
    const mode = Object.prototype.hasOwnProperty.call(MODE_LABELS, site.checkinMode)
      ? site.checkinMode
      : "manual_link";
    const card = h("article", { class: "site-card mode-" + mode });

    const badges = h(
      "div",
      { class: "badges" },
      badge(labelAuth(site.authState), authClass(site.authState)),
      badge(labelMode(mode), mode === "http_auto" || mode === "browser_assist" ? "info" : "muted"),
      badge(labelDeploy(site.deployTarget), site.deployTarget === "local_only" ? "muted" : "info"),
    );
    if (site.remoteEligible) badges.append(badge("可同步远端", "ok"));
    if (state.providerIds.has(id)) badges.append(badge("本机 Magpie", "ok"));
    if (site.adapterMissing) badges.append(badge("适配器已移除", "bad"));
    // Two-level verification (contracts/api.md): balance and check-in are shown
    // separately so a site whose check-in flow is still pending is not mistaken
    // for an unverified balance.
    const verify = site.verify || {};
    if (verify.balance) {
      const okBal = verify.balance === "verified";
      badges.append(badge(okBal ? "余额已验证" : "余额待验证", okBal ? "ok" : "muted"));
    }
    if (verify.checkin) {
      const okChk = verify.checkin === "verified";
      badges.append(badge(okChk ? "签到已验证" : "签到待验证", okChk ? "ok" : "warn"));
    }

    card.append(
      h(
        "div",
        { class: "site-head" },
        h(
          "div",
          { class: "site-title" },
          h("h3", { text: String(site.name || id) }),
          h("code", { class: "site-id", text: id }),
        ),
        badges,
      ),
      h("p", { class: "site-origin", text: String(site.origin || "") }),
    );

    const checkin = site.checkin || null;
    const bal = site.balance || null;
    const cat = site.catalog || null;
    card.append(
      h(
        "div",
        { class: "metrics" },
        metric("今日签到", labelToday(checkin && checkin.status), todayClass(checkin && checkin.status)),
        metric("连续", checkin && Number.isFinite(checkin.streak) ? `${checkin.streak} 天` : "—"),
        metric("余额", bal && Number.isFinite(bal.remainingUsd) ? formatUsd(bal.remainingUsd) : "—"),
        metric(
          "今日变化",
          bal && Number.isFinite(bal.todayChangeUsd) ? formatSignedUsd(bal.todayChangeUsd) : "—",
          bal && bal.todayChangeUsd > 0 ? "ok" : "",
        ),
        metric(
          "模型目录",
          cat && cat.fetchedAt
            ? cat.ok
              ? `${Array.isArray(cat.models) ? cat.models.length : 0} 个`
              : "异常"
            : "未拉取",
          cat && cat.fetchedAt ? (cat.ok ? "ok" : "bad") : "muted",
        ),
      ),
    );

    const siteErr = state.siteErrors && state.siteErrors[id];
    if (siteErr) card.append(siteErrorBlock(id, siteErr));

    if (site.adapterMissing) {
      // Fail-closed: the Service returns adapter_missing for balance/catalog,
      // so show one clear reason instead of repeating the same raw error twice.
      const suffix = site.adapterId ? `（原适配器：${site.adapterId}）` : "";
      card.append(
        h("p", {
          class: "site-note tone-bad-text",
          text: "该站点的适配器已被移除，余额 / 签到 / 模型目录暂不可用；可删除站点以清除其凭据。" + suffix,
        }),
      );
    } else {
      if (cat && !cat.ok && cat.lastError) {
        card.append(h("p", { class: "site-note tone-bad-text", text: `目录：${cat.lastError}` }));
      }
      if (bal && bal.error) {
        card.append(h("p", { class: "site-note tone-bad-text", text: `余额：${bal.error}` }));
      }
    }
    const tokenLine = tokenNote(site.token);
    if (tokenLine) {
      card.append(h("p", { class: "site-note " + tokenLine.cls, text: tokenLine.text }));
    }

    if (site.adapterMissing) {
      // Only deletion: every other action would fail-closed with adapter_missing.
      card.append(
        h(
          "div",
          { class: "actions actions-primary" },
          actionButton("删除站点并清除其凭据", "danger", () => doDelete(id)),
        ),
      );
    } else {
      card.append(h("div", { class: "actions actions-primary" }, primaryActions(site)));
      card.append(
        h(
          "details",
          { class: "actions-disclosure" },
          h("summary", { text: "更多操作" }),
          h("div", { class: "actions actions-more" }, moreActions(site)),
        ),
      );
    }
    return card;
  }

  function clearSiteFilters() {
    const search = el("site-search");
    const mode = el("site-mode-filter");
    const status = el("site-status-filter");
    if (search) search.value = "";
    if (mode) mode.value = "";
    if (status) status.value = "";
    state.siteQuickFilter = "all";
    renderCounts();
    renderSites();
  }

  function matchesSiteStatus(site, filter) {
    const status = site && site.checkin && site.checkin.status;
    if (filter === "done") return siteIsDone(site);
    if (filter === "fail") return status === "fail";
    if (filter === "attention") return siteNeedsAttention(site);
    if (filter === "pending") return !siteIsDone(site) && status !== "fail" && site.checkinMode !== "none";
    return true;
  }

  function matchesQuickFilter(site, filter) {
    if (filter === "done") return siteIsDone(site);
    if (filter === "attention") return siteNeedsAttention(site);
    if (filter === "remote") return Boolean(site && site.remoteEligible);
    return true;
  }

  function renderSites() {
    const list = el("site-list");
    if (!list) return;
    const sites = Array.isArray(state.sites) ? state.sites : [];
    const query = String((el("site-search") || {}).value || "").trim().toLocaleLowerCase();
    const modeFilter = String((el("site-mode-filter") || {}).value || "");
    const statusFilter = String((el("site-status-filter") || {}).value || "");
    const quickFilter = state.siteQuickFilter || "all";
    const visibleSites = sites.filter((site) => {
      const haystack = [site.name, site.origin, site.id, site.siteType].filter(Boolean).join(" ").toLocaleLowerCase();
      return (!query || haystack.includes(query)) &&
        (!modeFilter || site.checkinMode === modeFilter) &&
        matchesSiteStatus(site, statusFilter) &&
        matchesQuickFilter(site, quickFilter);
    });

    list.replaceChildren();
    list.hidden = visibleSites.length === 0;
    const empty = el("sites-empty");
    if (empty) empty.hidden = sites.length > 0;
    const noResults = el("sites-no-results");
    if (noResults) noResults.hidden = sites.length === 0 || visibleSites.length > 0;

    const hasFilter = Boolean(query || modeFilter || statusFilter || quickFilter !== "all");
    const clear = el("clear-site-filters");
    if (clear) clear.hidden = !hasFilter;

    const counts = state.counts || {};
    const checked = Number.isFinite(counts.checkedToday)
      ? counts.checkedToday
      : sites.filter(siteIsDone).length;
    const failed = Number.isFinite(counts.failedToday) ? counts.failedToday : 0;
    setText(
      "sites-summary",
      hasFilter
        ? `显示 ${visibleSites.length} / ${sites.length} 个站点`
        : `${sites.length} 个站点 · 今日已签 ${checked} · 失败 ${failed}`,
    );

    for (const site of visibleSites) list.append(siteCard(site));
  }

  // ---------------------------------------------------------------------------
  // Masked token section (shared by credential panel + token dialog)
  // ---------------------------------------------------------------------------
  function buildTokenSection(siteId) {
    const wrap = h("div", { class: "token-section" });
    const list = h("ul", { class: "token-list" });
    const status = h("p", { class: "hint muted", role: "status", "aria-live": "polite" });
    const keyInput = h("input", {
      type: "text",
      class: "key-field",
      readonly: "readonly",
      autocomplete: "off",
      spellcheck: "false",
      "aria-label": "完整令牌（临时）",
    });
    const keyWrap = h(
      "div",
      { class: "key-reveal", hidden: true },
      h("label", { class: "field" }, h("span", { text: "完整令牌（只读·临时）" }), keyInput),
      h("p", { class: "hint muted", text: "完整令牌只在此处临时显示；关闭窗口或 60 秒后自动清除。" }),
    );
    let timer = 0;
    function clearKey() {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
      keyInput.value = "";
      keyWrap.hidden = true;
    }
    function showKey(key) {
      keyInput.value = String(key == null ? "" : key);
      keyWrap.hidden = false;
      if (timer) clearTimeout(timer);
      timer = setTimeout(clearKey, 60000);
    }
    TOKEN_CLEARS.push(clearKey);

    const refreshBtn = h("button", { class: "btn ghost btn-sm", type: "button", text: "刷新令牌" });
    refreshBtn.addEventListener("click", () => runAction(refreshBtn, () => loadTokens()));

    function setTokens(tokens, emptyText) {
      list.replaceChildren();
      if (!Array.isArray(tokens) || !tokens.length) {
        list.append(
          h("li", { class: "token-empty muted", text: emptyText || "没有可显示的令牌。" }),
        );
        return;
      }
      for (const t of tokens) {
        const tokenId = t && t.id;
        const idUsable = tokenId !== null && tokenId !== undefined && /^\d+$/.test(String(tokenId));
        const useBtn = h("button", {
          class: "btn ghost btn-sm",
          type: "button",
          text: "使用此令牌",
          disabled: !idUsable,
        });
        if (!idUsable) useBtn.title = "该令牌缺少数字 ID，无法单独取回";
        useBtn.addEventListener("click", () =>
          runAction(useBtn, async () => {
            const data = await api(
              `api/sites/${siteEnc(siteId)}/tokens/${encodeURIComponent(String(tokenId))}/key`,
              { method: "POST", body: { apply: true } },
            );
            showKey(data && data.key);
            toast("已写入站点 API Key");
            await refreshAll(true);
          }),
        );
        const meta = [];
        if (t && t.unlimited) meta.push("无限额度");
        if (t && Number.isFinite(t.remainQuota)) meta.push(`剩余 ${formatNumber(t.remainQuota)}`);
        if (t && Number.isFinite(t.usedQuota)) meta.push(`已用 ${formatNumber(t.usedQuota)}`);
        list.append(
          h(
            "li",
            { class: "token-item" },
            h(
              "div",
              { class: "token-main" },
              h("strong", { text: String((t && t.name) || "未命名令牌") }),
              h("code", { class: "token-key", text: String((t && t.maskedKey) || "—") }),
              h("span", { class: "token-meta muted", text: meta.join(" · ") }),
            ),
            useBtn,
          ),
        );
      }
    }

    async function loadTokens() {
      status.textContent = "读取中…";
      try {
        const data = await api(`api/sites/${siteEnc(siteId)}/tokens`);
        setTokens(Array.isArray(data && data.tokens) ? data.tokens : []);
        status.textContent = "";
      } catch (err) {
        const code = err && err.code;
        if (code === "credential_missing") {
          // Not a Service problem: this site has no management credential yet,
          // so there is nothing to list. Say so instead of showing an empty
          // list next to a scary error.
          setTokens([], "尚未保存该站点的管理凭据，无法列出令牌。");
          status.textContent = "请先用「浏览器登录」或粘贴 cURL 导入凭据。";
          return;
        }
        if (code === "service_unreachable" || code === "session_expired") {
          // The list is unknown, not empty; do not claim there are no tokens.
          setTokens([], "本地 Service 正在重启，令牌列表稍后自动刷新。");
          status.textContent = "";
          return;
        }
        // Any other failure means the list could not be read at all — saying
        // "没有可显示的令牌" would wrongly claim the site has none.
        const upstream = Number(err && err.detail && err.detail.status);
        if (upstream === 404) {
          // The endpoint does not exist, so retrying can never help: this site
          // is not new-api/one-api shaped (e.g. a custom gateway).
          setTokens([], "该站点没有兼容的令牌接口，无法列出令牌。");
          status.textContent = "余额与令牌依赖 new-api / one-api 接口；请到站点后台复制 API Key 后手动保存。";
          return;
        }
        setTokens([], "令牌列表读取失败，请稍后重试。");
        status.textContent = (err && err.message) || "读取令牌失败";
      }
    }

    wrap.append(
      h("div", { class: "subhead" }, h("h4", { text: "令牌（已掩码）" }), refreshBtn),
      list,
      status,
      keyWrap,
    );

    return { el: wrap, load: loadTokens, setTokens, clearKey };
  }

  // ---------------------------------------------------------------------------
  // Credential panel (browser login + capture + cURL)
  // ---------------------------------------------------------------------------

  /**
   * Refresh-token block for Bearer sites. The site issues a 24h JWT plus a
   * long-lived refresh token kept in its own localStorage; only the JWT can be
   * lifted from a pasted cURL, so the refresh token needs its own field.
   * Saving it turns `token.refreshable` on and the card stops warning that a
   * 24h token is "unsuitable for http_auto" — it is refreshed before each call.
   * The value is written straight to the vault, never echoed back.
   */
  function buildRefreshBlock(siteId, site, onSaved) {
    const input = h("input", {
      type: "password",
      class: "key-field",
      autocomplete: "off",
      spellcheck: "false",
      "aria-label": "站点刷新令牌",
      placeholder: "粘贴站点 localStorage 里的 refresh_token（可留空）",
    });
    const status = h("p", { class: "hint muted", role: "status", "aria-live": "polite" });
    const saved = !!(site && site.token && site.token.refreshable);
    status.textContent = saved
      ? "已保存刷新令牌：令牌到期前会自动刷新，无需再手动登录。"
      : "未保存刷新令牌：24h 令牌过期后需要重新粘贴 cURL。";
    const btnSave = h("button", { class: "btn ghost", type: "button", text: "保存刷新令牌" });
    btnSave.addEventListener("click", () =>
      runAction(btnSave, async () => {
        const value = String(input.value || "").trim();
        if (!value) {
          toast("请先粘贴 refresh_token", true);
          return;
        }
        const data = await api(`api/sites/${siteEnc(siteId)}`, {
          method: "PATCH",
          body: { mgmt: { refreshToken: value } },
        });
        input.value = "";
        // Trust the Service, not the request: a refresh token is only kept
        // alongside a Bearer credential, so say so if it was dropped.
        const ok = !!(data && data.site && data.site.token && data.site.token.refreshable);
        status.textContent = ok
          ? "已保存刷新令牌：令牌到期前会自动刷新，无需再手动登录。"
          : "刷新令牌未保存：请先粘贴有效的访问令牌（cURL 里的 Authorization: Bearer），再保存刷新令牌。";
        toast(status.textContent, !ok);
        if (typeof onSaved === "function") onSaved();
      }),
    );
    return h(
      "div",
      { class: "cred-block" },
      h("h4", { text: "自动刷新（可选）" }),
      h("p", {
        class: "hint muted",
        text: "该站令牌只有 24 小时。站点页面 localStorage 里同时存着 refresh_token，把它粘到这里后，插件会在令牌到期前自动换新，签到不会因令牌过期中断。",
      }),
      h("label", { class: "field" }, h("span", { text: "refresh_token" }), input),
      h("div", { class: "row" }, btnSave),
      status,
    );
  }

  function buildCredentialPanel(siteId, opts = {}) {
    const root = h("div", { class: "cred-panel" });
    // A Bearer-JWT backend keeps its token in localStorage, not a cookie, so
    // the cookie-capture path can never work there. Say so up front instead of
    // letting the user hit session_cookie_not_persisted.
    // Step 2 runs right after the draft POST, before `state.sites` refreshes,
    // so fall back to the draft the create response returned (a full SiteView
    // that already carries `bearerAuth`).
    const site =
      state.sites.find((s) => String(s.id) === String(siteId)) ||
      (wizard.draft && String(wizard.draft.id) === String(siteId) ? wizard.draft : null);
    const bearer = !!(site && site.bearerAuth);
    const status = h("p", {
      class: "cred-status",
      role: "status",
      "aria-live": "polite",
      text: bearer
        ? "该站使用 Bearer 令牌登录，请粘贴 cURL（或使用伴侣扩展）。"
        : "凭据可稍后补充；浏览器登录或粘贴 cURL 任选其一。",
    });
    const result = h("div", { class: "cred-result", hidden: true });

    const btnLogin = h("button", { class: "btn primary", type: "button", text: "打开浏览器登录" });
    const btnCapture = h("button", { class: "btn ghost", type: "button", text: "我已登录并关闭窗口，读取 Cookie" });
    const btnOpen = h("button", { class: "btn ghost", type: "button", text: "打开站点" });
    // Shown only when the profile is still locked: ends the plugin's own login
    // process tree, never the user's everyday browser.
    const btnKill = h("button", { class: "btn ghost", type: "button", text: "结束登录浏览器", hidden: true });

    function showKill(show) {
      btnKill.hidden = !show;
    }

    btnLogin.addEventListener("click", () =>
      runAction(
        btnLogin,
        async () => {
          status.textContent = "正在打开登录窗口…";
          showKill(false);
          const data = await api(`api/sites/${siteEnc(siteId)}/browser/login`, { method: "POST" });
          const launch = (data && data.launch) || {};
          status.textContent = launch.attached
            ? "登录窗口已在运行，请完成登录后关闭该窗口。"
            : "登录窗口已打开（普通窗口，未启用自动化，可正常通过人机验证）。完成登录后请关闭窗口，再点下面的读取按钮。";
        },
        (err) => {
          status.textContent = (err && err.message) || "打开登录窗口失败。";
          return true;
        },
      ),
    );

    btnKill.addEventListener("click", () =>
      runAction(
        btnKill,
        async () => {
          status.textContent = "正在结束登录浏览器…";
          await api("api/browser/close", { method: "POST" });
          showKill(false);
          status.textContent = "登录浏览器已结束。请再点「读取 Cookie」。";
        },
        (err) => {
          status.textContent = (err && err.message) || "结束登录浏览器失败。";
          return true;
        },
      ),
    );

    btnCapture.addEventListener("click", () =>
      runAction(
        btnCapture,
        async () => {
          status.textContent = "正在读取专用 Profile 的 Cookie…";
          showKill(false);
          let data;
          try {
            data = await api("api/auth/browser/capture", { method: "POST", body: { siteId } });
          } catch (err) {
            // Map the precise backend code to an actionable status line.
            const map = globalThis.welfareCaptureHint;
            const info = typeof map === "function" ? map(err && err.code, err && err.message) : null;
            status.textContent = info ? info.status + (info.hint ? " " + info.hint : "") : (err && err.message) || "读取 Cookie 失败。";
            showKill(!!err && err.code === "browser_still_open");
            if (opts.onCredentials) opts.onCredentials();
            throw err;
          }
          showKill(false);
          status.textContent = "已读取浏览器 Cookie；正在刷新余额与令牌…";
          renderCapture(data);
          // Capture no longer blocks on the upstream: refresh balance and
          // tokens here, concurrently, and report each failure separately.
          const [balanceRes, tokensRes] = await Promise.allSettled([
            api(`api/sites/${siteEnc(siteId)}/balance`),
            api(`api/sites/${siteEnc(siteId)}/tokens`),
          ]);
          const extra = [];
          if (balanceRes.status === "fulfilled") renderBalance((balanceRes.value && balanceRes.value.balance) || null);
          else extra.push("余额读取失败：" + ((balanceRes.reason && balanceRes.reason.message) || "未知错误"));
          if (tokensRes.status === "fulfilled") tokenSection.setTokens((tokensRes.value && tokensRes.value.tokens) || []);
          else extra.push("令牌列表读取失败：" + ((tokensRes.reason && tokensRes.reason.message) || "未知错误"));
          renderExtra(extra);
          status.textContent = extra.length ? "已读取浏览器 Cookie，但部分数据未取到。" : "已读取浏览器 Cookie，余额与令牌已刷新。";
          if (opts.onCredentials) opts.onCredentials();
        },
        () => true,
      ),
    );

    btnOpen.addEventListener("click", () =>
      runAction(
        btnOpen,
        async () => {
          await api(`api/sites/${siteEnc(siteId)}/open`, { method: "POST", body: { target: "site" } });
          toast("已在本机浏览器打开站点");
        },
        () => true,
      ),
    );

    let balanceLine = null;
    let extraBox = null;
    function renderCapture(data) {
      const warnings = Array.isArray(data && data.warnings) ? data.warnings : [];
      result.hidden = false;
      result.replaceChildren();
      balanceLine = h("p", { class: "cred-balance", hidden: true });
      extraBox = h("div", { class: "cred-extra", hidden: true });
      result.append(balanceLine, extraBox);
      if (warnings.length) result.append(warningList(warnings));
    }

    function renderBalance(bal) {
      if (!balanceLine) return;
      if (bal && Number.isFinite(bal.remainingUsd)) {
        balanceLine.textContent = `余额 ${formatUsd(bal.remainingUsd)} · 今日 ${formatSignedUsd(bal.todayChangeUsd)}`;
        balanceLine.hidden = false;
      } else {
        balanceLine.hidden = true;
      }
    }

    function renderExtra(list) {
      if (!extraBox) return;
      extraBox.replaceChildren();
      if (!Array.isArray(list) || !list.length) {
        extraBox.hidden = true;
        return;
      }
      extraBox.hidden = false;
      extraBox.append(warningList(list));
    }

    const textarea = h("textarea", {
      class: "curl-text",
      rows: "5",
      autocomplete: "off",
      spellcheck: "false",
      "aria-label": "粘贴 cURL 或 fetch 请求",
      placeholder: "粘贴浏览器开发者工具中的 cURL / fetch 请求…（内容不会显示在日志里）",
    });
    const btnParse = h("button", { class: "btn primary", type: "button", text: "解析并导入" });
    const parseSummary = h("div", { class: "parse-summary", hidden: true });

    btnParse.addEventListener("click", () =>
      runAction(btnParse, async () => {
        const text = String(textarea.value || "");
        if (!text.trim()) {
          toast("请先粘贴 cURL 或 fetch 内容", true);
          return;
        }
        const data = await api("api/auth/parse-curl", { method: "POST", body: { siteId, text } });
        // Secrets are not echoed: clear the textarea immediately.
        textarea.value = "";
        status.textContent = "已解析并导入凭据（粘贴内容未保留在界面）。";
        renderParsed((data && data.parsed) || {});
        if (opts.onCredentials) opts.onCredentials();
        // The paste is the only credential path a Bearer site has, so prove the
        // token actually works here: read balance and tokens concurrently and
        // report each failure separately instead of leaving the panel blank.
        const [balanceRes, tokensRes] = await Promise.allSettled([
          api(`api/sites/${siteEnc(siteId)}/balance`),
          api(`api/sites/${siteEnc(siteId)}/tokens`),
        ]);
        renderCapture({ warnings: [] });
        const extra = [];
        if (balanceRes.status === "fulfilled") {
          renderBalance((balanceRes.value && balanceRes.value.balance) || null);
        } else {
          extra.push("余额读取失败：" + ((balanceRes.reason && balanceRes.reason.message) || "未知错误"));
        }
        if (tokensRes.status === "fulfilled") {
          tokenSection.setTokens((tokensRes.value && tokensRes.value.tokens) || []);
        } else {
          extra.push("令牌列表读取失败：" + ((tokensRes.reason && tokensRes.reason.message) || "未知错误"));
        }
        renderExtra(extra);
        if (extra.length) status.textContent = "已导入凭据，但部分数据未取到。" + extra.join("；");
      }),
    );

    function renderParsed(p) {
      parseSummary.hidden = false;
      const items = [
        ["访问令牌", p.hasAccessToken ? "已识别" : "未识别"],
        ["Cookie", p.hasCookie ? "已识别" : "未识别"],
        ["用户 ID", p.userId ? String(p.userId) : "未识别"],
        ["API Key", p.hasApiKey ? "已识别" : "未识别"],
      ];
      if (p.hasRefreshToken) items.push(["刷新令牌", "已识别"]);
      if (p.adapterHint) {
        items.push(["适配器", p.adapterHint === "xingchiapi" ? "Bearer JWT（/api/v1）" : String(p.adapterHint)]);
      }
      parseSummary.replaceChildren(
        h("div", { class: "parsed-grid" }, items.map(([k, v]) => h("span", { class: "parsed-pill", text: `${k}：${v}` }))),
        ...(Array.isArray(p.warnings) && p.warnings.length ? [warningList(p.warnings)] : []),
      );
    }

    const tokenSection = buildTokenSection(siteId);

    root.append(status);
    if (bearer) {
      // No cookie to read: the JWT lives in the site's localStorage. Hide the
      // cookie-capture block entirely instead of offering a path that cannot
      // work, and keep only "open site" as a convenience.
      root.append(
        h(
          "div",
          { class: "cred-block" },
          h("h4", { text: "浏览器登录" }),
          h("p", {
            class: "hint muted",
            text: "该站的登录态是 localStorage 里的 Bearer 令牌，浏览器 Cookie 读取不到它。请在站点页面按 F12 → Network 复制任意 /api/v1 请求为 cURL，粘贴到下方。",
          }),
          h("div", { class: "row" }, btnOpen),
        ),
        buildRefreshBlock(siteId, site, opts.onCredentials),
      );
    } else {
      root.append(
        h(
          "div",
          { class: "cred-block" },
          h("h4", { text: "浏览器登录" }),
          h("p", {
            class: "hint muted",
            text: "用独立 Profile 打开普通浏览器窗口（无调试端口，可正常过人机验证）。完成登录后关闭窗口，再读取 Cookie。",
          }),
          h("p", {
            class: "hint muted",
            text: "注意：浏览器只在关闭后落盘长期 Cookie；登录会话 Cookie（无过期时间）无法读取，此时请改用下面的 cURL 粘贴。若读取时提示浏览器仍在运行，点「结束登录浏览器」只会结束插件自己打开的窗口。",
          }),
          h("div", { class: "row" }, btnLogin, btnCapture, btnKill, btnOpen),
        ),
      );
    }
    root.append(
      result,
      h(
        "div",
        { class: "cred-block" },
        h("h4", { text: "粘贴 cURL / fetch" }),
        h("p", { class: "hint muted", text: "仅显示是否识别到凭据，不回显粘贴内容。" }),
        textarea,
        h("div", { class: "row" }, btnParse),
        parseSummary,
      ),
      tokenSection.el,
    );

    return { el: root, refresh: () => tokenSection.load(), clearKey: tokenSection.clearKey };
  }

  function warningList(warnings) {
    return h(
      "div",
      { class: "warning-box" },
      h("p", { class: "warning-box-title", text: "警告" }),
      h("ul", { class: "warnings-list" }, warnings.map((w) => h("li", { text: String(w) }))),
    );
  }

  function openTokenDialog(siteId) {
    setText("token-dialog-sub", `站点 ${siteId} · 令牌已掩码；选择后仅临时显示完整值。`);
    const body = el("token-dialog-body");
    if (!body) return;
    body.replaceChildren();
    const section = buildTokenSection(siteId);
    body.append(section.el);
    openDialog("token-dialog");
    section.load();
  }

  function openCredDialog(siteId) {
    const target = state.sites.find((s) => String(s.id) === String(siteId));
    setText(
      "cred-dialog-sub",
      target && target.bearerAuth
        ? `站点 ${siteId} · 该站使用 Bearer 令牌登录，请粘贴 cURL（或使用伴侣扩展）。`
        : `站点 ${siteId} · 可用浏览器登录后自动读取，或粘贴 cURL / fetch。`,
    );
    const body = el("cred-dialog-body");
    if (!body) return;
    body.replaceChildren();
    const panel = buildCredentialPanel(siteId, { onCredentials: () => refreshAll(true) });
    body.append(panel.el);
    openDialog("cred-dialog");
    panel.refresh();
  }

  // ---------------------------------------------------------------------------
  // Add wizard
  // ---------------------------------------------------------------------------
  function slugFromOrigin(origin) {
    let host = "";
    try {
      host = new URL(origin).hostname;
    } catch {
      host = "";
    }
    host = host.toLowerCase().replace(/^www\./, "");
    let s = host.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32);
    if (!s) s = "site";
    if (s.length < 2) s = (s + "site").slice(0, 32);
    if (!/^[a-z0-9]/.test(s)) s = ("s" + s).slice(0, 32);
    return s;
  }

  function uniqueId(base) {
    let cand = base;
    const exists = (v) => state.sites.some((s) => String(s.id) === v);
    if (!exists(cand)) return cand;
    for (let i = 0; i < 24; i += 1) {
      const suffix = "-" + Math.random().toString(36).slice(2, 6);
      const stem = base.slice(0, Math.max(2, 32 - suffix.length)).replace(/[-_]+$/g, "") || "site";
      cand = (stem + suffix).slice(0, 32);
      if (ID_RE.test(cand) && !exists(cand)) return cand;
    }
    return (base.slice(0, 24) + "-" + Date.now().toString(36)).slice(0, 32);
  }

  function safeOrigin(raw) {
    try {
      return new URL(raw).origin;
    } catch {
      return "";
    }
  }

  function resetWizard() {
    wizard.discovery = null;
    wizard.draft = null;
    wizard.desired = { mode: "manual_link", deploy: "local_only" };
    wizard.finalSaved = false;
    wizard.credPanel = null;

    const step1 = el("wizard-step1");
    const step2 = el("wizard-step2");
    if (step1) step1.hidden = false;
    if (step2) step2.hidden = true;
    updateStepChips(1);

    setVal("discover-url", "");
    setVal("wz-id", "");
    setVal("wz-name", "");
    setVal("wz-origin", "");
    setVal("wz-baseurl", "");
    setVal("wz-siteType", "new-api");
    setVal("wz-proto", "openai");
    setVal("wz-quota", 500000);
    setVal("wz-mode", "manual_link");
    setVal("wz-checkinPath", "/api/user/sign_in");
    setVal("wz-checkinPage", "/console/personal");
    setVal("wz-deploy", "local_only");
    setVal("final-deploy", "local_only");
    setVal("final-mode", "manual_link");
    setText("discover-status", "");
    setText("draft-status", "");
    setText("final-status", "");
    setText("final-hint", "");
    setText("draft-summary", "");
    setText("discovery-result", "");
    const disc = el("discovery-result");
    if (disc) disc.hidden = true;
    const adv = el("advanced");
    if (adv) adv.open = false;
    const createBtn = el("create-draft");
    if (createBtn) {
      createBtn.disabled = true;
      createBtn.textContent = "创建草稿并继续";
    }
    const creds = el("wizard-creds");
    if (creds) creds.replaceChildren();
    const summary = el("draft-summary");
    if (summary) summary.replaceChildren();
  }

  function updateStepChips(step) {
    const c1 = el("step1-chip");
    const c2 = el("step2-chip");
    if (c1) {
      c1.classList.toggle("is-active", step === 1);
      c1.classList.toggle("is-done", step === 2);
    }
    if (c2) c2.classList.toggle("is-active", step === 2);
  }

  function openAddDialog() {
    resetWizard();
    openDialog("add-dialog");
    const input = el("discover-url");
    if (input) input.focus();
  }

  async function requestCloseAdd() {
    if (wizard.draft && !wizard.finalSaved) {
      const ok = await askConfirm(`草稿站点 ${wizard.draft.id} 已创建但尚未完成保存，确定关闭？`, "关闭");
      if (!ok) return;
    }
    closeDialog("add-dialog");
  }

  function renderDiscovery(d) {
    d = d || {};
    const box = el("discovery-result");
    if (!box) return;
    const warnings = Array.isArray(d && d.warnings) ? d.warnings : [];
    const rows = [
      ["名称", d.name || "未识别"],
      ["类型", d.siteType || "custom"],
      ["协议", d.proto || "openai"],
      ["每美元额度", formatNumber(d.quotaPerUsd)],
      ["签到模式", labelMode(d.checkinMode)],
      ["登录方式", Array.isArray(d.loginMethods) && d.loginMethods.length ? d.loginMethods.join(" / ") : "未识别"],
      ["Turnstile", d.turnstile ? "需要" : "不需要"],
    ];
    box.hidden = false;
    box.replaceChildren(
      h(
        "div",
        { class: "discovery-grid" },
        rows.map(([k, v]) =>
          h(
            "div",
            { class: "discovery-item" },
            h("span", { class: "discovery-key", text: k }),
            h("span", { class: "discovery-val", text: String(v) }),
          ),
        ),
      ),
      ...(warnings.length ? [warningList(warnings)] : []),
    );
  }

  function fillAdvancedFromDiscovery(d, fallbackOrigin) {
    const origin = (d && d.origin) || fallbackOrigin || "";
    if (origin) {
      setVal("wz-origin", origin);
      if (!val("wz-baseurl")) setVal("wz-baseurl", origin);
      if (!val("wz-id")) setVal("wz-id", uniqueId(slugFromOrigin(origin)));
    }
    if (d && d.name) setVal("wz-name", d.name);
    if (d && d.siteType) setVal("wz-siteType", d.siteType);
    if (d && d.proto) setVal("wz-proto", d.proto);
    if (d && Number.isFinite(d.quotaPerUsd)) setVal("wz-quota", d.quotaPerUsd);
    if (d && d.checkinMode && MODE_LABELS[d.checkinMode]) setVal("wz-mode", d.checkinMode);
    if (d && d.checkinPath) setVal("wz-checkinPath", d.checkinPath);
    if (d && d.checkinPage) setVal("wz-checkinPage", d.checkinPage);
  }

  async function runDiscover() {
    const url = val("discover-url").trim();
    if (!url) {
      toast("请输入站点网址", true);
      const input = el("discover-url");
      if (input) input.focus();
      return;
    }
    setText("discover-status", "识别中…");
    const createBtn = el("create-draft");
    if (createBtn) createBtn.disabled = true;
    try {
      const data = await api("api/sites/discover", { method: "POST", body: { url } });
      const d = (data && data.discovery) || {};
      wizard.discovery = d;
      fillAdvancedFromDiscovery(d, safeOrigin(url));
      renderDiscovery(d);
      setText("discover-status", "识别完成，请确认后创建草稿。");
      if (createBtn) createBtn.disabled = false;
      const warnings = Array.isArray(d.warnings) ? d.warnings : [];
      const adv = el("advanced");
      if (adv && (d.siteType === "custom" || warnings.length || !d.name)) adv.open = true;
    } catch (err) {
      setText("discover-status", "识别失败，请手动填写高级参数。");
      const origin = safeOrigin(url);
      if (origin) {
        if (!val("wz-origin")) setVal("wz-origin", origin);
        if (!val("wz-baseurl")) setVal("wz-baseurl", origin);
        if (!val("wz-id")) setVal("wz-id", uniqueId(slugFromOrigin(origin)));
      }
      const adv = el("advanced");
      if (adv) adv.open = true;
      if (createBtn) createBtn.disabled = !origin && !val("wz-origin");
      const box = el("discovery-result");
      if (box) {
        box.hidden = false;
        box.replaceChildren(warningList([(err && err.message) || "识别失败"]));
      }
      toast((err && err.message) || "识别失败", true);
    }
  }

  function wizardCoreFields() {
    const origin = val("wz-origin").trim();
    let id = val("wz-id").trim().toLowerCase();
    if (!id) id = uniqueId(slugFromOrigin(origin));
    return {
      id,
      name: val("wz-name").trim() || id,
      origin,
      baseUrl: val("wz-baseurl").trim() || origin,
      siteType: val("wz-siteType"),
      proto: val("wz-proto"),
      quotaPerUsd: num(val("wz-quota"), 500000),
      checkinPath: val("wz-checkinPath").trim() || undefined,
      checkinPage: val("wz-checkinPage").trim() || undefined,
    };
  }

  /**
   * Mirror of the Service's origin rule (see page/origin-rule.js, which `bun
   * test` asserts against src/shared/validate.ts). Checking here turns a
   * guaranteed 400 into an inline hint before the request.
   */
  // If the helper script failed to load, fall back to letting the Service
  // decide: it enforces the same rule and returns `invalid_origin`.
  const originIssue =
    typeof welfareOriginIssue === "function" ? welfareOriginIssue : () => "";

  async function createDraft() {
    if (wizard.draft) {
      // Returning from step 2: update the existing draft instead of duplicating it.
      const core = wizardCoreFields();
      if (!core.origin) {
        toast("请填写 Origin", true);
        return;
      }
      if (!ID_RE.test(core.id)) {
        toast("站点 ID 需匹配 ^[a-z0-9][a-z0-9_-]{1,31}$", true);
        return;
      }
      const issue = originIssue(core.origin);
      if (issue) {
        toast(issue, true);
        return;
      }
      const data = await api(`api/sites/${siteEnc(wizard.draft.id)}`, { method: "PATCH", body: core });
      wizard.draft = (data && data.site) || wizard.draft;
      wizard.desired = { mode: val("wz-mode"), deploy: val("wz-deploy") };
      goStep2();
      toast("草稿已更新");
      return;
    }

    const core = wizardCoreFields();
    if (!core.origin) {
      toast("请先识别站点或填写 Origin", true);
      const adv = el("advanced");
      if (adv) adv.open = true;
      return;
    }
    const issue = originIssue(core.origin);
    if (issue) {
      // The Service rejects this origin too, so do not spend a round trip on a
      // request that is certain to fail; point at the field instead.
      toast(issue, true);
      const adv = el("advanced");
      if (adv) adv.open = true;
      const input = el("wz-origin");
      if (input) input.focus();
      return;
    }
    if (!ID_RE.test(core.id)) {
      toast("站点 ID 需匹配 ^[a-z0-9][a-z0-9_-]{1,31}$", true);
      return;
    }
    if (state.sites.some((s) => String(s.id) === core.id)) {
      core.id = uniqueId(core.id);
      setVal("wz-id", core.id);
    }
    const body = {
      ...core,
      checkinMode: "manual_link",
      deployTarget: "local_only",
    };
    const data = await api("api/sites", { method: "POST", body });
    wizard.draft = (data && data.site) || { id: core.id, name: core.name, origin: core.origin };
    wizard.desired = { mode: val("wz-mode"), deploy: val("wz-deploy") };
    goStep2();
    toast("草稿已创建，请补充凭据");
    refreshAll(true);
  }

  function goStep2() {
    const site = wizard.draft;
    if (!site) return;
    updateStepChips(2);
    const step1 = el("wizard-step1");
    const step2 = el("wizard-step2");
    if (step1) step1.hidden = true;
    if (step2) step2.hidden = false;

    const summary = el("draft-summary");
    if (summary) {
      summary.replaceChildren(
        h("div", { class: "draft-card" },
          h("span", { class: "draft-name", text: String(site.name || site.id) }),
          h("code", { class: "site-id", text: String(site.id) }),
          h("span", { class: "draft-origin muted", text: String(site.origin || "") }),
        ),
        h("p", { class: "hint muted", text: "草稿已按 manual_link / local_only 保存，下面的最终设置会覆盖它。" }),
      );
    }

    const host = el("wizard-creds");
    if (host) {
      host.replaceChildren();
      const panel = buildCredentialPanel(site.id, { onCredentials: () => refreshAll(true) });
      wizard.credPanel = panel;
      host.append(panel.el);
      panel.refresh();
    }

    setVal("final-deploy", wizard.desired.deploy || "local_only");
    setVal("final-mode", wizard.desired.mode || "manual_link");
    updateFinalHint();
    setText("final-status", "");
  }

  function updateFinalHint() {
    const deploy = val("final-deploy");
    const mode = val("final-mode");
    const parts = [];
    if (deploy === "both") parts.push("both 会要求再次确认多 IP 风险。");
    if (mode === "http_auto") parts.push("保存前先执行 dryRun；未通过则保留 manual_link。");
    setText("final-hint", parts.join(" "));
  }

  async function finalSave() {
    const site = wizard.draft;
    if (!site || !site.id) {
      toast("草稿丢失，请返回第一步", true);
      return;
    }
    const id = String(site.id);
    const deploy = val("final-deploy");
    const mode = val("final-mode");
    let confirmMultiIp = false;
    if (deploy === "both") {
      const ok = await askConfirm(
        "本地 IP 与美国远端 IP 同时使用同一站点 Key，可能触发多 IP 滥用封号。确认使用 both？",
        "继续使用 both",
      );
      if (!ok) return;
      confirmMultiIp = true;
    }

    let finalMode = mode;
    if (mode === "http_auto") {
      setText("final-status", "预检中…");
      let dryOk = false;
      let dryMessage = "";
      try {
        const data = await api(`api/sites/${siteEnc(id)}/checkin`, { method: "POST", body: { dryRun: true } });
        const r = (data && data.result) || {};
        dryOk = r.ok === true;
        dryMessage = r.message || r.status || "";
      } catch (err) {
        dryOk = false;
        dryMessage = (err && err.message) || "预检失败";
      }
      if (!dryOk) {
        finalMode = "manual_link";
        setText("final-hint", `预检未通过（${dryMessage}），已保留手动链接。`);
      } else {
        setText("final-hint", "预检通过，正在启用 HTTP 自动签到。");
      }
    }

    setText("final-status", "保存中…");
    const patch = { deployTarget: deploy, checkinMode: finalMode };
    if (confirmMultiIp) patch.confirmMultiIp = true;
    const data = await api(`api/sites/${siteEnc(id)}`, { method: "PATCH", body: patch });
    wizard.draft = (data && data.site) || wizard.draft;
    wizard.finalSaved = true;
    const savedMode = (data && data.site && data.site.checkinMode) || finalMode;
    if (savedMode === mode) toast(`站点已保存（${labelMode(savedMode)}）`);
    else toast(`站点已保存，签到模式保留为 ${labelMode(savedMode)}`, true);
    closeDialog("add-dialog");
    await refreshAll(true);
    resetWizard();
  }

  // ---------------------------------------------------------------------------
  // Edit dialog
  // ---------------------------------------------------------------------------
  function openEditDialog(siteId) {
    const site = state.sites.find((s) => String(s.id) === String(siteId));
    if (!site) {
      toast("站点不存在，请刷新", true);
      return;
    }
    state.editId = String(site.id);
    setText("edit-title", `编辑 · ${site.name || site.id}`);
    setVal("edit-name", site.name || "");
    setVal("edit-origin", site.origin || "");
    setVal("edit-baseurl", site.baseUrl || site.origin || "");
    setVal("edit-siteType", site.siteType || "new-api");
    setVal("edit-proto", site.proto || "openai");
    setVal("edit-quota", Number.isFinite(site.quotaPerUsd) ? site.quotaPerUsd : 500000);
    setVal("edit-checkinMode", site.checkinMode || "manual_link");
    setVal("edit-checkinPath", site.checkinPath || "/api/user/sign_in");
    setVal("edit-checkinPage", site.checkinPage || "/console/personal");
    setVal("edit-deploy", site.deployTarget || "local_only");
    setVal("edit-userid", site.userId || "");
    setVal("edit-apikey", "");
    const clearKey = el("edit-clear-key");
    if (clearKey) clearKey.checked = false;
    // Per-site proxy override: display host:port only; credentials stay vault-side.
    setVal("edit-proxy-url", proxyDisplay(site.proxyUrl || ""));
    setVal("edit-proxy-auth", "");
    const clearProxy = el("edit-clear-proxy-auth");
    if (clearProxy) clearProxy.checked = false;
    setText("edit-proxy-state", site.hasProxyAuth ? "已保存代理凭据（只写，不会回显）。" : "");
    setText("edit-status", "");
    openDialog("edit-dialog");
  }

  async function saveEdit() {
    const id = state.editId;
    const site = state.sites.find((s) => String(s.id) === String(id));
    if (!id || !site) {
      toast("站点不存在，请刷新", true);
      return;
    }
    const btn = el("save-edit");
    if (btn) btn.disabled = true;
    setText("edit-status", "保存中…");
    try {
      const origin = val("edit-origin").trim();
      if (!origin) throw new Error("Origin 不能为空");
      const originProblem = originIssue(origin);
      if (originProblem) {
        setText("edit-status", "");
        toast(originProblem, true);
        return;
      }
      const nextMode = val("edit-checkinMode");
      const nextDeploy = val("edit-deploy");
      let dryFallback = "";
      const patch = {
        name: val("edit-name").trim() || id,
        origin,
        baseUrl: val("edit-baseurl").trim() || origin,
        siteType: val("edit-siteType"),
        proto: val("edit-proto"),
        quotaPerUsd: num(val("edit-quota"), 500000),
        checkinMode: nextMode,
        checkinPath: val("edit-checkinPath").trim(),
        checkinPage: val("edit-checkinPage").trim(),
        deployTarget: nextDeploy,
        userId: val("edit-userid").trim(),
      };
      if (nextDeploy === "both" && site.deployTarget !== "both") {
        const ok = await askConfirm(
          "本地 IP 与美国远端 IP 同时使用同一站点 Key，可能触发多 IP 滥用封号。确认使用 both？",
          "继续使用 both",
        );
        if (!ok) {
          setText("edit-status", "");
          return;
        }
        patch.confirmMultiIp = true;
      }
      if (nextMode === "http_auto" && site.checkinMode !== "http_auto") {
        setText("edit-status", "预检中…");
        let dryOk = false;
        let dryMessage = "";
        try {
          const data = await api(`api/sites/${siteEnc(id)}/checkin`, { method: "POST", body: { dryRun: true } });
          const r = (data && data.result) || {};
          dryOk = r.ok === true;
          dryMessage = r.message || r.status || "";
        } catch (err) {
          dryMessage = (err && err.message) || "预检失败";
        }
        if (!dryOk) {
          patch.checkinMode = "manual_link";
          dryFallback = dryMessage;
        }
        setText("edit-status", "保存中…");
      }
      const apiKey = val("edit-apikey").trim();
      if (apiKey) patch.apiKey = apiKey;
      if (el("edit-clear-key") && el("edit-clear-key").checked) patch.clearApiKey = true;

      // Per-site proxy override: host:port only, credentials via write-only field.
      patch.proxyUrl = proxyDisplay(val("edit-proxy-url"));
      const editProxyAuth = val("edit-proxy-auth").trim() || splitProxyAuth(val("edit-proxy-url"));
      if (editProxyAuth) patch.proxyAuth = editProxyAuth;
      if (el("edit-clear-proxy-auth") && el("edit-clear-proxy-auth").checked) {
        patch.clearProxyAuth = true;
      }

      await api(`api/sites/${siteEnc(id)}`, { method: "PATCH", body: patch });
      closeDialog("edit-dialog");
      // Report the fallback in the same toast: a second toast would immediately
      // overwrite the warning and the user would never see why http_auto failed.
      if (dryFallback) toast(`预检未通过（${dryFallback}），签到模式保留为手动链接`, true);
      else toast("站点已更新");
      await refreshAll(true);
    } catch (err) {
      setText("edit-status", "");
      toast((err && err.message) || "保存失败", true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  function fillSettings(s) {
    if (!s) return;
    setVal("checkin-timeout", Number.isFinite(s.checkinTimeoutMs) ? s.checkinTimeoutMs : 15000);
    setVal("cli-timeout", Number.isFinite(s.cliTimeoutMs) ? s.cliTimeoutMs : 30000);
    setVal("browser-kind", (s.browser && s.browser.kind) || "auto");
    setVal("browser-exec-path", (s.browser && s.browser.executablePath) || "");
    const r = s.remote || {};
    setVal("remote-ssh-host", r.sshHost || "");
    setVal("remote-local-port", Number.isFinite(r.localPort) ? r.localPort : 13431);
    setVal("remote-remote-port", Number.isFinite(r.remotePort) ? r.remotePort : 3431);
    setVal("remote-base-url", r.baseUrl || "");
    setVal("remote-timeout", Number.isFinite(r.timeoutMs) ? r.timeoutMs : 15000);
    const connect = el("remote-connect");
    if (connect) connect.checked = r.connect !== false;
    // Proxy: the Service only ever returns `host:port` (credentials live in the
    // vault), and we run it through proxyDisplay again as defense in depth.
    setVal("proxy-url", proxyDisplay(s.proxyUrl || ""));
    setVal("proxy-auth", "");
  }

  // ---------------------------------------------------------------------------
  // Companion extension pairing
  // ---------------------------------------------------------------------------
  let extPairTimer = 0;

  async function loadExtensionStatus() {
    try {
      const data = await api("api/extension/status");
      const pinned = data && data.pinnedOrigin;
      const count = Number((data && data.tokenCount) || 0);
      setText(
        "ext-status",
        pinned
          ? `已固定扩展 Origin：${pinned} · 有效令牌 ${count} 个${data && data.pairingActive ? " · 配对码待使用" : ""}`
          : "尚未配对任何扩展。",
      );
    } catch {
      setText("ext-status", "");
    }
  }

  function bindExtensionPanel() {
    const pairBtn = el("ext-pair-btn");
    if (pairBtn) {
      pairBtn.addEventListener("click", () =>
        runAction(pairBtn, async () => {
          const data = await api("api/extension/pair-code", { method: "POST" });
          const box = el("ext-pair-code");
          if (box) {
            box.hidden = false;
            box.textContent = String((data && data.code) || "");
          }
          const minutes = 5;
          setText("ext-status", `配对码 ${minutes} 分钟内有效；在扩展弹窗里填入它并点「配对」。`);
          // The code is single-use and short-lived; clear it from the DOM after
          // it expires so a stale code is never left on screen.
          if (extPairTimer) clearTimeout(extPairTimer);
          extPairTimer = setTimeout(() => {
            if (box) {
              box.hidden = true;
              box.textContent = "";
            }
            extPairTimer = 0;
          }, minutes * 60_000);
        }),
      );
    }
    const revokeBtn = el("ext-revoke-btn");
    if (revokeBtn) {
      revokeBtn.addEventListener("click", () =>
        runAction(revokeBtn, async () => {
          const ok = await askConfirm("吊销后所有已配对的扩展都会失效，需要重新配对。确定继续？", "吊销");
          if (!ok) return;
          const data = await api("api/extension/revoke", { method: "POST" });
          toast(`已吊销 ${Number((data && data.removed) || 0)} 个扩展令牌`);
          await loadExtensionStatus();
        }),
      );
    }
  }

  function updateRemoteTokenState() {
    setText(
      "remote-token-state",
      state.hasRemoteToken
        ? "已保存 X-Welfare-Token（只写，不会回显）。"
        : "尚未配置 X-Welfare-Token。",
    );
    const b = el("clear-remote-token");
    if (b) {
      b.setAttribute("aria-pressed", state.clearRemoteToken ? "true" : "false");
      b.textContent = state.clearRemoteToken ? "已标记清除 · 保存后生效" : "清除远端令牌";
    }
  }

  // Pull `user:pass` out of a proxy value the user may have pasted as a full
  // URL, so credentials never travel through `settings.proxyUrl` (host:port only).
  function splitProxyAuth(raw) {
    const value = String(raw || "").trim();
    if (!value) return "";
    let url;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : "http://" + value);
    } catch {
      return "";
    }
    if (!url.username && !url.password) return "";
    return `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
  }

  function updateProxyAuthState() {
    setText(
      "proxy-state",
      state.hasProxyAuth ? "已保存代理凭据（账号密码只写，不会回显）。" : "未设置代理凭据。",
    );
    const b = el("clear-proxy-auth");
    if (b) {
      b.setAttribute("aria-pressed", state.clearProxyAuth ? "true" : "false");
      b.textContent = state.clearProxyAuth ? "已标记清除 · 保存后生效" : "清除代理凭据";
    }
  }

  async function loadSettings(force) {
    if (state.settingsLoaded && !force) return;
    try {
      const data = await api("api/settings");
      state.settings = (data && data.settings) || null;
      state.hasRemoteToken = !!(data && data.hasRemoteToken);
      state.hasProxyAuth = !!(data && data.hasProxyAuth);
      state.clearRemoteToken = false;
      state.clearProxyAuth = false;
      fillSettings(state.settings);
      updateRemoteTokenState();
      updateProxyAuthState();
      state.settingsSnapshot = captureFormSnapshot("settings-form");
      state.settingsLoaded = true;
    } catch (err) {
      toast((err && err.message) || "读取设置失败", true);
    }
    loadEnv();
  }

  async function loadEnv() {
    try {
      const data = await api("api/env");
      const bits = [];
      if (data && data.bun) bits.push(`Bun ${data.bun}`);
      if (data && data.platform) bits.push(String(data.platform));
      if (data && data.dataDir) bits.push(`数据目录 ${data.dataDir}`);
      setText("env-line", bits.join(" · "));
    } catch {
      setText("env-line", "");
    }
  }

  async function saveSettings() {
    const btn = el("save-settings");
    if (btn) btn.disabled = true;
    setText("settings-status", "保存中…");
    const settings = {
      checkinTimeoutMs: num(val("checkin-timeout"), 15000),
      cliTimeoutMs: num(val("cli-timeout"), 30000),
      browser: {
        kind: val("browser-kind"),
        executablePath: val("browser-exec-path").trim(),
      },
      remote: {
        sshHost: val("remote-ssh-host").trim(),
        localPort: num(val("remote-local-port"), 13431),
        remotePort: num(val("remote-remote-port"), 3431),
        baseUrl: val("remote-base-url").trim(),
        connect: !!(el("remote-connect") && el("remote-connect").checked),
        timeoutMs: num(val("remote-timeout"), 15000),
      },
      // host:port only; any `user:pass` in the field is lifted into proxyAuth.
      proxyUrl: proxyDisplay(val("proxy-url")),
    };
    const body = { settings };
    const tokenValue = val("remote-token").trim();
    if (tokenValue) body.remoteToken = tokenValue;
    else if (state.clearRemoteToken) body.clearRemoteToken = true;
    const proxyAuthValue = val("proxy-auth").trim() || splitProxyAuth(val("proxy-url"));
    if (proxyAuthValue) body.proxyAuth = proxyAuthValue;
    else if (state.clearProxyAuth) body.clearProxyAuth = true;
    try {
      const data = await api("api/settings", { method: "PUT", body });
      state.settings = (data && data.settings) || settings;
      state.hasRemoteToken = !!(data && data.hasRemoteToken);
      state.clearRemoteToken = false;
      if (data && typeof data.hasProxyAuth === "boolean") state.hasProxyAuth = data.hasProxyAuth;
      else if (body.proxyAuth) state.hasProxyAuth = true;
      else if (body.clearProxyAuth) state.hasProxyAuth = false;
      state.clearProxyAuth = false;
      setVal("remote-token", "");
      setVal("proxy-auth", "");
      fillSettings(state.settings);
      updateRemoteTokenState();
      updateProxyAuthState();
      state.settingsSnapshot = captureFormSnapshot("settings-form");
      setText("settings-status", "已保存。");
      toast("设置已保存");
    } catch (err) {
      setText("settings-status", "");
      toast((err && err.message) || "保存设置失败", true);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Capture drafts (待确认采集草稿)
  // ---------------------------------------------------------------------------
  // The companion extension no longer commits a capture directly: an unknown or
  // unregistered origin yields a draft (with each field's source path) that the
  // user confirms here. Only after "确认入库" does the site exist.
  async function loadDrafts() {
    try {
      const data = await api("api/sites/drafts");
      state.drafts = Array.isArray(data && data.drafts)
        ? data.drafts.filter((d) => d && typeof d === "object")
        : [];
    } catch {
      // A failed draft read must never sink the dashboard; just show none.
      state.drafts = [];
    }
    renderDrafts();
  }

  function renderDrafts() {
    const banner = el("drafts-banner");
    if (!banner) return;
    const n = (state.drafts || []).length;
    banner.hidden = n === 0;
    if (n) setText("drafts-banner-text", `有 ${n} 个待确认的采集草稿`);
  }

  function draftFieldsList(draft) {
    const fields = Array.isArray(draft.fields) ? draft.fields : [];
    if (!fields.length) return h("p", { class: "muted", text: "未捕获到可用字段。" });
    const list = h("ul", { class: "draft-fields" });
    for (const f of fields) {
      list.append(
        h(
          "li",
          { class: "draft-field" },
          h("code", { text: String(f.key || "?") }),
          h("span", { class: "draft-arrow muted", text: " ← " }),
          h("span", { class: "draft-path", text: String(f.sourcePath || "未知来源") }),
          h("span", { class: "draft-presence muted", text: f.present === false ? "（未捕获到值）" : "" }),
        ),
      );
    }
    return list;
  }

  // Mirrors the site-type options in `#wz-siteType` / `#edit-siteType`
  // (page/app.html); keep the order in sync with those selects.
  const DRAFT_SITE_TYPES = [
    ["new-api", "new-api"],
    ["new-api-session", "new-api-session（Cookie 刷新换 Bearer）"],
    ["toter", "toter（go.toter.me 自定义）"],
    ["xingchiapi", "xingchiapi（/api/v1 Bearer）"],
    ["one-api", "one-api"],
    ["veloera", "veloera"],
    ["sub2api", "sub2api"],
    ["custom", "custom"],
  ];

  function draftSiteTypeSelect(current) {
    const ids = DRAFT_SITE_TYPES.map(([value]) => value);
    const selected = ids.includes(String(current || "")) ? String(current) : "new-api";
    const select = h("select", {});
    for (const [value, label] of DRAFT_SITE_TYPES) {
      select.append(h("option", { value, text: label }));
    }
    select.value = selected;
    return select;
  }

  function draftCard(draft) {
    const id = String(draft.id || "");
    const card = h("div", { class: "draft-card" });
    const typeSelect = draftSiteTypeSelect(draft.siteType);
    card.append(
      h("div", { class: "draft-head" },
        h("h3", { text: String(draft.name || draft.origin || id) }),
        h("code", { class: "site-id", text: id }),
      ),
      h("p", { class: "site-origin", text: String(draft.origin || "") }),
      draftFieldsList(draft),
    );
    const accept = h("button", { class: "btn primary", type: "button", text: "确认入库" });
    const discard = h("button", { class: "btn ghost", type: "button", text: "丢弃" });
    accept.addEventListener("click", () =>
      runAction(accept, () => resolveDraft(id, true, typeSelect.value)),
    );
    discard.addEventListener("click", () => runAction(discard, () => resolveDraft(id, false)));
    card.append(
      h(
        "div",
        { class: "row" },
        h("label", { class: "field inline" }, h("span", { text: "站点类型" }), typeSelect),
        accept,
        discard,
      ),
    );
    return card;
  }

  async function openDraftDialog() {
    const body = el("draft-dialog-body");
    if (!body) return;
    body.replaceChildren();
    const drafts = state.drafts || [];
    if (!drafts.length) {
      body.append(h("p", { class: "muted", text: "当前没有待确认的草稿。" }));
    } else {
      for (const d of drafts) body.append(draftCard(d));
    }
    openDialog("draft-dialog");
  }

  async function resolveDraft(id, accept, siteType) {
    if (accept) {
      await api(`api/sites/drafts/${siteEnc(id)}/confirm`, {
        method: "POST",
        body: { siteType: String(siteType || "new-api") },
      });
      toast("草稿已入库");
    } else {
      await api(`api/sites/drafts/${siteEnc(id)}`, { method: "DELETE" });
      toast("已丢弃草稿");
    }
    await loadDrafts();
    if (!(state.drafts || []).length) closeDialog("draft-dialog");
    else await openDraftDialog();
    if (accept) await refreshAll(true);
  }

  // ---------------------------------------------------------------------------
  // Logs
  // ---------------------------------------------------------------------------
  async function loadLogs() {
    try {
      const data = await api("api/logs", { query: { limit: 300 } });
      state.logs = Array.isArray(data && data.logs) ? data.logs : [];
      state.logsLoaded = true;
      renderLogs();
    } catch (err) {
      toast((err && err.message) || "读取日志失败", true);
    }
  }

  function renderLogs() {
    const list = el("log-list");
    if (!list) return;
    const filter = val("log-filter").trim().toLowerCase();
    const level = val("log-level");
    const items = state.logs.filter((entry) => {
      if (!entry) return false;
      if (level && entry.level !== level) return false;
      if (!filter) return true;
      const hay = [entry.event, entry.message, entry.siteId, entry.level]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      return hay.includes(filter);
    });
    list.replaceChildren();
    const empty = el("logs-empty");
    if (empty) empty.hidden = items.length > 0;
    for (const entry of items) {
      const siteId = entry.siteId ? String(entry.siteId) : "";
      list.append(
        h(
          "li",
          { class: "log-item level-" + (entry.level || "info") },
          h(
            "div",
            { class: "log-head" },
            h("time", { class: "log-time", text: formatTs(entry.ts) }),
            h("span", { class: "log-level", text: String(entry.level || "info") }),
            h("code", { class: "log-event", text: String(entry.event || "") }),
            siteId ? h("span", { class: "log-site", text: siteId }) : null,
          ),
          h("p", { class: "log-message", text: String(entry.message || "") }),
        ),
      );
    }
  }

  // ---------------------------------------------------------------------------
  // Tabs
  // ---------------------------------------------------------------------------
  function selectTab(name) {
    const tabs = document.querySelectorAll(".tab");
    for (const btn of tabs) {
      const is = btn.dataset.tab === name;
      btn.classList.toggle("is-active", is);
      btn.setAttribute("aria-selected", is ? "true" : "false");
      btn.tabIndex = is ? 0 : -1;
    }
    for (const [panel, tab] of [
      ["panel-sites", "sites"],
      ["panel-settings", "settings"],
      ["panel-logs", "logs"],
    ]) {
      const node = el(panel);
      if (node) node.hidden = tab !== name;
    }
    if (name === "settings") {
      loadSettings();
      loadExtensionStatus();
    }
    if (name === "logs") loadLogs();
  }

  // ---------------------------------------------------------------------------
  // Data refresh
  // ---------------------------------------------------------------------------
  async function loadProviders() {
    try {
      const data = await api("api/magpie/providers");
      const list = Array.isArray(data && data.providers) ? data.providers : [];
      state.providerIds = new Set(list.map((p) => String(p && p.id)));
    } catch {
      state.providerIds = new Set();
    }
  }

  async function refreshAll(quiet) {
    if (!API_TOKEN) return false;
    if (!quiet) setConn("刷新中…", "pending");
    // INVARIANT: this only rebuilds the read-only dashboard regions (counts,
    // warnings, site list, logs). It must never rebuild or close a form inside
    // an OPEN dialog (add/edit/settings), so a background recovery refresh
    // preserves the user's unsaved input and any open popup. Keep it that way.
    try {
      const data = await api("api/overview");
      state.overview = data || null;
      state.sites = Array.isArray(data && data.sites)
        ? data.sites.filter((s) => s && typeof s === "object")
        : [];
      state.counts = (data && data.counts) || null;
      state.warnings = Array.isArray(data && data.warnings) ? data.warnings : [];
      state.recentLogs = Array.isArray(data && data.logs) ? data.logs : [];
      renderDate();
      renderWarnings();
      renderCounts();
      renderSites();
      // Pending capture drafts are a best-effort extra; never block the dashboard.
      loadDrafts().catch(() => {});
      // Provider membership is a best-effort extra: never block the dashboard
      // on a slow/missing Magpie CLI.
      loadProviders()
        .then(() => {
          if (state.sites.length) renderSites();
        })
        .catch(() => {});
      if (state.logsLoaded) renderLogs();
      setConnState(CONN.OK);
      const sub = el("overview-sub");
      if (sub) {
        const c = state.counts || {};
        sub.textContent = `共 ${formatNumber(Number.isFinite(c.sites) ? c.sites : state.sites.length)} 个站点 · 最近日志 ${state.recentLogs.length} 条`;
      }
      return true;
    } catch (err) {
      if (isAuthError(err)) {
        // api() already raised the reconnect banner; just settle the state.
        enterDisconnected();
        return false;
      }
      if (isUnreachable(err)) {
        // api() already started the health poll; keep the dashboard calm.
        enterReconnecting();
        return false;
      }
      setConnState(CONN.FAILED);
      if (!quiet) toast((err && err.message) || "无法连接本地 Service", true);
      return false;
    }
  }

  async function manualRefresh() {
    if (!API_TOKEN) {
      try {
        await openSession();
      } catch (err) {
        // The Service is restarting or the nonce is spent; the state machine —
        // never a reload — handles recovery.
        if (isAuthError(err)) enterDisconnected();
        else enterReconnecting();
        return;
      }
    }
    await refreshAll();
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------
  function bindEvents() {
    applyTheme(currentTheme);

    const themeBtn = el("theme-toggle");
    if (themeBtn) {
      themeBtn.addEventListener("click", () => applyTheme(currentTheme === "dark" ? "light" : "dark"));
    }

    // The reconnect banner is the ONLY reload entry point (user-initiated).
    const reconnectBtn = el("session-reconnect");
    if (reconnectBtn) reconnectBtn.addEventListener("click", onReconnectClick);

    const refreshBtn = el("refresh");
    if (refreshBtn) refreshBtn.addEventListener("click", () => runAction(refreshBtn, manualRefresh));

    const addBtn = el("add-site");
    if (addBtn) addBtn.addEventListener("click", openAddDialog);

    const siteSearch = el("site-search");
    if (siteSearch) siteSearch.addEventListener("input", renderSites);
    const siteModeFilter = el("site-mode-filter");
    if (siteModeFilter) siteModeFilter.addEventListener("change", renderSites);
    const siteStatusFilter = el("site-status-filter");
    if (siteStatusFilter) {
      siteStatusFilter.addEventListener("change", () => {
        state.siteQuickFilter = "all";
        renderCounts();
        renderSites();
      });
    }
    for (const id of ["clear-site-filters", "clear-site-filters-empty"]) {
      const clear = el(id);
      if (clear) clear.addEventListener("click", clearSiteFilters);
    }

    const discoverBtn = el("discover-btn");
    if (discoverBtn) discoverBtn.addEventListener("click", () => runAction(discoverBtn, runDiscover));

    const urlInput = el("discover-url");
    if (urlInput) {
      urlInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          if (discoverBtn) runAction(discoverBtn, runDiscover);
        }
      });
    }

    const originInput = el("wz-origin");
    if (originInput) {
      originInput.addEventListener("input", () => {
        const createBtn = el("create-draft");
        if (createBtn && !wizard.draft) createBtn.disabled = !val("wz-origin").trim();
      });
    }

    const createBtn = el("create-draft");
    if (createBtn) createBtn.addEventListener("click", () => runAction(createBtn, createDraft));

    const finalSaveBtn = el("final-save");
    if (finalSaveBtn) finalSaveBtn.addEventListener("click", () => runAction(finalSaveBtn, finalSave));

    const backBtn = el("back-step1");
    if (backBtn) {
      backBtn.addEventListener("click", () => {
        updateStepChips(1);
        const step1 = el("wizard-step1");
        const step2 = el("wizard-step2");
        if (step1) step1.hidden = false;
        if (step2) step2.hidden = true;
        const cb = el("create-draft");
        if (cb) {
          cb.disabled = false;
          cb.textContent = "保存草稿修改并继续";
        }
      });
    }

    const finalDeploy = el("final-deploy");
    const finalMode = el("final-mode");
    if (finalDeploy) finalDeploy.addEventListener("change", updateFinalHint);
    if (finalMode) finalMode.addEventListener("change", updateFinalHint);

    const editForm = el("edit-form");
    if (editForm) {
      editForm.addEventListener("submit", (ev) => {
        ev.preventDefault();
        runAction(el("save-edit"), saveEdit);
      });
    }

    const deleteEdit = el("delete-edit");
    if (deleteEdit) {
      deleteEdit.addEventListener("click", () => {
        if (!state.editId) return;
        runAction(deleteEdit, () => doDelete(state.editId), (err) => {
          setText("edit-status", (err && err.message) || "删除失败");
          // Ask the confirmation dialog's own toast path to report the reason.
          toast((err && err.message) || "删除失败", true);
          return true;
        });
      });
    }

    const settingsForm = el("settings-form");
    if (settingsForm) {
      settingsForm.addEventListener("submit", (ev) => {
        ev.preventDefault();
        saveSettings();
      });
    }

    bindExtensionPanel();

    const clearToken = el("clear-remote-token");
    if (clearToken) {
      clearToken.addEventListener("click", () => {
        state.clearRemoteToken = !state.clearRemoteToken;
        updateRemoteTokenState();
      });
    }

    const clearProxyAuth = el("clear-proxy-auth");
    if (clearProxyAuth) {
      clearProxyAuth.addEventListener("click", () => {
        state.clearProxyAuth = !state.clearProxyAuth;
        updateProxyAuthState();
      });
    }

    const draftsOpen = el("drafts-open");
    if (draftsOpen) draftsOpen.addEventListener("click", () => runAction(draftsOpen, openDraftDialog));

    const logsRefresh = el("logs-refresh");
    if (logsRefresh) logsRefresh.addEventListener("click", () => runAction(logsRefresh, loadLogs));
    const logFilter = el("log-filter");
    if (logFilter) logFilter.addEventListener("input", renderLogs);
    const logLevel = el("log-level");
    if (logLevel) logLevel.addEventListener("change", renderLogs);

    for (const btn of document.querySelectorAll(".tab")) {
      btn.addEventListener("click", () => selectTab(btn.dataset.tab));
      btn.addEventListener("keydown", (ev) => {
        if (ev.key === "ArrowRight" || ev.key === "ArrowLeft") {
          ev.preventDefault();
          const tabs = Array.from(document.querySelectorAll(".tab"));
          const idx = tabs.indexOf(btn);
          const next = tabs[(idx + (ev.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length];
          if (next) {
            next.focus();
            selectTab(next.dataset.tab);
          }
        }
      });
    }

    for (const btn of document.querySelectorAll("[data-close]")) {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-close");
        if (id === "add-dialog") requestCloseAdd();
        else closeDialog(id);
      });
    }

    const addDialog = el("add-dialog");
    if (addDialog) {
      addDialog.addEventListener("cancel", (ev) => {
        ev.preventDefault();
        requestCloseAdd();
      });
    }
    for (const id of ["add-dialog", "token-dialog", "cred-dialog", "draft-dialog"]) {
      const d = el(id);
      if (d) d.addEventListener("close", clearTransientKeys);
    }

    // Escape inside the confirm dialog must resolve as "cancel", not leave the
    // promise pending.
    const confirmDialog = el("confirm-dialog");
    if (confirmDialog) {
      confirmDialog.addEventListener("cancel", (ev) => {
        ev.preventDefault();
        closeDialog("confirm-dialog");
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Boot
  // ---------------------------------------------------------------------------
  async function boot() {
    bindEvents();
    setConnState(CONN.CONNECTING);
    renderCounts();
    renderDate();
    try {
      await openSession();
    } catch (err) {
      // A host restart commonly lands between page load and this handshake. We
      // never reload: classify and let the state machine (or the user) recover.
      if (isAuthError(err)) enterDisconnected();
      else enterReconnecting();
      return;
    }
    await refreshAll();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
