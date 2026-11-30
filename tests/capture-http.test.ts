import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { api, createSite, makeApp, type TestApp } from "./helpers.ts";

let t: TestApp | null = null;

afterEach(async () => {
  delete process.env.BROWSER_LOGIN_STUB;
  delete process.env.BROWSER_LOGIN_STUB_COOKIES;
  if (t) await t.cleanup();
  t = null;
});

function makeCookieDb(profileDir: string, rows: Array<[string, string, string]>): void {
  const dir = join(profileDir, "Default", "Network");
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "Cookies"));
  db.run("create table cookies (host_key text, name text, encrypted_value blob)");
  for (const [host, name, hex] of rows) {
    db.run("insert into cookies values (?, ?, ?)", [host, name, Buffer.from(hex, "hex")]);
  }
  db.close();
}

describe("browser capture route", () => {
  test("a failed capture keeps the existing mgmt credential", async () => {
    t = await makeApp();
    const site = await createSite(t.app, {
      origin: "https://cat.example",
      mgmt: { accessToken: "test-mgmt-token" },
    });
    mkdirSync(t.app.paths.browserProfile, { recursive: true });
    const r = await api(t.app, "/api/auth/browser/capture", {
      method: "POST",
      body: { siteId: site.id },
    });
    expect(r.status).toBe(422);
    expect(r.json.error.code).toBe("cookie_db_unreadable");
    const after = await api(t.app, "/api/sites");
    const view = after.json.sites.find((s: any) => s.id === site.id);
    expect(view.hasMgmt).toBe(true);
  }, 20_000);

  test("an empty capture result is rejected and never overwrites mgmt", async () => {
    t = await makeApp();
    const site = await createSite(t.app, {
      origin: "https://cat.example",
      mgmt: { cookie: "session=existing" },
    });
    process.env.BROWSER_LOGIN_STUB = "1";
    // Stub returns no usable cookie pair: capture would build an empty mgmt.
    process.env.BROWSER_LOGIN_STUB_COOKIES = " ; ";
    const r = await api(t.app, "/api/auth/browser/capture", {
      method: "POST",
      body: { siteId: site.id },
    });
    expect(r.status).toBe(422);
    expect(r.json.error.code).toBe("no_credential_captured");
    const after = await api(t.app, "/api/sites");
    const view = after.json.sites.find((s: any) => s.id === site.id);
    expect(view.hasMgmt).toBe(true);
  });

  test("a successful stub capture stores only the cookie and returns fast", async () => {
    t = await makeApp();
    const site = await createSite(t.app, { origin: "https://cat.example" });
    process.env.BROWSER_LOGIN_STUB = "1";
    process.env.BROWSER_LOGIN_STUB_COOKIES = "session=stub-value; cf_clearance=cf";
    const r = await api(t.app, "/api/auth/browser/capture", {
      method: "POST",
      body: { siteId: site.id },
    });
    expect(r.status).toBe(200);
    // Capture no longer blocks on balance/tokens: those are null here and the
    // page refreshes them with its own requests.
    expect(r.json.balance).toBeUndefined();
    expect(r.json.tokens).toBeUndefined();
    expect(r.json.site.hasMgmt).toBe(true);
  });
});

describe("site deletion route", () => {
  test("deletes an existing site and reports 404 on a repeat", async () => {
    t = await makeApp();
    const site = await createSite(t.app, { id: "del-me", origin: "https://del.example" });
    const first = await api(t.app, `/api/sites/${site.id}`, { method: "DELETE" });
    expect(first.status).toBe(200);
    expect(first.json.ok).toBe(true);
    const list = await api(t.app, "/api/sites");
    expect(list.json.sites.some((s: any) => s.id === site.id)).toBe(false);
    const again = await api(t.app, `/api/sites/${site.id}`, { method: "DELETE" });
    expect(again.status).toBe(404);
    expect(again.json.error.code).toBe("site_not_found");
  });
});
