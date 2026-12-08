import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import {
  makeApp,
  mockServer,
  json,
  api,
  createSite,
  createAutoSite,
  tempDir,
  type TestApp,
  type MockServer,
} from "./helpers.ts";
import { acquireCheckinLock } from "../src/shared/lock.ts";
import { refreshLockPath } from "../src/shared/paths.ts";

/**
 * Higher-level behaviour tests for the proactive/forced Bearer refresh path of
 * an xingchiapi (JWT + refresh_token) site. They exercise the routes end to end
 * (`GET /api/sites/:id/balance`, `POST /api/sites/:id/checkin`) rather than the
 * adapter in isolation, so they also cover the app-level auth-status side
 * effects (`markAuthFailure`).
 */

let t: TestApp | null = null;
let t2: TestApp | null = null;
let upstream: MockServer | null = null;

afterEach(async () => {
  if (upstream) await upstream.close();
  if (t2) await t2.cleanup();
  if (t) await t.cleanup();
  upstream = null;
  t = null;
  t2 = null;
});

function jwt(payload: Record<string, unknown>): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.sig`;
}
const nowSec = () => Math.floor(Date.now() / 1000);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const countPath = (m: MockServer, p: string) => m.requests.filter((r) => r.path === p).length;
const refreshCalls = (m: MockServer) => m.requests.filter((r) => r.path === "/api/v1/auth/refresh");
const meCalls = (m: MockServer) => m.requests.filter((r) => r.path === "/api/v1/auth/me");

/** A freshly-issued access token that stays valid well past the 2h window. */
const freshAccess = () => jwt({ sub: "1", iat: nowSec(), exp: nowSec() + 24 * 3600 });

async function siteWith(app: TestApp["app"], id: string, accessToken: string, refreshToken = "rt-1") {
  return createSite(app, {
    origin: upstream!.url,
    id,
    siteType: "xingchiapi",
    apiKey: undefined,
    mgmt: { bearerToken: accessToken, refreshToken },
    checkinMode: "manual_link",
  });
}

describe("proactive Bearer refresh", () => {
  test("two concurrent balance calls trigger exactly one refresh (in-process single-flight)", async () => {
    upstream = await mockServer(async (req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/refresh") {
        await sleep(250); // keep the window open so the 2nd caller joins the in-flight refresh
        return json({ code: 0, data: { access_token: freshAccess() } });
      }
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 5 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp();
    await siteWith(t.app, "xc1", jwt({ sub: "1", exp: nowSec() + 30 }), "rt-1");

    const [a, b] = await Promise.all([
      api(t.app, "/api/sites/xc1/balance"),
      api(t.app, "/api/sites/xc1/balance"),
    ]);

    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(refreshCalls(upstream).length).toBe(1);
    expect(meCalls(upstream).length).toBe(2);
    expect(refreshCalls(upstream)[0].body).toContain("rt-1");
  }, 20_000);

  test("a refused rotation re-reads the vault first and does NOT flag needs_relogin when it already changed", async () => {
    // The vault is bumped mid-refresh: the refresh call itself answers 401, but
    // by then another writer has already replaced the token, so the site must
    // be treated as freshly refreshed rather than as logged out.
    const NEW = freshAccess();
    upstream = await mockServer(async (req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/refresh") {
        await t!.app.store.update("xc1", { mgmt: { bearerToken: NEW, refreshToken: "rt-1" } });
        return json({ code: 401, message: "token revoked" }, 401);
      }
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 9 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp();
    await siteWith(t.app, "xc1", jwt({ sub: "1", exp: nowSec() + 30 }), "rt-1");

    const r = await api(t.app, "/api/sites/xc1/balance");
    expect(r.status).toBe(200);
    expect(r.json.balance.remainingUsd).toBe(9);
    // The replay used the token another writer installed, not the stale one.
    expect(meCalls(upstream).at(-1)!.headers["authorization"]).toBe(`Bearer ${NEW}`);
    const view = (await api(t.app, "/api/sites")).json.sites.find((s: any) => s.id === "xc1");
    expect(view.authStatus).toBeUndefined();
    expect(view.authState).toBe("ok");
  }, 20_000);
});

describe("refresh failure classification (transient vs. definitive)", () => {
  test("a 5xx from the refresh endpoint is transient: 502 upstream_unreachable, no needs_relogin", async () => {
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/refresh") return json({ code: 500, message: "boom" }, 500);
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 1 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp();
    await siteWith(t.app, "xc1", jwt({ sub: "1", exp: nowSec() + 30 }), "rt-1");

    const r = await api(t.app, "/api/sites/xc1/balance");
    expect(r.status).toBe(502);
    expect(r.json.error.code).toBe("upstream_unreachable");
    // Locked detail shape: the raw upstream status, host and proxy (none here).
    expect(r.json.error.detail).toMatchObject({ status: 500, viaProxy: null });
    expect(typeof r.json.error.detail.host).toBe("string");
    const view = (await api(t.app, "/api/sites")).json.sites.find((s: any) => s.id === "xc1");
    expect(view.authStatus).toBeUndefined();
    expect(view.authState).toBe("ok");
  }, 20_000);

  test("a network error on the refresh endpoint is transient: 502 upstream_unreachable, no needs_relogin", async () => {
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 1 } });
      return json({ code: 404 }, 404);
    });
    const fetchImpl = ((input: any, init?: any) => {
      const url = typeof input === "string" ? input : input?.url ?? String(input);
      if (url.includes("/api/v1/auth/refresh")) return Promise.reject(new Error("network down"));
      return fetch(input, init);
    }) as typeof fetch;
    t = await makeApp({ fetchImpl });
    await siteWith(t.app, "xc1", jwt({ sub: "1", exp: nowSec() + 30 }), "rt-1");

    const r = await api(t.app, "/api/sites/xc1/balance");
    expect(r.status).toBe(502);
    expect(r.json.error.code).toBe("upstream_unreachable");
    // A request that never got a response reports status 0.
    expect(r.json.error.detail).toMatchObject({ status: 0, viaProxy: null });
    const view = (await api(t.app, "/api/sites")).json.sites.find((s: any) => s.id === "xc1");
    expect(view.authStatus).toBeUndefined();
  }, 20_000);

  test("an upstream 5xx on the balance GET is transient: markAuthFailure early-exits", async () => {
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/me") return json({ code: 500, message: "upstream down" }, 500);
      return json({ code: 404 }, 404);
    });
    t = await makeApp();
    // A long-lived token: no proactive refresh, so the 5xx is seen directly.
    await siteWith(t.app, "xc1", jwt({ sub: "1", iat: nowSec(), exp: nowSec() + 30 * 86400 }), "rt-1");

    const r = await api(t.app, "/api/sites/xc1/balance");
    expect(r.status).toBe(502);
    expect(r.json.error.code).toBe("balance_failed");
    const view = (await api(t.app, "/api/sites")).json.sites.find((s: any) => s.id === "xc1");
    expect(view.authStatus).toBeUndefined();
    expect(view.authState).toBe("ok");
  }, 20_000);

  test("a 401 from the refresh endpoint is definitive: needs_relogin + token_expired", async () => {
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/refresh") return json({ code: 401, message: "bad refresh" }, 401);
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 1 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp();
    await siteWith(t.app, "xc1", jwt({ sub: "1", exp: nowSec() + 30 }), "rt-1");

    const r = await api(t.app, "/api/sites/xc1/balance");
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("token_expired");
    const view = (await api(t.app, "/api/sites")).json.sites.find((s: any) => s.id === "xc1");
    expect(view.authStatus).toBe("needs_relogin");
    expect(view.authState).toBe("needs_relogin");
  }, 20_000);
});

describe("per-site cross-process refresh lock", () => {
  test("a held refresh lock fails with 409 refresh_busy instead of racing a 2nd refresh", async () => {
    const base = nowSec() * 1000;
    let n = 0;
    const now = () => base + n++ * 500; // advance fast enough to bound the 5s wait
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/refresh") return json({ code: 0, data: { access_token: freshAccess() } });
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 1 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp({ now });
    await createSite(t.app, {
      origin: upstream.url,
      id: "xc1",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", exp: Math.floor(base / 1000) + 30 }), refreshToken: "rt-1" },
      checkinMode: "manual_link",
    });

    const held = await acquireCheckinLock(refreshLockPath(t.app.paths, "xc1"), { now: () => base });
    expect(held).not.toBeNull();
    try {
      const r = await api(t.app, "/api/sites/xc1/balance");
      // Contract: a refresh already in progress is a conflict, not a gateway error.
      expect(r.status).toBe(409);
      expect(r.json.error.code).toBe("refresh_busy");
      expect(r.json.error.detail).toEqual({ retryable: true });
      expect(refreshCalls(upstream).length).toBe(0);
      const view = (await api(t.app, "/api/sites")).json.sites.find((s: any) => s.id === "xc1");
      expect(view.authStatus).toBeUndefined();
    } finally {
      await held!.release();
    }
  }, 20_000);

  test("a second app over the same dataDir reuses the refreshed token (no 2nd refresh)", async () => {
    const dir = await tempDir("wh-xproc-");
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/refresh") return json({ code: 0, data: { access_token: freshAccess() } });
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 2 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp({ dataDir: dir });
    t2 = await makeApp({ dataDir: dir });
    await siteWith(t.app, "xc1", jwt({ sub: "1", exp: nowSec() + 30 }), "rt-1");

    const a = await api(t.app, "/api/sites/xc1/balance");
    expect(a.status).toBe(200);
    // The refreshed token lives in the shared vault, so the 2nd app skips refresh.
    const b = await api(t2.app, "/api/sites/xc1/balance");
    expect(b.status).toBe(200);
    expect(refreshCalls(upstream).length).toBe(1);
    expect(meCalls(upstream).length).toBe(2);
  }, 20_000);
});

describe("idempotent GET replay and non-idempotent POST", () => {
  test("a 401 on the balance GET replays exactly once after a forced refresh", async () => {
    let me = 0;
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/refresh") return json({ code: 0, data: { access_token: freshAccess() } });
      if (p === "/api/v1/auth/me") {
        me++;
        return me === 1 ? json({ code: 401, message: "expired" }, 401) : json({ code: 0, data: { balance: 7 } });
      }
      return json({ code: 404 }, 404);
    });
    t = await makeApp();
    await siteWith(t.app, "xc1", jwt({ sub: "1", exp: nowSec() + 30 }), "rt-1");

    const r = await api(t.app, "/api/sites/xc1/balance");
    expect(r.status).toBe(200);
    expect(r.json.balance.remainingUsd).toBe(7);
    expect(meCalls(upstream).length).toBe(2); // initial + one replay
    expect(refreshCalls(upstream).length).toBe(2); // proactive + forced
  }, 20_000);

  test("a 401 on the check-in POST is NOT replayed and fails the day", async () => {
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 1 } });
      if (p === "/api/v1/user/checkin") return json({ code: 401, message: "unauthorized" }, 401);
      return json({ code: 404 }, 404);
    });
    t = await makeApp();
    // Long-lived token: no proactive refresh, so only the POST should be seen.
    await createAutoSite(t.app, {
      origin: upstream.url,
      id: "xc1",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1", iat: nowSec(), exp: nowSec() + 30 * 86400 }), refreshToken: "rt-1" },
    });

    const r = await api(t.app, "/api/sites/xc1/checkin", { method: "POST", body: { dryRun: false } });
    expect(r.status).toBe(200);
    expect(r.json.result.status).toBe("fail");
    const checkins = upstream.requests.filter((x) => x.path === "/api/v1/user/checkin");
    expect(checkins.length).toBe(1);
    expect(checkins[0].method).toBe("POST");
    expect(refreshCalls(upstream).length).toBe(0);
  }, 20_000);
});

describe("adaptive refresh window", () => {
  test("a short-lived token refreshes at half its own lifetime, not the 2h ceiling", async () => {
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/refresh") return json({ code: 0, data: { access_token: freshAccess() } });
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 1 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp();
    const now = nowSec();
    // lifetime 1h => window 30min. remaining 40min (>30m) => no refresh.
    await siteWith(t.app, "far", jwt({ sub: "1", iat: now - 1200, exp: now + 2400 }), "rt-far");
    // remaining 20min (<30m) => refresh.
    await siteWith(t.app, "near", jwt({ sub: "1", iat: now - 2400, exp: now + 1200 }), "rt-near");

    expect((await api(t.app, "/api/sites/far/balance")).status).toBe(200);
    expect((await api(t.app, "/api/sites/near/balance")).status).toBe(200);

    const calls = refreshCalls(upstream);
    expect(calls.length).toBe(1);
    expect(calls[0].body).toContain("rt-near");
    // The far site was called with its own original token, i.e. never refreshed.
    expect(meCalls(upstream).some((c) => c.headers["authorization"] === `Bearer ${jwt({ sub: "1", iat: now - 1200, exp: now + 2400 })}`)).toBe(true);
  }, 20_000);

  test("a long-lived token uses the 2h ceiling", async () => {
    upstream = await mockServer((req) => {
      const p = new URL(req.url).pathname;
      if (p === "/api/v1/auth/refresh") return json({ code: 0, data: { access_token: freshAccess() } });
      if (p === "/api/v1/auth/me") return json({ code: 0, data: { balance: 1 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp();
    const now = nowSec();
    // lifetime Multi-day => window caps at 2h. remaining 3h (>2h) => no refresh.
    await siteWith(t.app, "far", jwt({ sub: "1", iat: now - 7 * 86400, exp: now + 3 * 3600 }), "rt-far");
    // remaining 1h (<2h) => refresh.
    await siteWith(t.app, "near", jwt({ sub: "1", iat: now - 7 * 86400, exp: now + 3600 }), "rt-near");

    expect((await api(t.app, "/api/sites/far/balance")).status).toBe(200);
    expect((await api(t.app, "/api/sites/near/balance")).status).toBe(200);

    const calls = refreshCalls(upstream);
    expect(calls.length).toBe(1);
    expect(calls[0].body).toContain("rt-near");
  }, 20_000);
});

function jsonWithCookies(data: unknown, cookies: string[]): Response {
  const response = json(data);
  for (const cookie of cookies) response.headers.append("Set-Cookie", cookie);
  return response;
}

describe("persistent login renewal", () => {
  test("cookie refresh rotates the session immediately and keeps the new cookie across restart and next-day renewal", async () => {
    let clock = nowSec() * 1000;
    let rotations = 0;
    upstream = await mockServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/user/auth/refresh") {
        rotations++;
        return jsonWithCookies({
          success: true,
          data: {
            access_token: jwt({ sub: "1", iat: clock / 1000, exp: clock / 1000 + 86400 }),
            access_expires_at: clock / 1000 + 86400,
          },
        }, [
          `session=rotated-${rotations}; Path=/; Expires=Thu, 01 Jan 2099 00:00:00 GMT; HttpOnly`,
          `csrf=csrf-${rotations}; Path=/; SameSite=Lax`,
          "obsolete=; Path=/; Max-Age=0",
        ]);
      }
      if (path === "/api/user/self") {
        if (!req.headers.get("cookie")?.includes(`session=rotated-${rotations}`)) {
          return json({ success: false, message: "stale session" }, 401);
        }
        return json({ success: true, data: { quota: 2500000, used_quota: 0 } });
      }
      return json({ success: false }, 404);
    });
    t = await makeApp({ now: () => clock });
    await createSite(t.app, {
      origin: upstream.url,
      id: "cookie-renewal",
      siteType: "new-api-session",
      apiKey: undefined,
      mgmt: { cookie: "session=original; stable=keep; obsolete=remove", userId: "1" },
      checkinMode: "manual_link",
    });

    const first = await api(t.app, "/api/sites/cookie-renewal/balance");
    expect(first.status).toBe(200);
    expect(first.json.balance.remainingUsd).toBe(5);
    const saved = (await t.app.store.credential("cookie-renewal")).mgmt!;
    expect(saved.cookie).toContain("session=rotated-1");
    expect(saved.cookie).toContain("csrf=csrf-1");
    expect(saved.cookie).toContain("stable=keep");
    expect(saved.cookie).not.toContain("obsolete=");
    expect(saved.cookie).not.toContain("Expires=");
    expect(saved.cookie).not.toContain("HttpOnly");
    expect(saved.cookie).not.toContain("Path=");
    expect(saved.userId).toBe("1");
    expect(first.headers.get("set-cookie")).toBeNull();

    await t.app.close();
    t2 = await makeApp({ dataDir: t.dir, now: () => clock });
    expect((await api(t2.app, "/api/sites/cookie-renewal/balance")).status).toBe(200);
    expect(countPath(upstream, "/api/user/auth/refresh")).toBe(1);

    clock += 25 * 3600 * 1000;
    expect((await api(t2.app, "/api/sites/cookie-renewal/balance")).status).toBe(200);
    const refreshes = upstream.requests.filter((request) => request.path === "/api/user/auth/refresh");
    expect(refreshes.length).toBe(2);
    expect(refreshes[0].headers.cookie).toContain("session=original");
    expect(refreshes[1].headers.cookie).toContain("session=rotated-1");
    expect(refreshes[1].headers.cookie).toContain("csrf=csrf-1");
    expect(refreshes[1].headers.cookie).not.toContain("obsolete=");
    expect(refreshes.every((request) => request.body === "")).toBe(true);
    const selves = upstream.requests.filter((request) => request.path === "/api/user/self");
    expect(selves[0].headers.cookie).toContain("session=rotated-1");
    expect(selves.at(-1)!.headers.cookie).toContain("session=rotated-2");
    expect((await t2.app.store.credential("cookie-renewal")).mgmt!.cookie).toContain("session=rotated-2");
  }, 20_000);

  test("classic New-API saves cookie rotations from management GETs for subsequent balance, token-list and token-key requests", async () => {
    let selfReads = 0;
    upstream = await mockServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/user/self") {
        selfReads++;
        return jsonWithCookies({ success: true, data: { quota: 500000, used_quota: 0 } }, [
          `session=after-self-${selfReads}; Path=/; HttpOnly`,
        ]);
      }
      if (path === "/api/token/") {
        return jsonWithCookies({ success: true, data: [{ id: 7, name: "test" }] }, [
          "session=after-tokens; Path=/; HttpOnly",
        ]);
      }
      if (path === "/api/token/7") {
        return jsonWithCookies({ success: true, data: { key: "sk-local-test-key" } }, [
          "session=after-key; Path=/; HttpOnly",
        ]);
      }
      return json({ success: false }, 404);
    });
    t = await makeApp();
    await createSite(t.app, {
      origin: upstream.url,
      id: "classic-cookie",
      siteType: "new-api",
      apiKey: undefined,
      mgmt: { cookie: "session=before-self; preference=keep", userId: "1" },
      checkinMode: "manual_link",
    });

    expect((await api(t.app, "/api/sites/classic-cookie/balance")).status).toBe(200);
    expect((await api(t.app, "/api/sites/classic-cookie/tokens")).status).toBe(200);
    expect((await api(t.app, "/api/sites/classic-cookie/tokens/7/key")).status).toBe(200);
    expect((await api(t.app, "/api/sites/classic-cookie/balance")).status).toBe(200);

    expect(upstream.requests.length).toBe(4);
    expect(upstream.requests[0].headers.cookie).toContain("session=before-self");
    expect(upstream.requests[1].headers.cookie).toContain("session=after-self-1");
    expect(upstream.requests[2].headers.cookie).toContain("session=after-tokens");
    expect(upstream.requests[3].headers.cookie).toContain("session=after-key");
    expect(upstream.requests.every((request) => request.headers.cookie.includes("preference=keep"))).toBe(true);
    expect((await t.app.store.credential("classic-cookie")).mgmt!.cookie).toContain("session=after-self-2");
    expect(countPath(upstream, "/api/user/auth/refresh")).toBe(0);
  }, 20_000);

  test("a JWT without exp uses the stored absolute expiry to refresh before its next management request", async () => {
    const clock = nowSec() * 1000;
    const renewed = jwt({ sub: "1", iat: clock / 1000, exp: clock / 1000 + 86400 });
    upstream = await mockServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/auth/refresh") return json({ code: 0, data: { access_token: renewed } });
      if (path === "/api/v1/auth/me") return json({ code: 0, data: { balance: 3 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp({ now: () => clock });
    await createSite(t.app, {
      origin: upstream.url,
      id: "no-jwt-exp",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: jwt({ sub: "1" }), refreshToken: "refresh-no-exp", expiresAt: clock + 30000 },
      checkinMode: "manual_link",
    });

    expect((await api(t.app, "/api/sites/no-jwt-exp/balance")).status).toBe(200);
    expect(refreshCalls(upstream).length).toBe(1);
    expect(refreshCalls(upstream)[0].body).toContain("refresh-no-exp");
    expect(meCalls(upstream)[0].headers.authorization).toBe(`Bearer ${renewed}`);
    expect((await t.app.store.credential("no-jwt-exp")).mgmt!.expiresAt).toBe(clock + 86400000);
  }, 20_000);

  test("opaque access tokens persist expires_in and the rotated refresh token across restart until the next expiry", async () => {
    let clock = nowSec() * 1000;
    let rotations = 0;
    upstream = await mockServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/v1/auth/refresh") {
        rotations++;
        return json({ code: 0, data: {
          access_token: `opaque-access-${rotations}`,
          refresh_token: `opaque-refresh-${rotations}`,
          expires_in: 86400,
        } });
      }
      if (path === "/api/v1/auth/me") return json({ code: 0, data: { balance: 4 } });
      return json({ code: 404 }, 404);
    });
    t = await makeApp({ now: () => clock });
    await createSite(t.app, {
      origin: upstream.url,
      id: "opaque-expiry",
      siteType: "xingchiapi",
      apiKey: undefined,
      mgmt: { bearerToken: "opaque-original", refreshToken: "opaque-refresh-original", expiresAt: clock - 1 },
      checkinMode: "manual_link",
    });

    expect((await api(t.app, "/api/sites/opaque-expiry/balance")).status).toBe(200);
    expect(refreshCalls(upstream).length).toBe(1);
    expect((await t.app.store.credential("opaque-expiry")).mgmt).toMatchObject({
      bearerToken: "opaque-access-1",
      refreshToken: "opaque-refresh-1",
      expiresAt: clock + 86400000,
    });

    await t.app.close();
    t2 = await makeApp({ dataDir: t.dir, now: () => clock });
    expect((await api(t2.app, "/api/sites/opaque-expiry/balance")).status).toBe(200);
    expect(refreshCalls(upstream).length).toBe(1);
    expect(meCalls(upstream).at(-1)!.headers.authorization).toBe("Bearer opaque-access-1");

    clock += 86400001;
    expect((await api(t2.app, "/api/sites/opaque-expiry/balance")).status).toBe(200);
    expect(refreshCalls(upstream).length).toBe(2);
    expect(JSON.parse(refreshCalls(upstream)[1].body)).toEqual({ refresh_token: "opaque-refresh-1" });
    expect(meCalls(upstream).at(-1)!.headers.authorization).toBe("Bearer opaque-access-2");
    expect((await t2.app.store.credential("opaque-expiry")).mgmt!.expiresAt).toBe(clock + 86400000);
  }, 20_000);

  test("upstream cookies stay in the management vault, never reach API responses or logs, and are ignored for API-key-only sites", async () => {
    const original = "original-cookie-private-87a3";
    const rotated = "rotated-cookie-private-293b";
    const key = "api-only-private-47c8";
    upstream = await mockServer(() => jsonWithCookies({ success: true, data: { quota: 500000, used_quota: 0 } }, [
      `session=${rotated}; Path=/; HttpOnly`,
    ]));
    t = await makeApp();
    await createSite(t.app, {
      origin: upstream.url,
      id: "private-mgmt",
      apiKey: undefined,
      mgmt: { cookie: `session=${original}`, userId: "1" },
      checkinMode: "manual_link",
    });
    await createSite(t.app, { origin: upstream.url, id: "api-only", apiKey: key, checkinMode: "manual_link" });

    const management = await api(t.app, "/api/sites/private-mgmt/balance");
    const firstApi = await api(t.app, "/api/sites/api-only/balance");
    const nextApi = await api(t.app, "/api/sites/api-only/balance");
    for (const response of [management, firstApi, nextApi]) {
      expect(response.status).toBe(200);
      expect(response.headers.get("set-cookie")).toBeNull();
    }
    expect((await t.app.store.credential("private-mgmt")).mgmt!.cookie).toBe(`session=${rotated}`);
    expect((await t.app.store.credential("api-only")).mgmt).toBeUndefined();
    expect(upstream.requests.slice(1).every((request) => request.headers.cookie === undefined)).toBe(true);
    expect(upstream.requests.slice(1).every((request) => request.headers.authorization === `Bearer ${key}`)).toBe(true);

    const sites = await api(t.app, "/api/sites");
    const logs = await api(t.app, "/api/logs");
    await t.app.logger.flush();
    const publicData = JSON.stringify([management.json, firstApi.json, nextApi.json, sites.json, logs.json]);
    const logFile = await readFile(t.app.paths.logs, "utf8");
    const siteFile = await readFile(t.app.paths.sites, "utf8");
    const vaultFile = await readFile(t.app.paths.vault, "utf8");
    for (const secret of [original, rotated, key]) {
      expect(publicData).not.toContain(secret);
      expect(logFile).not.toContain(secret);
      expect(siteFile).not.toContain(secret);
      expect(vaultFile).not.toContain(secret);
    }
  }, 20_000);
});
