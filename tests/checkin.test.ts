import { afterEach, describe, expect, test } from "bun:test";
import { makeApp, mockServer, json, api, createSite, type TestApp, type MockServer } from "./helpers.ts";
import { acquireCheckinLock } from "../src/shared/lock.ts";
import { utimes } from "node:fs/promises";
import { join } from "node:path";

let t: TestApp | null = null;
let upstream: MockServer | null = null;

afterEach(async () => {
  if (upstream) await upstream.close();
  if (t) await t.cleanup();
  upstream = null;
  t = null;
});

async function setup(handler: (req: Request, body: string) => Response | Promise<Response>, now?: () => number) {
  upstream = await mockServer(handler);
  t = await makeApp({ now });
  return { app: t.app, origin: upstream.url, upstream };
}

describe("dryRun and real check-in", () => {
  test("POST /checkin defaults to dryRun and never hits the sign-in path", async () => {
    const { app, origin, upstream } = await setup((req) => {
      if (req.method === "GET" && new URL(req.url).pathname === "/api/user/self") {
        return json({ success: true, data: { quota: 500000, used_quota: 1000 } });
      }
      return json({ success: true }, 200);
    });
    await createSite(app, { origin, id: "dry1" });
    const r = await api(app, "/api/sites/dry1/checkin", { method: "POST", body: {} });
    expect(r.status).toBe(200);
    expect(r.json.result.dryRun).toBe(true);
    expect(r.json.result.status).toBe("dry");
    expect(upstream.requests.filter((x) => x.path === "/api/user/sign_in").length).toBe(0);
    expect(upstream.requests.length).toBe(1);
  });

  test("explicit dryRun=false posts once, then same-day repeat is idempotent", async () => {
    const { app, origin, upstream } = await setup((req) => {
      if (new URL(req.url).pathname === "/api/user/sign_in") return json({ success: true });
      return json({ success: true, data: { quota: 1 } });
    });
    await createSite(app, { origin, id: "real1" });
    const first = await api(app, "/api/sites/real1/checkin", { method: "POST", body: { dryRun: false } });
    expect(first.status).toBe(200);
    expect(first.json.result.ok).toBe(true);
    expect(first.json.result.status).toBe("ok");
    const second = await api(app, "/api/sites/real1/checkin", { method: "POST", body: { dryRun: false } });
    expect(second.json.result.idempotent).toBe(true);
    expect(upstream.requests.filter((x) => x.path === "/api/user/sign_in").length).toBe(1);
  });

  test("302 is not followed and is reported as a manual_only diagnosis", async () => {
    const { app, origin, upstream } = await setup((req) => {
      const res = json({ ok: true });
      res.headers.set("Set-Cookie", "session=should-not-leak");
      res.headers.set("Location", "/login");
      return new Response("", { status: 302, headers: res.headers });
    });
    await createSite(app, { origin, id: "redir" });
    const r = await api(app, "/api/sites/redir/checkin", { method: "POST", body: { dryRun: true } });
    expect(r.status).toBe(200);
    expect(r.json.result.ok).toBe(false);
    expect(r.json.result.message).toContain("302");
    expect(r.json.result.message).toContain("manual_only");
    expect(upstream.requests.length).toBe(1);
    expect(r.headers.get("set-cookie")).toBeNull();
  });

  test("401 and JS challenge produce distinct diagnoses without changing config", async () => {
    let mode: "401" | "challenge" = "401";
    const { app, origin } = await setup(() => {
      if (mode === "401") return new Response("unauthorized", { status: 401 });
      return new Response("<html>Just a moment</html>", { status: 200 });
    });
    await createSite(app, { origin, id: "diag" });
    const a = await api(app, "/api/sites/diag/checkin", { method: "POST", body: { dryRun: true } });
    expect(a.json.result.message).toContain("401");
    mode = "challenge";
    const b = await api(app, "/api/sites/diag/checkin", { method: "POST", body: { dryRun: true } });
    expect(b.json.result.message).toContain("JavaScript");
    const site = await api(app, "/api/sites");
    expect(site.json.sites[0].checkinMode).toBe("manual_only");
  });
});

