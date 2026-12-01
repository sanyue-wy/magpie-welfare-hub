"use strict";

/*
 * Mirror of the Service's origin rule, so the wizard can point at the field
 * instead of sending a POST that is certain to fail with `invalid_origin`.
 *
 * https anywhere; http only for loopback. Keep in sync with
 * `src/shared/validate.ts` (parseHttpUrl + isPrivateHost). Loaded as a classic
 * script in the browser and imported for its side effect in `bun test`.
 */
(function (root) {
  function originIssue(raw) {
    var url;
    try {
      url = new URL(String(raw == null ? "" : raw).trim());
    } catch {
      return "Origin 不是合法 URL";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return "Origin 只支持 http / https";
    if (url.protocol === "https:") return "";
    var host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
    var loopback = host === "localhost" || host === "::1" || /^127\./.test(host);
    return loopback ? "" : "为保护 API Key，站点必须使用 https（仅本机回环地址允许 http 调试）";
  }

  root.welfareOriginIssue = originIssue;
})(typeof globalThis !== "undefined" ? globalThis : this);
