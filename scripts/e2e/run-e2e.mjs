// scripts/e2e/run-e2e.mjs — ego-browser regression for the isolated 14391 instance.
//
// Run with:
//   ego-browser nodejs -e "await import('file:///C:/.../scripts/e2e/run-e2e.mjs')"
//
// Every value that could be a secret is redacted inside the page before it
// leaves: only method, path, status, error code and JSON key names are returned.
// The paste box is never read and no screenshot is taken of credential dialogs.

const BASE = "http://127.0.0.1:14391/";
const results = [];

function record(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
}

async function check(name, fn) {
  try {
    const detail = await fn();
    record(name, true, detail);
  } catch (err) {
    record(name, false, String((err && err.message) || err));
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

/** Install the in-page fetch recorder (redacting). */
async function installRecorder(page) {
  await page.evaluate(() => {
    if (window.__e2eRec && window.__e2eRec.v === 2) return;
    const rec = { v: 2, calls: [] };
    window.__e2eRec = rec;
    const origFetch = window.fetch;
    const redact = (value) => {
      if (value == null) return value;
      const s = String(value);
      if (/^(bearer\s|sk-|eyJ)/i.test(s) || s.length > 200) return "<redacted>";
      return s;
    };
    window.fetch = async function (input, init) {
      let rawUrl = "";
      if (typeof input === "string") rawUrl = input;
      else if (input instanceof URL) rawUrl = input.href;
      else if (input && typeof input.url === "string") rawUrl = input.url;
      let path = rawUrl;
      try {
        path = new URL(rawUrl, location.href).pathname;
      } catch {}
      const method = (init && init.method) || (input && input.method) || "GET";
      const entry = { method, path, status: 0, ms: 0 };
      const started = performance.now();
      try {
        const res = await origFetch.call(this, input, init);
        entry.status = res.status;
        entry.ms = Math.round(performance.now() - started);
        const ct = res.headers.get("content-type") || "";
        if (ct.includes("json")) {
          res
            .clone()
            .json()
            .then((data) => {
              entry.bodyKeys = Object.keys(data || {});
              if (data && data.error)
                entry.error = { code: data.error.code, message: redact(data.error.message) };
            })
            .catch(() => {});
        }
        rec.calls.push(entry);
        return res;
      } catch (err) {
        entry.status = -1;
        entry.error = String((err && err.message) || err);
        entry.ms = Math.round(performance.now() - started);
        rec.calls.push(entry);
        throw err;
      }
    };
  });
}

const mark = (page) => page.evaluate(() => (window.__e2eRec.calls.length = 0));
const since = (page) => page.evaluate(() => window.__e2eRec.calls.slice());
const toastText = (page) =>
  page.evaluate(() => {
    const t = document.querySelector("#toast");
    return t ? { text: t.textContent, bad: t.className.includes("is-bad") } : { text: "", bad: false };
  });
const closeDialogs = (page) =>
  page.evaluate(() => {
    for (const d of document.querySelectorAll("dialog[open]")) d.close();
  });

async function waitIdleDiscover(page) {
  await page.waitForFunction(
    () => {
      const s = document.querySelector("#discover-status");
      return s && s.textContent && !s.textContent.includes("识别中");
    },
    undefined,
    { timeout: 30000, polling: 200 },
  );
}

async function clickCardButton(page, label) {
  await page.evaluate((l) => {
    const card = document.querySelector("#site-list .site-card, #site-list article");
    const btn = [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === l);
    if (!btn) throw new Error("card button not found: " + l);
    btn.click();
  }, label);
}

async function addSite(page, url) {
  await closeDialogs(page);
  await page.evaluate(() => document.querySelector("#add-site").click());
  await page.waitForTimeout(400);
  await page.fill("#discover-url", url);
  await page.evaluate(() => document.querySelector("#discover-btn").click());
  await waitIdleDiscover(page);
  await page.evaluate(() => document.querySelector("#create-draft").click());
  await page.waitForFunction(
    () => {
      const s = document.querySelector("#wizard-step2");
      return s && !s.hidden;
    },
    undefined,
    { timeout: 20000, polling: 200 },
  );
  await page.waitForTimeout(1200);
}

// ---------------------------------------------------------------------------

const task = await taskSpace("welfare hub e2e regression");
const page = (await task.pages())[0] ?? (await task.adopt((await task.tabs())[0].page));

await page.goto(BASE, { timeout: 20000 });
await page.waitForFunction(
  () => document.querySelector("#conn") && document.querySelector("#conn").textContent === "已连接",
  undefined,
  { timeout: 25000, polling: 200 },
);
await installRecorder(page);
// Console capture: ego hides page console from CDP unless it is turned off.
await page.cdp("egoAutomated.disable");
await page.cdp("Runtime.enable");
await page.cdp("Log.enable");

await check("1 首屏加载 / 0 console error", async () => {
  const events = (await page.events()) || [];
  const bad = events.filter(
    (e) =>
      (e.method === "Runtime.consoleAPICalled" && e.params?.type === "error") ||
      e.method === "Runtime.exceptionThrown" ||
      (e.method === "Log.entryAdded" && e.params?.entry?.level === "error"),
  );
  assert(bad.length === 0, `${bad.length} console errors`);
  const conn = await page.evaluate(() => document.querySelector("#conn").textContent);
  assert(conn === "已连接", "conn=" + conn);
  return "console clean";
});

await check("2 识别站点", async () => {
  await closeDialogs(page);
  await page.evaluate(() => document.querySelector("#add-site").click());
  await page.waitForTimeout(400);
  await mark(page);
  await page.fill("#discover-url", "https://example.com");
  await page.evaluate(() => document.querySelector("#discover-btn").click());
  await waitIdleDiscover(page);
  const calls = await since(page);
  const discover = calls.find((c) => c.path === "/api/sites/discover");
  assert(discover && discover.status === 200, "discover status " + (discover && discover.status));
  const ui = await page.evaluate(() => ({
    result: (document.querySelector("#discovery-result") || {}).textContent,
    disabled: (document.querySelector("#create-draft") || {}).disabled,
  }));
  assert(ui.result && ui.result.length > 0, "no discovery result rendered");
  assert(ui.disabled === false, "create-draft still disabled");
  return "200 + rendered";
});

await check("3 http 非回环 origin 前端拦截（不发请求）", async () => {
  // Reset the wizard first: case 2 left a valid https origin in the form, and a
  // failed re-discovery keeps it, which would make this case test nothing.
  await closeDialogs(page);
  await page.evaluate(() => document.querySelector("#add-site").click());
  await page.waitForTimeout(400);
  await page.fill("#discover-url", "http://example.com");
  await page.evaluate(() => document.querySelector("#discover-btn").click());
  await waitIdleDiscover(page);
  const origin = await page.evaluate(() => (document.querySelector("#wz-origin") || {}).value);
  assert(origin === "http://example.com", "wizard origin is " + origin);
  await mark(page);
  await page.evaluate(() => document.querySelector("#create-draft").click());
  await page.waitForTimeout(900);
  const calls = await since(page);
  const posted = calls.filter((c) => c.path === "/api/sites" && c.method === "POST");
  assert(posted.length === 0, "a doomed POST /api/sites was sent");
  const t = await toastText(page);
  assert(t.bad && /https/.test(t.text), "toast=" + t.text);
  return "blocked inline";
});

await check("4 创建草稿", async () => {
  // Reopen for a clean form (case 3 left an http origin that cannot be saved).
  await closeDialogs(page);
  await page.evaluate(() => document.querySelector("#add-site").click());
  await page.waitForTimeout(400);
  await page.fill("#discover-url", "https://example.com");
  await page.evaluate(() => document.querySelector("#discover-btn").click());
  await waitIdleDiscover(page);
  await mark(page);
  await page.evaluate(() => document.querySelector("#create-draft").click());
  await page.waitForFunction(
    () => {
      const s = document.querySelector("#wizard-step2");
      return s && !s.hidden;
    },
    undefined,
    { timeout: 20000, polling: 200 },
  );
  await page.waitForTimeout(1000);
  const calls = await since(page);
  const created = calls.find((c) => c.path === "/api/sites" && c.method === "POST");
  assert(created && created.status === 201, "create status " + (created && created.status));
  const panel = await page.evaluate(() => (document.querySelector("#wizard-creds") || {}).textContent);
  assert(panel && panel.includes("粘贴 cURL"), "credential panel missing");
  return "201 + step 2";
});

await check("5 粘贴 cURL（假值）", async () => {
  await mark(page);
  const fake =
    "curl 'https://example.com/api/user/self' -H 'Accept: application/json' " +
    "-H 'Authorization: Bearer sk-FAKE-E2E-TOKEN-0000' -H 'New-Api-User: 42'";
  await page.fill("#wizard-creds textarea", fake);
  await page.evaluate(() => {
    const panel = document.querySelector("#wizard-creds");
    [...panel.querySelectorAll("button")].find((b) => b.textContent.trim() === "解析并导入").click();
  });
  await page.waitForTimeout(2500);
  const calls = await since(page);
  const parsed = calls.find((c) => c.path === "/api/auth/parse-curl");
  assert(parsed && parsed.status === 200, "parse-curl status " + (parsed && parsed.status));
  const summary = await page.evaluate(
    () => (document.querySelector("#wizard-creds .parse-summary") || {}).textContent,
  );
  assert(summary && summary.includes("访问令牌"), "summary missing: " + summary);
  assert(!summary.includes("{{SECRET_"), "the fake secret was echoed back into the page");
  return "200, no echo";
});

await check("6 令牌面板文案不混淆", async () => {
  const text = await page.evaluate(
    () => (document.querySelector("#wizard-creds .cred-panel") || {}).textContent,
  );
  assert(!/没有可显示的令牌/.test(text), "still claims the site has no tokens");
  assert(/该站点没有兼容的令牌接口|尚未保存该站点的管理凭据|读取失败/.test(text), "no honest message");
  return "honest";
});

await check("7 保存站点", async () => {
  await mark(page);
  await page.evaluate(() => document.querySelector("#final-save").click());
  await page.waitForFunction(
    () => {
      const d = document.querySelector("#add-dialog");
      return d && !d.open;
    },
    undefined,
    { timeout: 20000, polling: 200 },
  );
  await page.waitForTimeout(1200);
  const calls = await since(page);
  const patched = calls.find((c) => c.method === "PATCH" && c.path.startsWith("/api/sites/"));
  assert(patched && patched.status === 200, "patch status " + (patched && patched.status));
  const cards = await page.evaluate(
    () => document.querySelectorAll("#site-list .site-card, #site-list article").length,
  );
  assert(cards >= 1, "site card not rendered after save");
  return `${cards} card(s)`;
});

await check("8 刷新余额", async () => {
  await mark(page);
  await clickCardButton(page, "刷新余额");
  await page.waitForTimeout(2200);
  const calls = await since(page);
  const bal = calls.find((c) => c.path.endsWith("/balance"));
  assert(bal, "no balance request");
  const t = await toastText(page);
  assert(t.text.length > 0, "no feedback toast");
  return `${bal.status} ${bal.error ? bal.error.code : ""}`.trim();
});

await check("9 人工打卡", async () => {
  await mark(page);
  await clickCardButton(page, "人工打卡");
  await page.waitForTimeout(2200);
  const calls = await since(page);
  const manual = calls.find((c) => c.path.endsWith("/manual-checkin"));
  assert(manual && manual.status === 200, "manual-checkin status " + (manual && manual.status));
  const card = await page.evaluate(
    () => (document.querySelector("#site-list .site-card, #site-list article") || {}).textContent,
  );
  assert(/已打卡/.test(card), "card does not show 已打卡");
  return "200 + 已打卡";
});

await check("10 站点筛选与空结果恢复", async () => {
  const pressed = await page.evaluate(() => {
    const tile = [...document.querySelectorAll("#counts .count")].find(
      (button) => button.querySelector(".count-label")?.textContent.trim() === "今日完成",
    );
    if (!tile) throw new Error("today-complete tile not found");
    tile.click();
    const updated = [...document.querySelectorAll("#counts .count")].find(
      (button) => button.querySelector(".count-label")?.textContent.trim() === "今日完成",
    );
    return updated?.getAttribute("aria-pressed");
  });
  assert(pressed === "true", "quick filter did not activate");
  await page.fill("#site-search", "no-such-site-match");
  const emptyState = await page.evaluate(() => ({
    shown: !document.querySelector("#sites-no-results").hidden,
    listHidden: document.querySelector("#site-list").hidden,
  }));
  assert(emptyState.shown && emptyState.listHidden, "no-results state was not shown");
  await page.evaluate(() => document.querySelector("#clear-site-filters-empty").click());
  const restored = await page.evaluate(() => ({
    query: document.querySelector("#site-search").value,
    shown: !document.querySelector("#sites-no-results").hidden,
    cards: document.querySelectorAll("#site-list .site-card").length,
  }));
  assert(restored.query === "" && !restored.shown && restored.cards === 1, "clear filters did not restore the site");
  return "quick filter, search and reset";
});

await check("11 次要操作默认收起且可以展开", async () => {
  const before = await page.evaluate(() => {
    const disclosure = document.querySelector("#site-list .site-card .actions-disclosure");
    if (!disclosure) throw new Error("actions disclosure not found");
    const hasModels = [...disclosure.querySelectorAll("button")].some((button) => button.textContent.trim() === "模型目录");
    return { open: disclosure.open, hasModels };
  });
  assert(!before.open && before.hasModels, "secondary actions were not collapsed with the expected controls");
  await page.evaluate(() => document.querySelector("#site-list .actions-disclosure summary").click());
  const opened = await page.evaluate(() => document.querySelector("#site-list .actions-disclosure").open);
  assert(opened, "secondary actions did not expand");
  await page.evaluate(() => { document.querySelector("#site-list .actions-disclosure").open = false; });
  return "collapsed by default, expandable on demand";
});

await check("12 模型目录（无 API Key）", async () => {
  await mark(page);
  await clickCardButton(page, "模型目录");
  await page.waitForTimeout(2200);
  const calls = await since(page);
  const models = calls.find((c) => c.path.endsWith("/models"));
  assert(models, "no models request");
  const t = await toastText(page);
  assert(t.bad && /API Key/.test(t.text), "toast=" + t.text);
  return `${models.status} ${models.error ? models.error.code : ""}`.trim();
});

await check("13 编辑 → http_auto 预检失败保留 manual_link 并说明", async () => {
  await closeDialogs(page);
  await clickCardButton(page, "编辑");
  await page.waitForTimeout(600);
  await mark(page);
  await page.evaluate(() => {
    const s = document.querySelector("#edit-checkinMode");
    s.value = "http_auto";
    s.dispatchEvent(new Event("change", { bubbles: true }));
    document.querySelector("#save-edit").click();
  });
  await page.waitForTimeout(4000);
  const t = await toastText(page);
  assert(/预检未通过/.test(t.text), "fallback reason was overwritten: " + t.text);
  const card = await page.evaluate(
    () => (document.querySelector("#site-list .site-card, #site-list article") || {}).textContent,
  );
  assert(/手动链接/.test(card), "mode did not fall back to manual_link");
  return "reason kept";
});

await check("14 删除站点（页面内 dialog 确认）", async () => {
  await closeDialogs(page);
  await mark(page);
  await clickCardButton(page, "删除");
  await page.waitForTimeout(700);
  const confirm = await page.evaluate(() => {
    const d = [...document.querySelectorAll("dialog")].find((x) => x.id === "confirm-dialog" && x.open);
    return d ? [...d.querySelectorAll("button")].map((b) => b.textContent.trim()) : null;
  });
  assert(confirm && confirm.includes("删除站点"), "in-page confirm dialog did not open");
  await page.evaluate(() => {
    const d = [...document.querySelectorAll("dialog")].find((x) => x.id === "confirm-dialog" && x.open);
    [...d.querySelectorAll("button")].find((b) => b.textContent.trim() === "删除站点").click();
  });
  await page.waitForTimeout(1800);
  const calls = await since(page);
  const del = calls.find((c) => c.method === "DELETE");
  assert(del && del.status === 200, "delete status " + (del && del.status));
  return "200 + dialog";
});

await check("15 主题切换", async () => {
  const r = await page.evaluate(async () => {
    const before = document.documentElement.getAttribute("data-theme");
    document.querySelector("#theme-toggle").click();
    await new Promise((r) => setTimeout(r, 300));
    return { before, after: document.documentElement.getAttribute("data-theme") };
  });
  assert(r.before !== r.after, "theme did not change");
  return `${r.before} → ${r.after}`;
});

await check("16 连点保护（刷新 ×3 → 1 个请求）", async () => {
  await mark(page);
  await page.evaluate(() => {
    const b = document.querySelector("#refresh");
    b.click();
    b.click();
    b.click();
  });
  await page.waitForTimeout(2500);
  const calls = await since(page);
  const overview = calls.filter((c) => c.path === "/api/overview");
  assert(overview.length === 1, `${overview.length} overview requests`);
  return "1 request";
});

await check("17 设置保存", async () => {
  await page.evaluate(() => document.querySelector("#tabbtn-settings").click());
  await page.waitForTimeout(1200);
  await mark(page);
  await page.evaluate(() => document.querySelector("#save-settings").click());
  await page.waitForTimeout(2500);
  const calls = await since(page);
  const put = calls.find((c) => c.method === "PUT" && c.path === "/api/settings");
  assert(put && put.status === 200, "PUT /api/settings status " + (put && put.status));
  return "200";
});

await check("18 Service 重启自愈（需外部杀掉 14391）", async () => {
  // This case only reports what the page is doing right now; the kill/restart
  // itself is driven from the shell so the script never touches a real Service.
  const conn = await page.evaluate(() => document.querySelector("#conn").textContent);
  if (conn === "已连接") return "skipped (service still up)";
  assert(/等待|重连|连接失败/.test(conn), "conn=" + conn);
  return conn;
});

await page.cdp("egoAutomated.enable");

const failed = results.filter((r) => !r.ok);
console.log("\n" + JSON.stringify({ total: results.length, failed: failed.length, results }, null, 1));
await task.finish({ keep: [] });
if (failed.length) process.exitCode = 1;