describe("http_auto gate and manual punch idempotency", () => {
  test("switching to http_auto requires a same-day dryRun success", async () => {
    const { app, origin } = await setup(() => json({ success: true, data: { quota: 1 } }));
    await createSite(app, { origin, id: "gate" });
    const denied = await api(app, "/api/sites/gate", { method: "PATCH", body: { checkinMode: "http_auto" } });
    expect(denied.status).toBe(409);
    expect(denied.json.error.code).toBe("dry_run_required");

    const dry = await api(app, "/api/sites/gate/checkin", { method: "POST", body: { dryRun: true } });
    expect(dry.json.result.ok).toBe(true);
    const allowed = await api(app, "/api/sites/gate", { method: "PATCH", body: { checkinMode: "http_auto" } });
    expect(allowed.status).toBe(200);
    expect(allowed.json.site.checkinMode).toBe("http_auto");
  });

  test("creating a site directly as http_auto is rejected", async () => {
    const { app, origin } = await setup(() => json({ success: true }));
    const r = await api(app, "/api/sites", {
      method: "POST",
      body: { id: "direct-auto", name: "x", origin, deployTarget: "local_only", checkinMode: "http_auto" },
    });
    expect(r.status).toBe(409);
  });

  test("manual punch is same-day idempotent, increments next day, resets after a gap", async () => {
    let clock = Date.parse("2026-01-01T10:00:00+08:00");
    const { app, origin } = await setup(() => json({ success: true }), () => clock);
    await createSite(app, { origin, id: "punch" });
    const a = await api(app, "/api/sites/punch/manual-checkin", { method: "POST", body: { note: "day1" } });
    expect(a.json.result.streak).toBe(1);
    const again = await api(app, "/api/sites/punch/manual-checkin", { method: "POST", body: {} });
    expect(again.json.result.idempotent).toBe(true);
    expect(again.json.result.streak).toBe(1);

    clock = Date.parse("2026-01-02T09:00:00+08:00");
    const b = await api(app, "/api/sites/punch/manual-checkin", { method: "POST", body: {} });
    expect(b.json.result.streak).toBe(2);

    clock = Date.parse("2026-01-04T09:00:00+08:00");
    const c = await api(app, "/api/sites/punch/manual-checkin", { method: "POST", body: {} });
    expect(c.json.result.streak).toBe(1);
  });
});

describe("startup catch-up and file lock", () => {
  test("two concurrent catch-ups only check in once", async () => {
    let clock = Date.parse("2026-02-01T08:00:00+08:00");
    let signIns = 0;
    const { app, origin } = await setup(async (req) => {
      if (new URL(req.url).pathname === "/api/user/sign_in") {
        signIns++;
        await new Promise((r) => setTimeout(r, 200));
        return json({ success: true });
      }
      return json({ success: true, data: { quota: 1 } });
    }, () => clock);
    await createSite(app, { origin, id: "auto1" });
    await api(app, "/api/sites/auto1/checkin", { method: "POST", body: { dryRun: true } });
    await api(app, "/api/sites/auto1", { method: "PATCH", body: { checkinMode: "http_auto" } });

    clock = Date.parse("2026-02-01T08:00:01+08:00");
    // same day already has a dry record; clear it by moving to the next day
    clock = Date.parse("2026-02-02T08:00:00+08:00");
    const [a, b] = await Promise.all([app.runCatchup(), app.runCatchup()]);
    expect(a.skipped || b.skipped).toBe(true);
    expect(signIns).toBe(1);
    expect(a.ok + b.ok).toBe(1);
  });

  test("a failure today stops automatic retries until the user retries manually", async () => {
    let clock = Date.parse("2026-03-01T08:00:00+08:00");
    let signIns = 0;
    const { app, origin } = await setup((req) => {
      if (new URL(req.url).pathname === "/api/user/sign_in") {
        signIns++;
        return json({ success: false, message: "maintenance" }, 500);
      }
      return json({ success: true, data: { quota: 1 } });
    }, () => clock);
    await createSite(app, { origin, id: "fail1" });
    await api(app, "/api/sites/fail1/checkin", { method: "POST", body: { dryRun: true } });
    await api(app, "/api/sites/fail1", { method: "PATCH", body: { checkinMode: "http_auto" } });

    clock = Date.parse("2026-03-02T08:00:00+08:00");
    const first = await app.runCatchup();
    expect(first.failed).toBe(1);
    const second = await app.runCatchup();
    expect(second.checked).toBe(0);
    expect(signIns).toBe(1);
  });

  test("stale lock older than 10 minutes can be taken over", async () => {
    const dir = await import("./helpers.ts").then((m) => m.tempDir("wh-lock-"));
    const lockPath = join(dir, "checkin.lock");
    const first = await acquireCheckinLock(lockPath);
    expect(first).not.toBeNull();
    const blocked = await acquireCheckinLock(lockPath);
    expect(blocked).toBeNull();
    await first!.release();

    const second = await acquireCheckinLock(lockPath);
    expect(second).not.toBeNull();
    const old = new Date(Date.now() - 11 * 60_000);
    await utimes(lockPath, old, old).catch(() => {});
    // The lock is held by "second"; simulate a stale file by releasing and
    // writing a new one with an old mtime.
    await second!.release();
    const { writeFile } = await import("node:fs/promises");
    await writeFile(lockPath, JSON.stringify({ pid: 999, at: old.getTime() }));
    await utimes(lockPath, old, old);
    const taken = await acquireCheckinLock(lockPath);
    expect(taken).not.toBeNull();
    await taken!.release();
  });
});
