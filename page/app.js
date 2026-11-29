"use strict";

(() => {
  const nonceMeta = document.querySelector('meta[name="welfare-nonce"]');
  const PAGE_NONCE = (nonceMeta && nonceMeta.content && nonceMeta.content !== "__PLUGIN_NONCE__")
    ? nonceMeta.content
    : "";
  // Only a short-lived session token lives in memory; the long-lived master
  // token is never written into the page.
  let API_TOKEN = "";

  const state = {
    sites: [],
    counts: null,
    today: "",
    settings: null,
    hasRemoteToken: false,
    env: null,
    providers: [],
    logs: [],
  };

  // ---------- tiny DOM helper ----------
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "class") el.className = v;
        else if (k === "text") el.textContent = v;
        else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
        else if (k === "dataset") Object.assign(el.dataset, v);
        else el.setAttribute(k, String(v));
      }
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  let toastTimer = 0;
  function toast(message, bad = false) {
    const box = document.getElementById("toast");
    box.textContent = String(message);
    box.classList.toggle("bad", !!bad);
    box.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => box.classList.remove("show"), bad ? 6500 : 3800);
  }

  // Under magpie web the page is served through a path-prefixed proxy such as
  // /_magpie/plugin/<id>/_magpie/service/. Resolve every API/asset URL relative
  // to this directory so it stays on the proxy in web mode and at / in desktop.
  const APP_BASE = new URL("./", location.href);
  function apiUrl(path) {
    return new URL(String(path).replace(/^\/+/, ""), APP_BASE);
  }

  async function openSession() {
    if (!PAGE_NONCE) throw new Error("页面 nonce 缺失，请刷新");
    const res = await fetch(apiUrl("api/session"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ nonce: PAGE_NONCE }),
      credentials: "omit",
      redirect: "error",
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok || !data.token) {
      throw new Error(data?.error?.message || `会话握手失败 HTTP ${res.status}`);
    }
    API_TOKEN = String(data.token);
  }

  async function api(path, opts = {}) {
    const url = apiUrl(path);
    if (opts.query) for (const [k, v] of Object.entries(opts.query)) if (v !== undefined) url.searchParams.set(k, v);
    const headers = { "X-Plugin-Token": API_TOKEN };
    let body;
    if (opts.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
    const res = await fetch(url, {
      method: opts.method || "GET",
      headers,
      body,
      credentials: "omit",
      redirect: "error",
    });
    let data = {};
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const err = new Error(data?.error?.message || `HTTP ${res.status}`);
      err.detail = data?.error;
      throw err;
    }
    return data;
  }

  async function run(btn, label, fn) {
    const original = btn.textContent;
    btn.disabled = true;
    btn.textContent = "处理中…";
    try {
      const result = await fn();
      const message = result?.message || "完成";
      toast(`${label}：${message}`);
      await loadAll();
    } catch (err) {
      const detail = err?.detail?.detail;
      const extra = detail?.retryAfter ? `（${detail.retryAfter} 秒后可再试）` : "";
      toast(`${label}失败：${err.message}${extra}`, true);
    } finally {
      btn.disabled = false;
      btn.textContent = original;
    }
  }

  // ---------- theme ----------
  const themeQuery = new URLSearchParams(location.search).get("theme");
  const storedTheme = (() => { try { return localStorage.getItem("welfare-theme"); } catch { return null; } })();
  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem("welfare-theme", theme); } catch {}
  }
  applyTheme(
    themeQuery === "dark" || themeQuery === "light"
      ? themeQuery
      : storedTheme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
  );

  // ---------- rendering ----------
  const money = (n) => (n === null || n === undefined || Number.isNaN(Number(n)) ? "—" : `$${Number(n).toFixed(4)}`);
  const signed = (n) => (n === null || n === undefined ? "—" : `${n >= 0 ? "+" : ""}$${Number(n).toFixed(4)}`);

  function badge(text, kind = "") {
    return h("span", { class: `badge ${kind}` }, text);
  }

  function renderCounts() {
    const c = state.counts || {};
    const box = document.getElementById("counts");
    box.replaceChildren(
      tile(c.sites ?? 0, "公益站"),
      tile(c.healthy ?? 0, "24h 测活健康"),
      tile(c.remoteEligible ?? 0, "可推送远端"),
      tile(c.checkedToday ?? 0, "今日已签"),
      tile(c.failedToday ?? 0, "今日失败"),
      tile(c.autoSites ?? 0, "http_auto"),
    );
    const summary = document.getElementById("today-summary");
    summary.replaceChildren(
      h("p", { class: "muted" }, `UTC+8 日期：${state.today || "—"}`),
      h("p", null, `共 ${state.sites.length} 个站点，${state.sites.filter((s) => s.hasKey).length} 个已保存 Key。`),
      h("p", { class: "small muted" }, "余额为最近一次拉取的快照；点击站点卡片里的“余额”实时刷新。"),
    );
    renderLogs(document.getElementById("overview-logs"), state.logs.slice(0, 12));
  }

  function tile(num, label) {
    return h("div", { class: "tile" }, h("div", { class: "num" }, String(num)), h("div", { class: "lab" }, label));
  }

  function renderLogs(container, logs) {
    container.replaceChildren();
    if (!logs.length) {
      container.append(h("li", { class: "muted" }, "暂无日志"));
      return;
    }
    for (const entry of logs) {
      container.append(
        h("li", null,
          h("time", null, new Date(entry.ts).toLocaleTimeString()),
          h("span", { class: `lvl-${entry.level}` }, `[${entry.event}] ${entry.message}`),
        ),
      );
    }
  }

  function siteHead(site) {
    const badges = h("div", { class: "badges" },
      badge(site.proto, "accent"),
      badge(site.siteType),
      badge(site.deployTarget, site.deployTarget === "both" ? "warn" : ""),
      badge(`签到 ${site.checkinMode}`, site.checkinMode === "http_auto" ? "accent" : ""),
      badge(site.hasKey ? "已存 Key" : "缺 Key", site.hasKey ? "ok" : "bad"),
    );
    if (site.health) {
      badges.append(
        badge(site.health.healthy ? "24h 健康" : "未测活/不健康", site.health.healthy ? "ok" : "bad"),
        badge(site.health.zeroed ? "已归零" : `模型 ${site.health.models?.length ?? 0}`, site.health.zeroed ? "bad" : ""),
      );
    }
    if (site.checkin) {
      const st = site.checkin.status;
      badges.append(
        badge(st === "ok" ? "今日已签" : st === "fail" ? "今日失败" : "今日未签", st === "ok" ? "ok" : st === "fail" ? "bad" : ""),
        badge(`连续 ${site.checkin.streak} 天`, site.checkin.streak > 0 ? "accent" : ""),
      );
    }
    const title = h("div", { class: "site-title" },
      h("strong", null, site.name),
      h("span", { class: "small muted" }, site.id),
      h("a", { href: site.origin, target: "_blank", rel: "noopener noreferrer", class: "small" }, "打开官网 ↗"),
    );
    const meta = h("div", { class: "site-meta" }, `${site.baseUrl} · remoteId: ${site.remoteId}`);
    return h("div", { class: "site-head" }, h("div", null, title, meta, badges));
  }

  function balanceLine(site) {
    if (!site.balance) return h("p", { class: "small muted" }, "余额：尚未拉取");
    const b = site.balance;
    return h("p", { class: "small" },
      `余额 ${money(b.remainingUsd)} · 已用 ${money(b.usedUsd)} · 今日 ${signed(b.todayChangeUsd)}`,
      h("span", { class: "muted" }, `  (${new Date(b.fetchedAt).toLocaleString()})`),
    );
  }

  function actionButton(label, cls, handler) {
    return h("button", { class: `btn tiny ${cls || ""}`, type: "button", onclick: handler }, label);
  }

  function siteCard(site, mode) {
    const actions = h("div", { class: "actions" });

    if (mode === "sites") {
      actions.append(
        actionButton("刷新余额", "", (e) => run(e.currentTarget, "刷新余额", async () => {
          const data = await api(`/api/sites/${site.id}/balance`);
          return { message: `${money(data.balance.remainingUsd)}（今日 ${signed(data.balance.todayChangeUsd)}）` };
        })),
        actionButton("Token 列表", "", (e) => run(e.currentTarget, "读取 Token", async () => {
          const data = await api(`/api/sites/${site.id}/tokens`);
          renderTokenDialog(data.tokens, site);
          return { message: `已脱敏展示 ${data.tokens.length} 个 Token` };
        })),
        actionButton("编辑", "", (e) => openSiteDialog(site)),
        actionButton("删除", "danger", async (e) => {
          if (!confirm(`删除站点 ${site.id}？会同时删除本地保存的 Key。`)) return;
          await run(e.currentTarget, "删除站点", async () => {
            await api(`/api/sites/${site.id}`, { method: "DELETE" });
            return { message: "已删除" };
          });
        }),
      );
    } else if (mode === "checkin") {
      actions.append(
        actionButton("dryRun（只读）", "", (e) => run(e.currentTarget, "dryRun", async () => {
          const data = await api(`/api/sites/${site.id}/checkin`, { method: "POST", body: { dryRun: true } });
          return { message: data.result.message };
        })),
        actionButton("执行签到", "primary", async (e) => {
          if (!confirm(`对 ${site.name} 执行真实 HTTP 签到？\n（如果站点有 JS 挑战，请保持 manual_only）`)) return;
          await run(e.currentTarget, "执行签到", async () => {
            const data = await api(`/api/sites/${site.id}/checkin`, { method: "POST", body: { dryRun: false } });
            return { message: data.result.message };
          });
        }),
        actionButton("人工打卡", "", (e) => {
          const note = prompt("人工打卡备注（可留空）：", "") ?? "";
          run(e.currentTarget, "人工打卡", async () => {
            const data = await api(`/api/sites/${site.id}/manual-checkin`, { method: "POST", body: { note } });
            return { message: `${data.result.message}，连续 ${data.result.streak} 天` };
          });
        }),
      );
    } else if (mode === "probe") {
      actions.append(
        actionButton("拉取模型", "", (e) => run(e.currentTarget, "拉取模型", async () => {
          const data = await api(`/api/sites/${site.id}/models`, { method: "POST", body: {} });
          return { message: `模型 ${data.models.length} 个` };
        })),
        actionButton("最小探活", "primary", async (e) => {
          const model = prompt("探活模型（留空用列表第一个）：", "");
          if (model === null) return;
          if (!confirm("最小 Token 探活会消耗少量额度，确认继续？")) return;
          await run(e.currentTarget, "探活", async () => {
            const data = await api(`/api/sites/${site.id}/probe`, { method: "POST", body: { confirm: true, model: model || undefined } });
            return { message: data.result.message };
          });
        }),
      );
    } else if (mode === "sync") {
      actions.append(
        actionButton("加入本机 Magpie", "", async (e) => {
          if (!confirm(`把 ${site.id} 加入本机 Magpie Provider？不会改动其他 Provider。`)) return;
          await run(e.currentTarget, "加入 Magpie", async () => {
            await api(`/api/magpie/sites/${site.id}/add`, { method: "POST", body: {} });
            return { message: "已加入" };
          });
        }),
        actionButton("从本机移除", "", async (e) => {
          if (!confirm(`从本机 Magpie 移除 ${site.id}？`)) return;
          await run(e.currentTarget, "移除 Magpie", async () => {
            await api(`/api/magpie/sites/${site.id}`, { method: "DELETE" });
            return { message: "已移除" };
          });
        }),
        actionButton("推送到远端", "primary", async (e) => {
          if (!confirm(`把 ${site.remoteId} 推送到 transfer-station？`)) return;
          await run(e.currentTarget, "远端推送", async () => {
            const data = await api(`/api/remote/sync/${site.id}`, { method: "POST", body: {} });
            return { message: data.result.message };
          });
        }),
        actionButton("从远端移除", "danger", async (e) => {
          if (!confirm(`从远端删除 ${site.remoteId}？预设渠道会被远端拒绝（409）。`)) return;
          await run(e.currentTarget, "远端移除", async () => {
            const data = await api(`/api/remote/sites/${site.id}`, { method: "DELETE" });
            return { message: data.result.message };
          });
        }),
      );
    }

    return h("article", { class: "site-card" },
      siteHead(site),
      balanceLine(site),
      mode === "probe" ? modelsLine(site) : null,
      actions,
    );
  }

  function modelsLine(site) {
    const models = site.health?.models || [];
    return h("p", { class: "small muted" },
      models.length ? `模型：${models.slice(0, 8).join(", ")}${models.length > 8 ? ` … 共 ${models.length}` : ""}` : "模型：尚未拉取",
      site.health?.lastOkAt ? ` · 最近成功 ${new Date(site.health.lastOkAt).toLocaleString()}` : "",
      site.health?.lastError ? ` · 最近错误 ${site.health.lastError}` : "",
    );
  }

  function renderSitesList() {
    const list = document.getElementById("sites-list");
    list.replaceChildren();
    if (!state.sites.length) {
      list.append(h("div", { class: "empty" }, "还没有公益站。点击“新增公益站”或用模板导入。"));
      return;
    }
    for (const site of state.sites) list.append(siteCard(site, "sites"));
  }

  function renderCheckinList() {
    const list = document.getElementById("checkin-list");
    list.replaceChildren();
    if (!state.sites.length) {
      list.append(h("div", { class: "empty" }, "还没有公益站。"));
      return;
    }
    for (const site of state.sites) list.append(siteCard(site, "checkin"));
  }

  function renderProbeList() {
    const list = document.getElementById("probe-list");
    list.replaceChildren();
    if (!state.sites.length) {
      list.append(h("div", { class: "empty" }, "还没有公益站。"));
      return;
    }
    for (const site of state.sites) list.append(siteCard(site, "probe"));
  }

  function renderSyncList() {
    const list = document.getElementById("remote-list");
    list.replaceChildren();
    const eligible = state.sites.filter((s) => s.deployTarget === "remote_only" || s.deployTarget === "both");
    if (!eligible.length) {
      list.append(h("div", { class: "empty" }, "没有 deployTarget 含远端的站点。"));
      return;
    }
    for (const site of eligible) list.append(siteCard(site, "sync"));
  }

  function renderProviders() {
    const box = document.getElementById("providers");
    box.replaceChildren();
    if (!state.providers.length) {
      box.append(h("p", { class: "small muted" }, "尚未读取本机 Provider 列表。"));
      return;
    }
    for (const p of state.providers) {
      box.append(
        h("div", { class: "provider-row" },
          h("div", null,
            h("strong", null, p.name),
            " ",
            h("span", { class: "id" }, p.id),
            " ",
            p.managed ? badge("本插件管理", "accent") : badge("其他 Provider"),
          ),
          h("span", { class: "small muted" }, `${p.enabled ? "● 已启用" : "○ 已关闭"}${p.models ? ` · ${p.models}` : ""}`),
        ),
      );
    }
  }

  function renderEnv() {
    const dl = document.getElementById("env-info");
    dl.replaceChildren();
    const env = state.env || {};
    const rows = [
      ["数据目录", env.dataDir || "—"],
      ["平台", env.platform || "—"],
      ["Bun（当前进程）", env.bun || "无"],
      ["Node", env.node || "无"],
      ["探测到的 Bun", env.detectedBun?.path ? `${env.detectedBun.path}（${env.detectedBun.source}）` : "未找到"],
      ["Magpie", env.magpieVersion || "—"],
      ["插件版本", env.plugin?.version || "—"],
    ];
    for (const [k, v] of rows) dl.append(h("dt", null, k), h("dd", null, v));
  }

  function renderSettings() {
    const form = document.getElementById("settings-form");
    const s = state.settings;
    if (!s) return;
    form.querySelector('[name="probeLimitPerHour"]').value = s.probeLimitPerHour;
    form.querySelector('[name="sshHost"]').value = s.remote.sshHost;
    form.querySelector('[name="localPort"]').value = s.remote.localPort;
    form.querySelector('[name="remotePort"]').value = s.remote.remotePort;
    form.querySelector('[name="baseUrl"]').value = s.remote.baseUrl || "";
    form.querySelector('[name="connect"]').checked = !!s.remote.connect;
    form.querySelector('[name="remoteToken"]').value = "";
    form.querySelector('[name="remoteToken"]').placeholder = state.hasRemoteToken ? "已保存（留空不修改）" : "尚未保存";
  }

  function renderAll() {
    renderCounts();
    renderSitesList();
    renderCheckinList();
    renderProbeList();
    renderSyncList();
    renderProviders();
    renderEnv();
    renderSettings();
  }

  // ---------- dialogs ----------
  function openSiteDialog(site) {
    const dialog = document.getElementById("site-dialog");
    const form = document.getElementById("site-form");
    form.reset();
    form.elements.namedItem("editing").value = site ? site.id : "";
    document.getElementById("site-dialog-title").textContent = site ? `编辑 ${site.name}` : "新增公益站";
    form.elements.namedItem("id").disabled = !!site;
    if (site) {
      for (const key of ["id", "name", "origin", "baseUrl", "siteType", "proto", "checkinMode", "deployTarget", "quotaPerUsd", "remoteId", "checkinPath", "userId"]) {
        const field = form.elements.namedItem(key);
        if (field) field.value = site[key] ?? "";
      }
      if (!site.remoteId) form.elements.namedItem("remoteId").value = site.id;
    }
    dialog.showModal();
  }

  function renderTokenDialog(tokens, site) {
    if (!tokens.length) {
      toast(`${site.id}：没有返回 Token`);
      return;
    }
    const lines = tokens.map((t) => `${t.name || "(未命名)"}  ${t.maskedKey}${t.unlimited ? "  ∞" : ""}`);
    toast(`${site.id} 的 Token（已脱敏）：\n${lines.join("\n")}`);
  }

  async function submitSite(ev) {
    ev.preventDefault();
    const form = document.getElementById("site-form");
    const fd = new FormData(form);
    const editing = String(fd.get("editing") || "");
    const payload = {
      id: editing || String(fd.get("id") || "").trim(),
      name: String(fd.get("name") || "").trim(),
      origin: String(fd.get("origin") || "").trim(),
      baseUrl: String(fd.get("baseUrl") || "").trim() || undefined,
      siteType: String(fd.get("siteType") || "new-api"),
      proto: String(fd.get("proto") || "openai"),
      checkinMode: String(fd.get("checkinMode") || "manual_only"),
      deployTarget: String(fd.get("deployTarget") || ""),
      quotaPerUsd: Number(fd.get("quotaPerUsd") || 500000),
      remoteId: String(fd.get("remoteId") || "").trim() || undefined,
      checkinPath: String(fd.get("checkinPath") || "").trim() || undefined,
      userId: String(fd.get("userId") || "").trim() || undefined,
    };
    const apiKey = String(fd.get("apiKey") || "").trim();
    if (apiKey) payload.apiKey = apiKey;
    if (payload.deployTarget === "both") {
      if (!confirm("本地 IP 与美国远端 IP 同时使用同一公益站 Key，可能触发多 IP 滥用封号。确认继续？")) return;
      payload.confirmMultiIp = true;
    }
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      if (editing) await api(`/api/sites/${editing}`, { method: "PATCH", body: payload });
      else await api("/api/sites", { method: "POST", body: payload });
      document.getElementById("site-dialog").close();
      toast(editing ? "站点已更新" : "站点已创建");
      await loadAll();
    } catch (err) {
      toast(`保存失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function submitImport(ev) {
    ev.preventDefault();
    const form = document.getElementById("import-form");
    const text = String(new FormData(form).get("template") || "").trim();
    if (!text) return toast("请先粘贴模板 JSON", true);
    let template;
    try {
      template = JSON.parse(text);
    } catch {
      return toast("模板不是合法 JSON", true);
    }
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const data = await api("/api/import/template", { method: "POST", body: { template } });
      const r = data.report;
      document.getElementById("import-dialog").close();
      toast(`导入完成：新增 ${r.added.length}，跳过 ${r.skipped.length}`);
      await loadAll();
    } catch (err) {
      toast(`导入失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  async function submitSettings(ev) {
    ev.preventDefault();
    const form = document.getElementById("settings-form");
    const fd = new FormData(form);
    const payload = {
      probeLimitPerHour: Number(fd.get("probeLimitPerHour") || 3),
      remote: {
        sshHost: String(fd.get("sshHost") || "LightsailUS").trim(),
        localPort: Number(fd.get("localPort") || 13431),
        remotePort: Number(fd.get("remotePort") || 3431),
        baseUrl: String(fd.get("baseUrl") || "").trim(),
        connect: fd.get("connect") === "on",
      },
    };
    const remoteToken = String(fd.get("remoteToken") || "").trim();
    if (remoteToken) payload.remoteToken = remoteToken;
    const btn = form.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      const data = await api("/api/settings", { method: "PUT", body: payload });
      state.settings = data.settings;
      state.hasRemoteToken = data.hasRemoteToken;
      toast("设置已保存");
      renderSettings();
    } catch (err) {
      toast(`保存失败：${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  }

  // ---------- loading ----------
  async function loadAll() {
    try {
      const [overview, settingsResp, env] = await Promise.all([
        api("/api/overview"),
        api("/api/settings"),
        api("/api/env"),
      ]);
      state.sites = overview.sites || [];
      state.counts = overview.counts || null;
      state.today = overview.today || "";
      state.logs = overview.logs || [];
      state.settings = settingsResp.settings;
      state.hasRemoteToken = !!settingsResp.hasRemoteToken;
      state.env = env;
      document.getElementById("conn").textContent = "已连接";
      document.getElementById("conn").className = "pill ok";
      renderAll();
    } catch (err) {
      document.getElementById("conn").textContent = "未连接";
      document.getElementById("conn").className = "pill bad";
      toast(`无法连接 Service：${err.message}`, true);
    }
  }

  async function loadLogs() {
    try {
      const data = await api("/api/logs", { query: { limit: 200 } });
      renderLogs(document.getElementById("checkin-logs"), data.logs.filter((l) => /checkin|template|site|remote|probe/.test(l.event)));
    } catch (err) {
      toast(`日志加载失败：${err.message}`, true);
    }
  }

  async function loadProviders() {
    try {
      const data = await api("/api/magpie/providers");
      state.providers = data.providers || [];
      renderProviders();
      toast(`本机 Provider ${state.providers.length} 个`);
    } catch (err) {
      toast(`读取 Provider 失败：${err.message}`, true);
    }
  }

  // ---------- events ----------
  document.querySelectorAll(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("active", t === tab));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tab.dataset.tab}`));
      if (tab.dataset.tab === "checkin") loadLogs();
      if (tab.dataset.tab === "sync" && !state.providers.length) loadProviders().catch(() => {});
    });
  });

  document.getElementById("refresh").addEventListener("click", () => loadAll());
  document.getElementById("theme-toggle").addEventListener("click", () => {
    const next = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
    applyTheme(next);
  });
  document.getElementById("add-site").addEventListener("click", () => openSiteDialog(null));
  document.getElementById("cancel-site").addEventListener("click", () => document.getElementById("site-dialog").close());
  document.getElementById("site-form").addEventListener("submit", submitSite);
  document.getElementById("import-template").addEventListener("click", () => document.getElementById("import-dialog").showModal());
  document.getElementById("cancel-import").addEventListener("click", () => document.getElementById("import-dialog").close());
  document.getElementById("import-form").addEventListener("submit", submitImport);
  document.getElementById("settings-form").addEventListener("submit", submitSettings);
  document.getElementById("refresh-providers").addEventListener("click", loadProviders);
  document.getElementById("refresh-balance").addEventListener("click", () => {
    (async () => {
      let ok = 0;
      let failed = 0;
      for (const site of state.sites.filter((s) => s.hasKey && s.checkinMode !== "none")) {
        try {
          await api(`/api/sites/${site.id}/balance`);
          ok++;
        } catch {
          failed++;
        }
      }
      toast(`余额刷新：成功 ${ok}，失败 ${failed}`, failed > 0);
      await loadAll();
    })();
  });
  document.getElementById("open-settings").addEventListener("click", () => {
    document.querySelector('.tab[data-tab="settings"]').click();
  });
  document.getElementById("sync-all").addEventListener("click", async (e) => {
    const eligible = state.sites.filter((s) => (s.deployTarget === "remote_only" || s.deployTarget === "both") && s.health?.healthy);
    if (!eligible.length) return toast("没有 24h 内健康且 deployTarget 含远端的站点", true);
    if (!confirm(`推送 ${eligible.length} 个站点到远端？`)) return;
    await run(e.currentTarget, "批量推送", async () => {
      let ok = 0;
      const errors = [];
      for (const site of eligible) {
        try {
          await api(`/api/remote/sync/${site.id}`, { method: "POST", body: {} });
          ok++;
        } catch (err) {
          errors.push(`${site.id}: ${err.message}`);
        }
      }
      return { message: `成功 ${ok}，失败 ${eligible.length - ok}${errors.length ? `\n${errors.join("\n")}` : ""}` };
    });
  });

  (async function boot() {
    try {
      await openSession();
    } catch (err) {
      const conn = document.getElementById("conn");
      if (conn) {
        conn.textContent = "未连接";
        conn.classList.add("bad");
      }
      toast(`页面会话初始化失败：${err.message}`, true);
      return;
    }
    await loadAll();
    loadLogs();
  })();
})();
