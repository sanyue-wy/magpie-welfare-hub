import { afterEach, describe, expect, test } from "bun:test";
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
