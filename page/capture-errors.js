"use strict";

/*
 * Pure mapping from a browser-capture error code to the text the page shows.
 *
 * Loaded as a classic script in the browser (attaches to globalThis) and
 * imported for its side effect in `bun test`, so the mapping is asserted
 * directly without a fake DOM. No DOM access, no async, no imports.
 */
(function (root) {
  var MESSAGES = {
    browser_still_open: {
      status: "登录浏览器仍在运行，Cookie 数据库被占用。",
      hint: "请关闭登录窗口，或点「结束登录浏览器」后重新读取。",
    },
    cookie_db_unreadable: {
      status: "读不到专用 Profile 的 Cookie 数据库。",
      hint: "请确认已用插件打开的窗口完成登录，并完全关闭该窗口。",
    },
    dpapi_failed: {
      status: "Windows DPAPI 无法解开 Cookie 密钥。",
      hint: "请确认与登录时使用同一 Windows 用户，然后重新登录。",
    },
    no_matching_host: {
      status: "Cookie 中没有当前站点的条目。",
      hint: "可能未登录成功，或登录落在了其他域名；请重新登录该站点。",
    },
    v20_app_bound_encryption: {
      status: "登录 Cookie 使用 v20（App-Bound Encryption），无法离线解密。",
      hint: "请改用粘贴 cURL / fetch，或浏览器伴侣扩展导入。",
    },
    session_cookie_not_persisted: {
      status: "站点只有 cf_clearance 等非登录 Cookie，登录态未落盘。",
      hint: "该站登录 Cookie 是纯会话 Cookie；请改用粘贴 cURL / fetch。",
    },
    no_credential_captured: {
      status: "没有捕获到可用的登录凭据（已保留原有凭据）。",
      hint: "请确认登录窗口里已登录成功，再关闭窗口重新读取。",
    },
  };

  function captureErrorHint(code, fallback) {
    var known = MESSAGES[String(code || "")];
    if (known) return { status: known.status, hint: known.hint, known: true };
    return {
      status: fallback ? String(fallback) : "读取 Cookie 失败。",
      hint: "",
      known: false,
    };
  }

  // ---------------------------------------------------------------------------
  // Transport / Service error classification and proxy display (pure)
  // ---------------------------------------------------------------------------
  // Mirrors the locked front-end contract for `/api/*` responses:
  //   - local Service unreachable: status 0, or any 5xx that carries NO local
  //     error.code (e.g. a Magpie-proxy non-JSON 502/503);
  //   - upstream failure: HTTP 502 + upstream_unreachable / upstream_timeout /
  //     refresh_transient — NEVER classified as "unreachable";
  //   - refresh lock timeout: HTTP 409 + refresh_busy — NEVER "unreachable".
  // A 5xx that does carry a local code (e.g. balance_failed) is "other": the
  // Service answered, so it is never a local reconnect.
  var UPSTREAM_CODES = {
    upstream_unreachable: true,
    upstream_timeout: true,
    refresh_transient: true,
  };

  function apiErrorKind(status, code) {
    var s = Number(status);
    var c = code == null ? "" : String(code);
    if (c === "service_unreachable" || s === 0 || (s >= 500 && !c)) return "unreachable";
    if (s === 502 && UPSTREAM_CODES[c]) return "upstream";
    if (s === 409 && c === "refresh_busy") return "refresh_busy";
    return "other";
  }

  // Reduce any proxy value (a full URL, `user:pass@host:port`, or a bare
  // `host:port`) to just `host:port`. `URL.host` never contains userinfo, so an
  // account/password pasted into a proxy field can never reach the DOM, a log
  // or a request body through this helper. Invalid input yields "".
  function proxyDisplay(value) {
    var raw = String(value == null ? "" : value).trim();
    if (!raw) return "";
    var url;
    try {
      url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : "http://" + raw);
    } catch (err) {
      return "";
    }
    return url.host || "";
  }

  root.welfareCaptureHint = captureErrorHint;
  root.welfareCaptureMessages = MESSAGES;
  root.welfareApiErrorKind = apiErrorKind;
  root.welfareProxyDisplay = proxyDisplay;
})(typeof globalThis !== "undefined" ? globalThis : this);
