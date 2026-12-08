import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Site } from "../../../../shared/types.ts";
import { newApiSessionAdapter } from "./index.ts";

function site(overrides: Partial<Site> = {}): Site {
  return {
    id: "nas1",
    remoteId: "nas1",
    name: "NAS",
    origin: "https://nas.example",
    baseUrl: "https://nas.example",
    siteType: "new-api-session",
    proto: "openai",
    checkinMode: "browser_assist",
    deployTarget: "local_only",
    quotaPerUsd: 500_000,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("new-api-session adapter (fixture-free contract)", () => {
  test("declares its id, verification and bearer auth", () => {
    expect(newApiSessionAdapter.id).toBe("new-api-session");
    // The check-in POST envelope was never executed on a live site.
    expect(newApiSessionAdapter.verified).toEqual({ balance: true, checkin: "pending" });
    expect(newApiSessionAdapter.bearerAuth).toBe(true);
  });

  test("matches observed fork hosts without claiming regular New-API sites", () => {
    const snapshot = {
      origin: "https://classic.example",
      status: "ok" as const,
      httpStatus: 200,
      data: { quota_per_unit: 500000, checkin_enabled: true },
      setup: null,
    };
    expect(newApiSessionAdapter.match?.(snapshot)).toBe(false);
    expect(newApiSessionAdapter.match?.({ ...snapshot, origin: "https://us-3.nianhuaapi.com" })).toBe(true);
  });

  test("refresh is cookie-authenticated with no body", () => {
    const plan = newApiSessionAdapter.refresh!;
    expect(plan.usesCookie).toBe(true);
    expect(plan.body?.("")).toBeUndefined();
    expect(plan.url(site())).toBe("https://nas.example/api/user/auth/refresh");
  });

  test("refresh parse reads access_token and absolute access_expires_at", () => {
    const plan = newApiSessionAdapter.refresh!;
    const jwt = "a.b.c";
    const parsed = plan.parse({
      success: true,
      data: { access_token: jwt, access_expires_at: 1_800_000_000, token_type: "Bearer" },
    });
    expect(parsed?.bearerToken).toBe(jwt);
    expect(parsed?.expiresAt).toBe(1_800_000_000 * 1000);
    // A non-JWT token is rejected rather than stored as a Bearer.
    expect(plan.parse({ data: { access_token: "opaque" } })).toBeNull();
  });

  test("check-in status reads data.stats.checked_in_today for the current month", () => {
    const status = newApiSessionAdapter.checkinStatus!;
    // 2026-12-02T01:00:00Z == 09:00 UTC+8, still December.
    const now = Date.UTC(2026, 11, 2, 1, 0, 0);
    expect(status.url(site(), now)).toBe("https://nas.example/api/user/checkin?month=2026-12");
    expect(status.parse({ success: true, data: { stats: { checked_in_today: true } } })).toBe(true);
    expect(status.parse({ success: true, data: { stats: { checked_in_today: false } } })).toBe(false);
  });

  test("check-in defaults to /api/user/checkin", () => {
    expect(newApiSessionAdapter.defaultCheckinPath).toBe("/api/user/checkin");
    expect(newApiSessionAdapter.checkinUrl(site())).toBe("https://nas.example/api/user/checkin");
  });

  test("an already-checked-in repeat is idempotent, not a failed day", () => {
    const outcome = { status: 400, ok: false, body: "", headers: {}, redirected: false };
    for (const message of ["Already checked in today", "今日已签到", "已经签到"]) {
      const verdict = newApiSessionAdapter.parseCheckin({ success: false, message }, outcome);
      expect(verdict.ok).toBe(true);
      expect(verdict.alreadyDone).toBe(true);
    }
    const real = newApiSessionAdapter.parseCheckin({ success: false, message: "checkin disabled" }, outcome);
    expect(real.ok).toBe(false);
  });

  test("capture hints do not narrow the cookie jar (HttpOnly name unverified)", () => {
    expect(newApiSessionAdapter.captureHints?.(site())).toEqual({ storage: [], cookies: [] });
  });
});

describe("new-api-session: create defaults and draft confirm", () => {
  test("a site created with no checkinPath stores /api/user/checkin", async () => {
    const { createApp } = await import("../../../app.ts");
    const dir = await mkdtemp(join(tmpdir(), "wh-nas-"));
    const app = await createApp({ dataDir: dir, port: 0, startCatchup: false, hardenAcl: false });
    try {
      await app.store.create({
        id: "nas3",
        name: "NAS3",
        origin: "https://nas3.example",
        siteType: "new-api-session",
        deployTarget: "local_only",
        checkinMode: "manual_link",
        mgmt: { cookie: "session=x" },
      });
      const stored = (await app.store.list()).find((s) => s.id === "nas3")!;
      expect(stored.checkinPath).toBe("/api/user/checkin");
      expect(newApiSessionAdapter.checkinUrl(stored)).toBe("https://nas3.example/api/user/checkin");
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a cookie-only capture drafts as new-api-session; confirm honours body.siteType", async () => {
    const { createApp } = await import("../../../app.ts");
    const dir = await mkdtemp(join(tmpdir(), "wh-nas-"));
    const app = await createApp({ dataDir: dir, port: 0, startCatchup: false, hardenAcl: false });
    const EXT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    const call = (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${app.port}${path}`, {
        ...init,
        headers: { "Content-Type": "application/json", Origin: EXT, ...(init.headers as any) },
      });
    try {
      const code = (await (await call("/api/extension/pair-code", { method: "POST", headers: { "X-Plugin-Token": app.token } })).json()).code as string;
      const token = (await (await call("/api/extension/pair", {
        method: "POST",
        body: JSON.stringify({ code }),
      })).json()).token as string;
      // Cookie only, zero storage slots: the classic New-API hint `user.id` is absent.
      const captured = await (await call("/api/extension/capture", {
        method: "POST",
        headers: { "X-Extension-Token": token },
        body: JSON.stringify({
          origin: "https://fork.example",
          cookies: [{ name: "new_api_has_session", value: "1", domain: "fork.example" }],
          localStorage: {},
        }),
      })).json();
      expect(captured.draft.siteType).toBe("new-api-session");

      const confirmed = await call(`/api/sites/drafts/${encodeURIComponent(captured.draft.id)}/confirm`, {
        method: "POST",
        headers: { "X-Plugin-Token": app.token },
        body: JSON.stringify({ siteType: "new-api" }),
      });
      expect(confirmed.status).toBe(201);
      expect((await confirmed.json()).site.siteType).toBe("new-api");

      const bad = await call("/api/sites/drafts/nope/confirm", {
        method: "POST",
        headers: { "X-Plugin-Token": app.token },
        body: "{}",
      });
      expect(bad.status).toBe(404);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("confirm rejects an unregistered siteType with 400 invalid_siteType", async () => {
    const { createApp } = await import("../../../app.ts");
    const dir = await mkdtemp(join(tmpdir(), "wh-nas-"));
    const app = await createApp({ dataDir: dir, port: 0, startCatchup: false, hardenAcl: false });
    const EXT = "chrome-extension://abcdefghijklmnopabcdefghijklmnop";
    const call = (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${app.port}${path}`, {
        ...init,
        headers: { "Content-Type": "application/json", Origin: EXT, ...(init.headers as any) },
      });
    try {
      const code = (await (await call("/api/extension/pair-code", { method: "POST", headers: { "X-Plugin-Token": app.token } })).json()).code as string;
      const token = (await (await call("/api/extension/pair", { method: "POST", body: JSON.stringify({ code }) })).json()).token as string;
      const captured = await (await call("/api/extension/capture", {
        method: "POST",
        headers: { "X-Extension-Token": token },
        body: JSON.stringify({
          origin: "https://fork2.example",
          cookies: [{ name: "c", value: "1", domain: "fork2.example" }],
          localStorage: {},
        }),
      })).json();
      const r = await call(`/api/sites/drafts/${encodeURIComponent(captured.draft.id)}/confirm`, {
        method: "POST",
        headers: { "X-Plugin-Token": app.token },
        body: JSON.stringify({ siteType: "not-a-registered-adapter" }),
      });
      expect(r.status).toBe(400);
      expect((await r.json()).error.code).toBe("invalid_siteType");
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("new-api-session: expired token with cookie refresh", () => {
  test("an expired access token with a stored cookie is refreshable, not needs_relogin", async () => {
    const { createApp } = await import("../../../app.ts");
    const dir = await mkdtemp(join(tmpdir(), "wh-nas-"));
    const app = await createApp({ dataDir: dir, port: 0, startCatchup: false, hardenAcl: false });
    try {
      const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const expired = `${b64({ alg: "none" })}.${b64({ sub: "1", exp: Math.floor(Date.now() / 1000) - 60 })}.sig`;
      await app.store.create({
        id: "nas2",
        name: "NAS2",
        origin: "https://nas2.example",
        siteType: "new-api-session",
        deployTarget: "local_only",
        checkinMode: "browser_assist",
        mgmt: { cookie: "session=x", bearerToken: expired },
      });
      const view = (await app.store.views()).find((v) => v.id === "nas2")!;
      expect(view.token?.expired).toBe(true);
      expect(view.token?.refreshable).toBe(true);
      expect(view.authState).toBe("ok");
      expect(view.hasRefreshToken).toBe(true);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("new-api-session: check-in status pre-check", () => {
  test("an already-checked-in status probe skips the POST", async () => {
    const { createApp } = await import("../../../app.ts");
    const { mockServer, json } = await import("../../../../../tests/helpers.ts");
    const server = await mockServer((req) => {
      const path = new URL(req.url).pathname;
      if (path === "/api/user/auth/refresh") {
        return json({ success: true, data: { access_token: "a.b.c", access_expires_at: Math.floor(Date.now() / 1000) + 3600 } });
      }
      if (path === "/api/user/checkin") {
        return json({ success: true, data: { stats: { checked_in_today: true } } });
      }
      if (path === "/api/user/self") {
        return json({ success: true, data: { quota: 0, used_quota: 0 } });
      }
      return json({}, 404);
    });
    const dir = await mkdtemp(join(tmpdir(), "wh-nas-"));
    const app = await createApp({ dataDir: dir, port: 0, startCatchup: false, hardenAcl: false });
    try {
      await app.store.create({
        id: "nas4",
        name: "NAS4",
        origin: server.url,
        siteType: "new-api-session",
        deployTarget: "local_only",
        // Direct call to httpCheckinWithCredential; the http_auto gate lives in httpCheckin.
        checkinMode: "manual_link",
        mgmt: { cookie: "session=x" },
      });
      const { httpCheckinWithCredential } = await import("../../../checkin.ts");
      const cred = await app.store.credential("nas4");
      const result = await httpCheckinWithCredential(
        app.ctx,
        await app.store.require("nas4"),
        { kind: "mgmt", mgmt: cred.mgmt! },
        "auto",
      );
      expect(result.ok).toBe(true);
      expect(result.idempotent).toBe(true);
      expect(result.status).toBe("ok");
      const posts = server.requests.filter((r) => r.method === "POST" && r.path === "/api/user/checkin");
      expect(posts.length).toBe(0);
    } finally {
      await app.close();
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Fixture-driven checks against the shapes recorded in `fixture.json`.
 *
 * Provenance matters here: `auth_refresh` and the two `checkin_status_*` shapes
 * were observed on the live sites, while `checkin_ok_derived` /
 * `checkin_already_derived` were read out of the sites' own client bundle and
 * were never executed. The derived cases pin today's parsing so a later real
 * capture is a change, not a silent drift — they do NOT justify flipping
 * `verified.checkin`.
 */
describe("new-api-session: recorded wire shapes", () => {
  test("refresh parse accepts the observed envelope (absolute seconds -> ms)", async () => {
    const { default: fixture } = await import("./fixture.json");
    const parsed = newApiSessionAdapter.refresh!.parse(fixture.auth_refresh);
    expect(parsed).not.toBeNull();
    expect(parsed!.expiresAt).toBe(fixture.auth_refresh.data.access_expires_at * 1000);
    expect(parsed!.bearerToken.split(".").length).toBe(3);
  });

  test("check-in status reads checked_in_today from both observed shapes", async () => {
    const { default: fixture } = await import("./fixture.json");
    const status = newApiSessionAdapter.checkinStatus!;
    expect(status.parse(fixture.checkin_status_not_yet)).toBe(false);
    expect(status.parse(fixture.checkin_status_done)).toBe(true);
  });

  test("the recorded 'done' shape carries a quota_awarded record", async () => {
    const { default: fixture } = await import("./fixture.json");
    const records = fixture.checkin_status_done.data.stats.records;
    expect(records.length).toBe(1);
    expect(typeof records[0].checkin_date).toBe("string");
    expect(typeof records[0].quota_awarded).toBe("number");
  });

  test("derived success envelope is treated as success (today's contract)", async () => {
    const { default: fixture } = await import("./fixture.json");
    const outcome = { status: 200, ok: true, body: "", headers: {}, redirected: false };
    const verdict = newApiSessionAdapter.parseCheckin(fixture.checkin_ok_derived, outcome);
    expect(verdict.ok).toBe(true);
    expect(verdict.alreadyDone).toBeUndefined();
  });

  test("derived 'already checked in' envelope is idempotent, not a failure", async () => {
    const { default: fixture } = await import("./fixture.json");
    const outcome = { status: 400, ok: false, body: "", headers: {}, redirected: false };
    const verdict = newApiSessionAdapter.parseCheckin(fixture.checkin_already_derived, outcome);
    expect(verdict.ok).toBe(true);
    expect(verdict.alreadyDone).toBe(true);
  });
});
