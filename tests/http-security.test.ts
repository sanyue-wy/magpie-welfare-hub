import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { makeApp, base, api, createSite, type TestApp } from "./helpers.ts";

let t: TestApp;

beforeAll(async () => {
  t = await makeApp();
});

afterAll(async () => {
  await t.cleanup();
});

function rawRequest(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(text));
    socket.on("data", (d) => (data += d));
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(3_000, () => {
      socket.destroy();
      resolve(data);
    });
  });
}

describe("HTTP auth and headers", () => {
  test("missing or wrong token returns 401", async () => {
    const a = await api(t.app, "/api/sites", { token: "" });
    expect(a.status).toBe(401);
    const b = await api(t.app, "/api/sites", { token: "wrong" });
    expect(b.status).toBe(401);
  });

  test("correct header token works", async () => {
    const r = await api(t.app, "/api/sites");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.json.sites)).toBe(true);
  });

  test("removed probe endpoint returns 404", async () => {
    await createSite(t.app, { id: "probe404" });
    const r = await api(t.app, "/api/sites/probe404/probe", { method: "POST", body: { confirm: true } });
    expect(r.status).toBe(404);
    expect(r.json.error.code).toBe("not_found");
  });

  test("master token is no longer accepted via query string", async () => {
    const r = await fetch(`${base(t.app)}/api/health?token=${encodeURIComponent(t.app.token)}`);
    expect(r.status).toBe(200); // /api/health is public anyway
    const sites = await fetch(`${base(t.app)}/api/sites?token=${encodeURIComponent(t.app.token)}`);
    expect(sites.status).toBe(401);
  });

  test("page nonce is single-use and issues a working session token", async () => {
    const page = await fetch(`${base(t.app)}/`, { headers: { Origin: "null" } });
    const html = await page.text();
    expect(html).not.toContain(t.app.token);
    const nonce = /name="welfare-nonce" content="([^"]+)"/.exec(html)?.[1];
    expect(nonce).toBeTruthy();

    const handshake = () =>
      fetch(`${base(t.app)}/api/session`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: base(t.app) },
        body: JSON.stringify({ nonce }),
      });
    const first = await handshake();
    expect(first.status).toBe(200);
    const session = await first.json();
    expect(typeof session.token).toBe("string");
    expect(session.token).not.toBe(t.app.token);

    const authed = await fetch(`${base(t.app)}/api/sites`, {
      headers: { "X-Plugin-Token": session.token, Origin: "null" },
    });
    expect(authed.status).toBe(200);

    const second = await handshake();
    expect(second.status).toBe(401);
    expect((await second.json()).error.code).toBe("invalid_nonce");
  });

  test("health is unauthenticated", async () => {
    const r = await api(t.app, "/api/health", { token: "" });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
  });

  test("Origin: null and local proxy origins are accepted; a foreign Origin is rejected", async () => {
    const ok = await api(t.app, "/api/sites", { origin: "null" });
    expect(ok.status).toBe(200);
    const proxy = await api(t.app, "/api/sites", { origin: "http://127.0.0.1:45200" });
    expect(proxy.status).toBe(200);
    const bad = await api(t.app, "/api/sites", { origin: "https://evil.example" });
    expect(bad.status).toBe(403);
    expect(bad.json.error.code).toBe("origin_not_allowed");
  });

  test("same-origin POST is accepted (desktop window)", async () => {
    const res = await api(t.app, "/api/sites", {
      method: "POST",
      origin: base(t.app),
      body: {
        id: "origin-test",
        name: "Origin Test",
        origin: "https://example.com",
        deployTarget: "local_only",
      },
    });
    expect(res.status).toBe(201);
  });

  test("CORS preflight works for API, but the HTML shell never gets CORS", async () => {
    const pre = await fetch(`${base(t.app)}/api/session`, {
      method: "OPTIONS",
      headers: {
        Origin: "null",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-origin")).toBe("null");
    expect(pre.headers.get("access-control-allow-methods") || "").toContain("POST");
    expect((pre.headers.get("access-control-allow-headers") || "").toLowerCase()).toContain("content-type");

    const page = await fetch(`${base(t.app)}/`, { headers: { Origin: "null" } });
    expect(page.status).toBe(200);
    expect(page.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("Host header must be loopback", async () => {
    const bad = await rawRequest(
      t.app.port,
      "GET /api/health HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n",
    );
    expect(bad.startsWith("HTTP/1.1 403")).toBe(true);
    const good = await rawRequest(
      t.app.port,
      "GET /api/health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
    );
    expect(good.startsWith("HTTP/1.1 200")).toBe(true);
  });

  test("security headers on every response; no cookies", async () => {
    const r = await fetch(`${base(t.app)}/api/sites`, {
      headers: { "X-Plugin-Token": t.app.token, Origin: "null" },
    });
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    expect(r.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("set-cookie")).toBeNull();
  });

  test("Service never echoes a site key", async () => {
    const created = await api(t.app, "/api/sites", {
      method: "POST",
      body: {
        id: "key-leak-test",
        name: "Key Leak Test",
        origin: "https://example.com",
        deployTarget: "local_only",
        apiKey: "sk-super-secret-never-echo-123",
      },
    });
    expect(created.status).toBe(201);
    expect(created.json.site.hasKey).toBe(true);
    expect(JSON.stringify(created.json)).not.toContain("sk-super-secret-never-echo-123");
    const list = await api(t.app, "/api/sites");
    expect(JSON.stringify(list.json)).not.toContain("sk-super-secret-never-echo-123");
  });
});

describe("page shell", () => {
  test("HTML injects a one-time nonce (never the master token) and CSP", async () => {
    const r = await fetch(`${base(t.app)}/`, { headers: { Origin: "null" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = r.headers.get("content-security-policy") || "";
    expect(csp).toContain("'self'");
    expect(csp).toContain("connect-src");
    expect(csp).toContain("object-src 'none'");
    const html = await r.text();
    expect(html).not.toContain(t.app.token);
    expect(html).toContain('name="welfare-nonce"');
    expect(html).not.toContain("__PLUGIN_NONCE__");
    expect(/name="welfare-nonce" content="[^"]{20,}"/.test(html)).toBe(true);
    expect(html).toContain('rel="stylesheet" href="assets/app.css"');
    expect(html).toContain('<script src="assets/capture-errors.js" defer></script>');
    expect(html).toContain('<script src="assets/origin-rule.js" defer></script>');
    expect(html).toContain('<script src="assets/app.js" defer></script>');
  });

  test("CSS carries both light and dark theme palettes and no external CDN", async () => {
    const css = await (await fetch(`${base(t.app)}/assets/app.css`)).text();
    for (const color of ["#e9f6f5", "#ffffff", "#0d9d97", "#14c0b6", "#04171a", "#092328", "#35e0cf", "#6ff4e4"]) {
      expect(css.toLowerCase()).toContain(color);
    }
    expect(css).not.toContain("https://cdn");
    expect(css).not.toContain("@import url(http");
  });

  test("JS exchanges the nonce for a session token, omits credentials, opens links only via the Service", async () => {
    const js = await (await fetch(`${base(t.app)}/assets/app.js`)).text();
    expect(js).toContain('new URL("./", location.href)');
    expect(js).toContain('apiUrl("api/session")');
    expect(js).not.toContain("new URL(path, location.origin)");
    expect(js).toContain("welfare-nonce");
    expect(js).not.toContain("welfare-token");
    expect(js).not.toContain("searchParams.get(\"token\")");
    expect(js).toContain("X-Plugin-Token");
    expect(js).toContain('credentials: "omit"');
    // External pages are opened by the Service (`POST /api/sites/:id/open`),
    // so the page itself must never navigate or open a window.
    expect(js).not.toContain("window.open");
    expect(js).not.toContain('target="_blank"');
    expect(js).toContain("/open");
    expect(js).not.toContain("innerHTML");
    expect(js).not.toContain("https://cdn");
    // The Magpie desktop webview makes window.confirm a no-op that returns
    // false, which silently cancelled every destructive action.
    expect(js).not.toContain("window.confirm");
    expect(js).toContain("askConfirm");
    // A Magpie host restart spends the page nonce, but the page must NOT reload
    // itself: an opaque-origin sandbox iframe (sandbox without allow-same-origin)
    // can neither read nor write sessionStorage, so the old sessionStorage reload
    // guard was dead and the self-heal became an unbounded reload loop. Recovery
    // is now in-place (re-issue idempotent GETs); the ONLY reload in page/ is the
    // explicit user-click reconnect entry, so no automatic reload may survive.
    const { readdir, readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const pageDirScan = join(import.meta.dir, "..", "page");
    const pageScripts = (await readdir(pageDirScan)).filter((f) => f.endsWith(".js"));
    let reloadSites: string[] = [];
    for (const f of pageScripts) {
      const src = await readFile(join(pageDirScan, f), "utf8");
      const hits = (src.match(/location\.reload/g) || []).length;
      if (hits > 0) reloadSites.push(`${f}:${hits}`);
    }
    expect(reloadSites).toEqual(["app.js:1"]);
    expect(js).toContain("function onReconnectClick");
    expect(js.indexOf("location.reload")).toBeGreaterThan(js.indexOf("function onReconnectClick"));
    expect(js).not.toContain("scheduleRecovery");
    expect(js).toContain("api/health");
    expect(js).not.toContain("请点「刷新」或重新打开页面");
    // The origin rule lives in its own classic script so `bun test` can assert
    // it against the Service's validator; the wizard must call it.
    expect(js).toContain("originIssue");
    expect(js).toContain("welfareOriginIssue");
  });

  test("launcher uses Magpie's bridge and an external boot script (no inline JS)", async () => {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const pageDir = join(import.meta.dir, "..", "page");
    const launcher = await readFile(join(pageDir, "index.html"), "utf8");
    const boot = await readFile(join(pageDir, "boot.js"), "utf8");
    expect(launcher).toContain('<script src="_magpie/bridge.js"></script>');
    expect(launcher).toContain('<script src="boot.js"></script>');
    expect(launcher).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(boot).toContain("window.magpie?.ready");
    expect(boot).toContain('searchParams.set("theme"');
    expect(boot).toContain('searchParams.set("uiOrigin"');
    expect(boot).toContain("window.magpie?.service");
    expect(boot).toContain("location.replace(url.href)");
  });
});
