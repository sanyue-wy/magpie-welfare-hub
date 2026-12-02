// Welfare Hub 伴侣 — popup controller.
//
// All chrome.* permission prompts must fire synchronously inside the click
// handler; an `await` before `chrome.permissions.request` loses the gesture and
// Chrome rejects the prompt. So the capture button requests the site origin
// first, then hands the tab to the service worker.

const $ = (id) => document.getElementById(id);

const msg = $("msg");
const stateBadge = $("state");

// Shown in the header so the loaded build is visible at a glance: an unpacked
// extension keeps serving a cached popup until it is reloaded in edge://extensions.
$("ver").textContent = "v" + chrome.runtime.getManifest().version;

// Cached so the capture click handler can call chrome.permissions.request as
// its very first statement: an `await` before it drops the user gesture and
// Chrome refuses the optional-permission prompt.
let currentTab = null;
let currentOrigin = "";

function setMsg(text, bad) {
  msg.textContent = text || "";
  msg.classList.toggle("is-bad", !!bad);
}

function sendOnce(type, payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...payload }, (reply) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(reply || { ok: false, error: "没有收到响应" });
    });
  });
}

async function send(type, payload = {}) {
  let reply = await sendOnce(type, payload);
  // The service worker may still be starting on the very first click.
  if (!reply.ok && /Receiving end does not exist|message port closed/i.test(reply.error || "")) {
    await new Promise((r) => setTimeout(r, 250));
    reply = await sendOnce(type, payload);
  }
  return reply;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

function siteOrigin(url) {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:" ? u.origin : "";
  } catch {
    return "";
  }
}

/** Host permission patterns ignore ports; including one makes the pattern invalid. */
function originPattern(origin) {
  try {
    const u = new URL(origin);
    return `${u.protocol}//${u.hostname}/*`;
  } catch {
    return "";
  }
}

async function refresh() {
  const status = await send("STATUS");
  if (!status.ok) {
    stateBadge.textContent = "无法读取状态";
    stateBadge.classList.add("is-bad");
    return;
  }
  const state = status.state || {};
  $("base").value = state.baseUrl || "http://127.0.0.1:4391";
  const paired = !!state.token;
  stateBadge.textContent = paired ? "已配对" : "未配对";
  stateBadge.classList.toggle("is-ok", paired);
  stateBadge.classList.toggle("is-bad", !paired);
  $("pair-block").hidden = paired;
  $("capture-block").hidden = !paired;

  const tab = await activeTab();
  currentTab = tab;
  currentOrigin = siteOrigin(tab && tab.url);
  $("site").textContent = currentOrigin || "当前标签页不是可采集的网页";
  $("capture").disabled = !currentOrigin;
}

$("ping").addEventListener("click", async () => {
  const base = $("base").value.trim();
  setMsg("正在测试连接…");
  const reply = await send("PING", { baseUrl: base });
  if (!reply.ok) {
    setMsg(reply.error || "连接失败", true);
    return;
  }
  const note = reply.granted ? "" : "（该地址未在 host_permissions 内，采集时仍需逐站点授权）";
  setMsg(`已连接 Service v${reply.version || "?"}（${reply.base}，${reply.ms} ms）${note}`);
});

$("pair").addEventListener("click", async () => {
  const base = $("base").value.trim();
  const code = $("code").value.trim();
  if (!/^\d{6}$/.test(code)) {
    setMsg("请输入插件页显示的 6 位配对码", true);
    return;
  }
  const saved = await send("SET_BASE", { baseUrl: base });
  if (!saved.ok) {
    setMsg(saved.error || "Service 地址无效", true);
    return;
  }
  setMsg("正在配对…");
  const reply = await send("PAIR", { code });
  if (!reply.ok) {
    setMsg(reply.error || "配对失败", true);
    return;
  }
  $("code").value = "";
  setMsg("配对成功。回到任意公益站，点「授权并采集登录态」。");
  await refresh();
});

$("capture").addEventListener("click", () => {
  // First statement of the handler, before any await: Chrome only shows the
  // optional-permission prompt while the user gesture is still live.
  const origin = currentOrigin;
  const tab = currentTab;
  const pattern = originPattern(origin);
  if (!tab || !origin || !pattern) {
    setMsg("当前标签页不是可采集的网页", true);
    return;
  }
  chrome.permissions.request({ origins: [pattern] }, (granted) => {
    if (!granted || chrome.runtime.lastError) {
      setMsg("未授权该站点，无法采集", true);
      return;
    }
    void doCapture(tab);
  });
});

async function doCapture(tab) {
  setMsg("正在采集 Cookie 与 localStorage…");
  const reply = await send("CAPTURE", { tabId: tab.id, url: tab.url });
  if (!reply.ok) {
    setMsg(reply.error || "采集失败", true);
    return;
  }
  const result = reply.result || {};
  const captured = result.captured || {};
  const bits = [`Cookie ${captured.cookies || 0} 条`];
  if (captured.hasBearer) bits.push("Bearer 令牌");
  if (captured.hasRefreshToken) bits.push("刷新令牌");
  if (captured.hasUserId) bits.push("用户 ID");
  if (result.created || result.draft) {
    // Unknown/unregistered origin: the Service now returns a *draft* the user
    // confirms on the page — nothing is committed here.
    setMsg(`已生成待确认草稿（${bits.join("、")}）。请在公益站中心页面顶部「查看草稿」确认入库。`);
  } else {
    setMsg(`已更新该站凭据（${bits.join("、")}）。`);
  }
}

$("revoke").addEventListener("click", async () => {
  const reply = await send("REVOKE_LOCAL");
  if (!reply.ok) {
    setMsg(reply.error || "解除失败", true);
    return;
  }
  setMsg("已解除本机配对；如需彻底吊销，请在插件页「设置」标签点「吊销扩展令牌」。");
  await refresh();
});

refresh();
