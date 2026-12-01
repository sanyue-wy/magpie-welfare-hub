import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { acquireCheckinLock } from "../src/shared/lock.ts";
import { refreshLockPath } from "../src/shared/paths.ts";
import { makeApp, mockServer, json, api, createSite, type TestApp, type MockServer } from "./helpers.ts";

/**
 * Adversarial coverage for the fail-closed adapter path (S3-D1) and the
 * adapter lifecycle side effects (DELETE clearing the per-site refresh lock).
 * The decisive property is that an uninstalled adapter must NOT fall through to
 * the New-API request path: the upstream mock must observe zero requests.
 */

let t: TestApp | null = null;
let upstream: MockServer | null = null;

afterEach(async () => {
  if (upstream) await upstream.close();
  if (t) await t.cleanup();
  upstream = null;
  t = null;
});

const siteView = async (app: TestApp["app"], id: string) =>
  (await api(app, "/api/sites")).json.sites.find((s: any) => s.id === id);

describe("fail-closed adapter (S3-D1)", () => {
  test("a legal but uninstalled siteType fails closed and never touches upstream", async () => {
    upstream = await mockServer(() => json({ code: 0, data: { balance: 1 } }));
    t = await makeApp();
    // `ghost-x` matches ID_RE but has no registered adapter.
    const site = await createSite(t.app, {
      origin: upstream.url,
      id: "ghost1",
      siteType: "ghost-x",
      apiKey: undefined,
      mgmt: { bearerToken: "ghost-bearer-not-a-jwt" },
      checkinMode: "manual_link",
    });
    expect(site.siteType).toBe("ghost-x");
    expect(site.adapterId).toBe("ghost-x");
    expect(site.adapterMissing).toBe(true);

    const bal = await api(t.app, "/api/sites/ghost1/balance");
    expect(bal.status).toBe(409);
    expect(bal.json.error.code).toBe("adapter_missing");

    const chk = await api(t.app, "/api/sites/ghost1/checkin", { method: "POST", body: {} });
    expect(chk.status).toBe(409);
    expect(chk.json.error.code).toBe("adapter_missing");

    // The decisive assertion: had the sentinel fallen through to New-API, the
    // mock would have seen GET /api/user/self with the Bearer token.
    expect(upstream.requests.length).toBe(0);

    // The stored siteType is never rewritten by the failed calls.
    const view = await siteView(t.app, "ghost1");
    expect(view.siteType).toBe("ghost-x");
    expect(view.adapterMissing).toBe(true);
  }, 20_000);

  test("a legal but uninstalled siteType is accepted at create; an illegal one is a 400", async () => {
    t = await makeApp();
    const ok = await api(t.app, "/api/sites", {
      method: "POST",
      body: {
        id: "ok1",
        name: "Ok",
        origin: "https://ok.example",
        siteType: "ghost-x",
        proto: "openai",
        deployTarget: "local_only",
        apiKey: undefined,
        mgmt: { bearerToken: "opaque.not.jwt" },
      },
    });
    expect(ok.status).toBe(201);
    expect(ok.json.site.siteType).toBe("ghost-x");
    expect(ok.json.site.adapterMissing).toBe(true);

    const bad = await api(t.app, "/api/sites", {
      method: "POST",
      body: {
        id: "bad1",
        name: "Bad",
        origin: "https://bad.example",
        siteType: "bad id!",
        proto: "openai",
        deployTarget: "local_only",
        apiKey: "{{API_KEY_placeholder00}}",
      },
    });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe("invalid_siteType");
  }, 20_000);
});

describe("adapter lifecycle side effects", () => {
  test("DELETE /api/sites/:id removes the per-site refresh lock file", async () => {
    t = await makeApp();
    await createSite(t.app, { id: "del1", siteType: "new-api" });
    const lockPath = refreshLockPath(t.app.paths, "del1");

    // Manufacture the lock exactly where a refresh would leave it.
    const held = await acquireCheckinLock(lockPath);
    expect(held).not.toBeNull();
    expect(existsSync(lockPath)).toBe(true);

    const del = await api(t.app, "/api/sites/del1", { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(existsSync(lockPath)).toBe(false);
  }, 20_000);
});

describe("credential hygiene in the log file", () => {
  test("no credential plaintext reaches logs.jsonl", async () => {
    upstream = await mockServer(() => json({ code: 0, data: { balance: 1 } }));
    t = await makeApp();
    const BEARER = "OPAQUEBEARER-9f3a2c1b-DO-NOT-LOG";
    const REFRESH = "OPAQUEREFRESH-77bb00aa-DO-NOT-LOG";
    await createSite(t.app, {
      origin: upstream.url,
      id: "log1",
      siteType: "new-api",
      apiKey: undefined,
      mgmt: { accessToken: BEARER, refreshToken: REFRESH },
      checkinMode: "manual_link",
    });
    await api(t.app, "/api/sites/log1/balance");
    await api(t.app, "/api/sites/log1/checkin", { method: "POST", body: {} });

    const raw = await readFile(t.app.paths.logs, "utf8").catch(() => "");
    expect(raw).not.toContain(BEARER);
    expect(raw).not.toContain(REFRESH);
    expect(raw).not.toContain(`Bearer ${BEARER}`);
  }, 20_000);
});
