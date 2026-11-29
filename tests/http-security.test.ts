import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createConnection } from "node:net";
import { makeApp, base, api, type TestApp } from "./helpers.ts";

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

  test("query token works for the standalone browser fallback", async () => {
    const r = await fetch(`${base(t.app)}/api/health?token=${encodeURIComponent(t.app.token)}`);
    expect(r.status).toBe(200);
  });

  test("health is unauthenticated", async () => {
    const r = await api(t.app, "/api/health", { token: "" });
    expect(r.status).toBe(200);
    expect(r.json.ok).toBe(true);
  });

  test("Origin: null is accepted, a foreign Origin is rejected", async () => {
    const ok = await api(t.app, "/api/sites", { origin: "null" });
    expect(ok.status).toBe(200);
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
  test("HTML injects the live token and CSP while keeping no placeholder", async () => {
    const r = await fetch(`${base(t.app)}/`, { headers: { Origin: "null" } });
    expect(r.status).toBe(200);
    expect(r.headers.get("referrer-policy")).toBe("no-referrer");
    const csp = r.headers.get("content-security-policy") || "";
    expect(csp).toContain("'self'");
    expect(csp).toContain("connect-src");
    expect(csp).toContain("object-src 'none'");
    const html = await r.text();
    expect(html).toContain(`content="${t.app.token}"`);
    expect(html).not.toContain("__PLUGIN_TOKEN__");
    expect(html).toContain('rel="stylesheet" href="/assets/app.css"');
    expect(html).toContain('<script src="/assets/app.js" defer></script>');
  });

  test("CSS carries both light and dark theme palettes and no external CDN", async () => {
    const css = await (await fetch(`${base(t.app)}/assets/app.css`)).text();
    for (const color of ["#eef8f7", "#ffffff", "#0f9e99", "#18b7b0", "#05171a", "#0a2428", "#2fe3d0", "#22c3bd"]) {
      expect(css.toLowerCase()).toContain(color);
    }
    expect(css).not.toContain("https://cdn");
    expect(css).not.toContain("@import url(http");
  });

  test("JS sends X-Plugin-Token, omits credentials, uses noopener noreferrer", async () => {
    const js = await (await fetch(`${base(t.app)}/assets/app.js`)).text();
    expect(js).toContain("X-Plugin-Token");
    expect(js).toContain('credentials: "omit"');
    expect(js).toContain('rel: "noopener noreferrer"');
    expect(js).not.toContain("innerHTML");
    expect(js).not.toContain("https://cdn");
  });

  test("launcher page follows the Magpie theme signal", async () => {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const launcher = await readFile(join(import.meta.dir, "..", "page", "index.html"), "utf8");
    expect(launcher).toContain("window.magpie?.ready");
    expect(launcher).toContain('searchParams.set("theme"');
    expect(launcher).toContain('searchParams.set("uiOrigin"');
    expect(launcher).toContain("window.magpie?.service");
  });
});
