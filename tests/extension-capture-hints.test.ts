import { afterEach, describe, expect, test } from "bun:test";
import { api, createSite, makeApp, type TestApp } from "./helpers.ts";

/**
 * End-to-end coverage for `GET /api/extension/capture-hints`: the extension-token
 * gate, the missing/invalid/unknown-origin responses, and the resolved hint set
 * for a known site. The unit-level shape of `captureHintsFor`/`emptyCaptureHints`
 * is covered in src/service; this file drives the real route.
 */

const EXT_ID = "edihnbmjiejijiaggocockknmgnkhmoo";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;

let t: TestApp | null = null;

afterEach(async () => {
  if (t) await t.cleanup();
  t = null;
});

/** Page-authenticated pair-code issue; returns the 6-digit code. */
async function issueCode(app: TestApp["app"]): Promise<string> {
  const r = await api(app, "/api/extension/pair-code", { method: "POST" });
  expect(r.status).toBe(200);
  return r.json.code as string;
}

async function pair(app: TestApp["app"], code: string): Promise<string> {
  const r = await api(app, "/api/extension/pair", { method: "POST", body: { code }, token: "", origin: EXT_ORIGIN });
  expect(r.status).toBe(200);
  return r.json.token as string;
}

/** A capture-hints request from the pinned extension origin. */
function hints(app: TestApp["app"], query: string, token: string) {
  return api(app, `/api/extension/capture-hints${query}`, {
    token: "",
    origin: EXT_ORIGIN,
    headers: token ? { "X-Extension-Token": token } : {},
  });
}

describe("capture-hints route", () => {
  test("before pairing the route is closed", async () => {
    t = await makeApp();
    const r = await hints(t.app, "?origin=https://xingchiapi.com", "");
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("extension_not_paired");
  });

  test("after pairing a request without a valid extension token is rejected", async () => {
    t = await makeApp();
    await pair(t.app, await issueCode(t.app));
    const r = await hints(t.app, "?origin=https://xingchiapi.com", "");
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("extension_unauthorized");
  });

  test("a missing origin parameter is a 400", async () => {
    t = await makeApp();
    const token = await pair(t.app, await issueCode(t.app));
    const r = await hints(t.app, "", token);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("capture_origin_required");
  });

  test("an unparseable origin is a 400", async () => {
    t = await makeApp();
    const token = await pair(t.app, await issueCode(t.app));
    const r = await hints(t.app, "?origin=not-a-url", token);
    expect(r.status).toBe(400);
    expect(r.json.error.code).toBe("capture_origin_invalid");
  });

  test("an unknown origin degrades to the narrowed generic fallback (200)", async () => {
    t = await makeApp();
    const token = await pair(t.app, await issueCode(t.app));
    const r = await hints(t.app, "?origin=https://nobody-here.example", token);
    expect(r.status).toBe(200);
    // Exactly `genericCaptureHints`: canonical slots only, no bare `token` key.
    expect(r.json).toEqual({
      origin: "https://nobody-here.example",
      storage: [
        { area: "local", path: "user.id", as: "userId" },
        { area: "local", path: "auth_token", as: "bearer" },
        { area: "local", path: "refresh_token", as: "refresh" },
        { area: "local", path: "refreshToken", as: "refresh" },
        { area: "local", path: "userId", as: "userId" },
      ],
      cookies: [],
    });
    expect((r.json.storage as any[]).some((s) => s.path === "token")).toBe(false);
  });

  test("a known origin resolves the adapter's hints, and the origin is normalized", async () => {
    t = await makeApp();
    const token = await pair(t.app, await issueCode(t.app));
    await createSite(t.app, { origin: "https://xingchiapi.com", id: "xc1", siteType: "xingchiapi", apiKey: undefined, checkinMode: "manual_link" });

    // A trailing path/query still matches the site's stored origin.
    const r = await hints(t.app, "?origin=" + encodeURIComponent("https://xingchiapi.com/dashboard?tab=1"), token);
    expect(r.status).toBe(200);
    expect(r.json.origin).toBe("https://xingchiapi.com");
    expect(r.json.storage).toEqual([
      { area: "local", path: "auth_token", as: "bearer" },
      { area: "local", path: "refresh_token", as: "refresh" },
    ]);
    expect(r.json.cookies).toEqual([]);
  });
});
