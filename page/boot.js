(() => {
  const el = (id) => document.getElementById(id);
  const status = el("status");
  const zh = {
    connecting: "正在连接公益站中心服务…",
    failed: "连接失败",
    invalidPort: "公益站中心 Service 端口无效",
    remote: "请在 Magpie 桌面窗口或 magpie web 中打开本页；独立浏览器访问时需本机 Service 已启动。",
    fallback: "如果页面没有自动打开，把下面的地址复制到本机浏览器：",
  };
  const en = {
    connecting: "Connecting to Welfare Hub…",
    failed: "Could not connect",
    invalidPort: "Invalid Welfare Hub service port.",
    remote: "Open this page in the Magpie window or magpie web; a standalone browser needs the local service running.",
    fallback: "If the page does not open, copy this address into a browser on this computer:",
  };
  let text = zh;
  function applyTheme(theme) {
    const lang = String(theme?.lang || "zh").toLowerCase().replaceAll("_", "-");
    text = lang.startsWith("zh") ? zh : en;
    document.documentElement.lang = lang.startsWith("zh") ? "zh-Hans" : "en";
    el("title").textContent = lang.startsWith("zh") ? "公益站中心" : "Welfare Hub";
    status.textContent = text.connecting;
    if (theme && typeof theme.dark === "boolean") {
      document.documentElement.dataset.theme = theme.dark ? "dark" : "light";
    }
  }
  (async () => {
    const theme = await window.magpie?.ready;
    applyTheme(theme);
    window.magpie?.onTheme?.(applyTheme);
    const config = (await window.magpie?.options?.get?.()) || {};
    const port = Number(config.port ?? 4391);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(text.invalidPort);
    let service = window.magpie?.service;
    let localFallback = "";
    if (!service) {
      const host = String(location.hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
      const local = !host || host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host);
      if (!local) { status.textContent = text.remote; return; }
      service = `http://127.0.0.1:${port}/`;
      localFallback = service;
    }
    const url = new URL(service, location.href);
    url.searchParams.set("uiOrigin", url.origin);
    if (theme) {
      url.searchParams.set("theme", theme.dark ? "dark" : "light");
      if (theme.lang) url.searchParams.set("lang", theme.lang);
    }
    if (localFallback) {
      setTimeout(() => {
        status.textContent = text.fallback;
        const field = el("service-url");
        field.value = localFallback;
        field.addEventListener("click", () => field.select());
        el("fallback").hidden = false;
      }, 4000);
    }
    location.replace(url.href);
  })().catch((error) => {
    status.textContent = `${text.failed}: ${String(error?.message || error)}`;
  });
})();
