import { afterEach, describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  assertExtensionOrigin,
  cookieHeaderFor,
  localStorageCredential,
  normalizeCapture,
  PAIR_CODE_TTL_MS,
} from "../src/service/extension.ts";
import { api, createSite, makeApp, type TestApp } from "./helpers.ts";

const EXT_ID = "edihnbmjiejijiaggocockknmgnkhmoo";
const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;
const OTHER_EXT_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function jwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.sig`;
}

let t: TestApp | null = null;

afterEach(async () => {
  if (t) await t.cleanup();
  t = null;
});

/** Page-authenticated pair-code issue; returns the 6-digit code. */
async function issueCode(app: TestApp["app"]): Promise<string> {
  const r = await api(app, "/api/extension/pair-code", { method: "POST" });
  expect(r.status).toBe(200);
  expect(r.json.code).toMatch(/^\d{6}$/);
  return r.json.code;
}

async function pair(app: TestApp["app"], code: string, origin = EXT_ORIGIN) {
  return api(app, "/api/extension/pair", {
    method: "POST",
    body: { code },
    token: "",
    origin,
  });
}

function capture(
  app: TestApp["app"],
  token: string,
  body: unknown,
  origin = EXT_ORIGIN,
) {
  return api(app, "/api/extension/capture", {
    method: "POST",
    body,
    token: "",
    origin,
    headers: { "X-Extension-Token": token },
  });
}

describe("extension pairing handshake", () => {
  test("pair-code -> pair -> token works, code is single-use", async () => {
    t = await makeApp();
    const code = await issueCode(t.app);

    const first = await pair(t.app, code);
    expect(first.status).toBe(200);
    expect(typeof first.json.token).toBe("string");
    expect(first.json.token.length).toBeGreaterThan(20);
    expect(first.json.origin).toBe(EXT_ORIGIN);

    // The plaintext token is never stored in the vault.
    const raw = await readFile(join(t.dir, "vault.bin"), "utf8");
    expect(raw).not.toContain(first.json.token);

    // Pinned origin is persisted in settings.
    const settings = await api(t.app, "/api/settings");
    expect(settings.json.settings.extension.allowedOrigin).toBe(EXT_ORIGIN);

    // Replaying the same code must fail.
    const second = await pair(t.app, code);
    expect(second.status).toBe(401);
    expect(second.json.error.code).toBe("pair_code_expired");
  });

  test("pair without a generated code fails", async () => {
    t = await makeApp();
    const r = await pair(t.app, "123456");
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("pair_code_expired");
  });

  test("wrong codes are rejected and the code is dropped after 8 tries", async () => {
    t = await makeApp();
    const code = await issueCode(t.app);
    const wrong = code === "000000" ? "111111" : "000000";

    for (let i = 0; i < 8; i += 1) {
      const r = await pair(t.app, wrong);
      expect(r.status).toBe(401);
      expect(r.json.error.code).toBe("pair_code_invalid");
    }
    // After the cap, even the correct code no longer exists.
    const after = await pair(t.app, code);
    expect(after.status).toBe(401);
    expect(after.json.error.code).toBe("pair_code_expired");
  });

  test("an expired code cannot be used", async () => {
    let clock = 1_800_000_000_000;
    t = await makeApp({ now: () => clock });
    const code = await issueCode(t.app);
    clock += PAIR_CODE_TTL_MS + 1;
    const r = await pair(t.app, code);
    expect(r.status).toBe(401);
    expect(r.json.error.code).toBe("pair_code_expired");
  });

  test("pairing must come from a chrome-extension:// origin", async () => {
    t = await makeApp();
    const code = await issueCode(t.app);
    // Anything that is not a well-formed chrome-extension origin is stopped by
    // the generic origin gate before it ever reaches the pairing handler.
    for (const origin of ["https://evil.example", "chrome-extension://short", "chrome-extension://" + "z".repeat(32)]) {
      const r = await pair(t.app, code, origin);
      expect(r.status).toBe(403);
      expect(r.json.error.code).toBe("origin_not_allowed");
    }
    // The code was never consumed by the rejected attempts.
    expect((await pair(t.app, code)).status).toBe(200);
  });

  test("a second, different extension origin cannot hijack a pinned pairing", async () => {
    t = await makeApp();
    const code = await issueCode(t.app);
    expect((await pair(t.app, code)).status).toBe(200);

    const code2 = await issueCode(t.app);
    const r = await pair(t.app, code2, OTHER_EXT_ORIGIN);
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("extension_origin_mismatch");
  });

  test("OPTIONS preflight from an extension origin is answered before pinning", async () => {
    t = await makeApp();
    const res = await fetch(`http://127.0.0.1:${t.app.port}/api/extension/pair`, {
      method: "OPTIONS",
      headers: { Origin: EXT_ORIGIN },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(EXT_ORIGIN);
    expect(res.headers.get("access-control-allow-headers")).toContain("X-Extension-Token");
  });
});

describe("extension token gating", () => {
  test("token routes reject unpinned, missing and foreign-origin tokens", async () => {
    t = await makeApp();

    // No pairing yet.
    const unpinned = await api(t.app, "/api/extension/sites", { token: "", origin: EXT_ORIGIN });
    expect(unpinned.status).toBe(403);
    expect(unpinned.json.error.code).toBe("extension_not_paired");

    const code = await issueCode(t.app);
    const token = (await pair(t.app, code)).json.token as string;

    // Missing token.
    const missing = await api(t.app, "/api/extension/sites", { token: "", origin: EXT_ORIGIN });
    expect(missing.status).toBe(401);
    expect(missing.json.error.code).toBe("extension_unauthorized");
    expect(missing.json.error.detail.reason).toBe("missing");

    // Valid token but a different extension origin.
    const foreign = await api(t.app, "/api/extension/sites", {
      token: "",
      origin: OTHER_EXT_ORIGIN,
      headers: { "X-Extension-Token": token },
    });
    expect(foreign.status).toBe(401);
    expect(foreign.json.error.detail.reason).toBe("origin");

    // Correct token + origin.
    const ok = await api(t.app, "/api/extension/sites", {
      token: "",
      origin: EXT_ORIGIN,
      headers: { "X-Extension-Token": token },
    });
    expect(ok.status).toBe(200);
    expect(Array.isArray(ok.json.sites)).toBe(true);
  });

  test("page routes still refuse a chrome-extension origin", async () => {
    t = await makeApp();
    const r = await api(t.app, "/api/sites", { origin: EXT_ORIGIN });
    expect(r.status).toBe(403);
    expect(r.json.error.code).toBe("origin_not_allowed");
  });

  test("the page pairing helpers keep requiring the page token", async () => {
    t = await makeApp();
    for (const path of ["/api/extension/pair-code", "/api/extension/revoke", "/api/extension/pin"]) {
      const r = await api(t.app, path, { method: "POST", token: "", body: {} });
      expect(r.status).toBe(401);
    }
    const status = await api(t.app, "/api/extension/status", { token: "" });
    expect(status.status).toBe(401);
  });

  test("revoke removes the token and unpairs data access", async () => {
    t = await makeApp();
    const code = await issueCode(t.app);
    const token = (await pair(t.app, code)).json.token as string;

    const revoked = await api(t.app, "/api/extension/revoke", { method: "POST" });
    expect(revoked.status).toBe(200);
    expect(revoked.json.removed).toBe(1);

    const after = await api(t.app, "/api/extension/sites", {
      token: "",
      origin: EXT_ORIGIN,
      headers: { "X-Extension-Token": token },
    });
    expect(after.status).toBe(401);
    expect(after.json.error.detail.reason).toBe("unknown");
  });
});

describe("extension capture", () => {
  test("an unknown site becomes a pending draft, never a deployTarget choice", async () => {
    t = await makeApp();
    const code = await issueCode(t.app);
    const token = (await pair(t.app, code)).json.token as string;

    const r = await capture(t.app, token, {
      origin: "https://unknown.example",
      cookies: [
        { name: "session", value: "sess-1", domain: ".unknown.example" },
        { name: "foreign", value: "nope", domain: "evil.example" },
      ],
      localStorage: {
        auth_token: jwt({ sub: "42", exp: Math.floor(Date.now() / 1000) + 3600 }),
        refresh_token: "refresh-1",
        userId: "42",
      },
    });
    // Contract: capture of an unknown origin creates ONLY a pending draft and
    // writes nothing to /api/sites.
    expect(r.status).toBe(201);
    expect(r.json.created).toBe(true);
    expect(r.json.draft.origin).toBe("https://unknown.example");
    expect(r.json.draft.siteType).toBe("xingchiapi");
    expect(r.json.captured.cookies).toBe(2);
    expect(r.json.captured.hasBearer).toBe(true);
    expect(r.json.captured.hasRefreshToken).toBe(true);

    const draftId = r.json.draft.id as string;
    const before = (await api(t.app, "/api/sites")).json.sites;
    expect(before.some((s: any) => s.id === draftId)).toBe(false);
    // The draft is listed and carries per-field provenance instead.
    const drafts = (await api(t.app, "/api/sites/drafts")).json.drafts;
    expect(drafts.some((d: any) => d.id === draftId)).toBe(true);

    // Confirming the draft is what creates the site.
    const confirmed = await api(t.app, `/api/sites/drafts/${encodeURIComponent(draftId)}/confirm`, {
      method: "POST",
      body: {},
    });
    expect(confirmed.status).toBe(201);
    expect(confirmed.json.created).toBe(true);

    const site = (await api(t.app, "/api/sites")).json.sites.find((s: any) => s.id === draftId);
    expect(site).toBeTruthy();
    expect(site.deployTarget).toBe("local_only");
    expect(site.checkinMode).toBe("manual_link");
    expect(site.hasRefreshToken).toBe(true);
    expect(site.token.refreshable).toBe(true);

    // The foreign-domain cookie must never reach the site's Cookie header.
    const cred = await t.app.store.credential(site.id);
    expect(cred.mgmt?.cookie).toContain("session=sess-1");
    expect(cred.mgmt?.cookie ?? "").not.toContain("foreign");
    expect(cred.mgmt?.refreshToken).toBe("refresh-1");
  });

  test("a known cookie-only site never gains a bearer token", async () => {
    t = await makeApp();
    const site = await createSite(t.app, { id: "known", origin: "https://known.example" });
    const code = await issueCode(t.app);
    const token = (await pair(t.app, code)).json.token as string;

    const r = await capture(t.app, token, {
      origin: "https://known.example",
      cookies: [{ name: "session", value: "sess-2", domain: "known.example" }],
      localStorage: { auth_token: jwt({ sub: "7", exp: Math.floor(Date.now() / 1000) + 3600 }) },
    });
    expect(r.status).toBe(200);
    expect(r.json.created).toBe(false);
    expect(r.json.site.id).toBe(site.id);

    const cred = await t.app.store.credential(site.id);
    expect(cred.mgmt?.cookie).toContain("session=sess-2");
    expect(cred.mgmt?.bearerToken).toBeUndefined();
    expect(cred.mgmt?.refreshToken).toBeUndefined();
  });

  test("a known bearer site accepts the localStorage JWT and refresh token", async () => {
    t = await makeApp();
    const site = await createSite(t.app, {
      id: "bearer1",
      origin: "https://bearer.example",
      siteType: "xingchiapi",
    });
    const code = await issueCode(t.app);
    const token = (await pair(t.app, code)).json.token as string;

    const r = await capture(t.app, token, {
      origin: "https://bearer.example",
      cookies: [],
      localStorage: {
        auth_token: jwt({ sub: "9", exp: Math.floor(Date.now() / 1000) + 3600 }),
        refreshToken: "rt-9",
        user_id: "9",
      },
    });
    expect(r.status).toBe(200);
    expect(r.json.captured.hasBearer).toBe(true);
    expect(r.json.captured.hasRefreshToken).toBe(true);
    expect(r.json.captured.hasUserId).toBe(true);

    const view = (await api(t.app, "/api/sites")).json.sites.find((s: any) => s.id === site.id);
    expect(view.token.refreshable).toBe(true);
    expect(view.hasRefreshToken).toBe(true);
  });

  test("capture requires an http(s) page origin", async () => {
    t = await makeApp();
    const code = await issueCode(t.app);
    const token = (await pair(t.app, code)).json.token as string;

    const missing = await capture(t.app, token, { cookies: [] });
    expect(missing.status).toBe(400);
    expect(missing.json.error.code).toBe("capture_origin_required");

    const bad = await capture(t.app, token, { origin: "chrome-extension://abc", cookies: [] });
    expect(bad.status).toBe(400);
    expect(bad.json.error.code).toBe("capture_origin_invalid");
  });
});

describe("extension capture helpers", () => {
  test("normalizeCapture drops malformed entries but keeps good ones", () => {
    const out = normalizeCapture({
      origin: "https://a.example",
      cookies: [
        { name: "a", value: "1" },
        { name: "", value: "x" },
        { name: "b" },
        "junk",
      ],
      localStorage: { k: "v", bad: 5 },
    });
    expect(out.origin).toBe("https://a.example");
    expect(out.cookies).toHaveLength(1);
    expect(out.localStorage).toEqual({ k: "v" });
  });

  test("cookieHeaderFor keeps only same-host cookies and the first of each name", () => {
    const header = cookieHeaderFor({ origin: "https://site.example" } as any, [
      { name: "a", value: "1", domain: ".site.example" },
      { name: "a", value: "2", domain: "site.example" },
      { name: "b", value: "3" },
      { name: "c", value: "4", domain: "other.example" },
      { name: "d", value: "5", domain: "notsite.example" },
    ]);
    expect(header).toBe("a=1; b=3");
  });

  test("localStorageCredential accepts only a 3-segment JWT as the bearer", () => {
    // `sources` records where each slot was found, keyed by canonical slot.
    expect(localStorageCredential({ auth_token: "one.two.three", refresh_token: "r" })).toEqual({
      bearerToken: "one.two.three",
      refreshToken: "r",
      sources: {
        bearer: { area: "local", path: "auth_token" },
        refresh: { area: "local", path: "refresh_token" },
      },
    });
    // A non-JWT bearer is rejected; nothing else was present.
    expect(localStorageCredential({ auth_token: "not-a-jwt" })).toEqual({ sources: {} });
    expect(localStorageCredential({ refreshToken: "rt", new_api_user: "12" })).toEqual({
      refreshToken: "rt",
      userId: "12",
      sources: {
        refresh: { area: "local", path: "refreshToken" },
        userId: { area: "local", path: "new_api_user" },
      },
    });
  });

  test("assertExtensionOrigin accepts only a chrome-extension id", () => {
    expect(assertExtensionOrigin(EXT_ORIGIN)).toBe(EXT_ORIGIN);
    expect(() => assertExtensionOrigin("https://example.com")).toThrow();
    expect(() => assertExtensionOrigin("chrome-extension://short")).toThrow();
    expect(() => assertExtensionOrigin(`chrome-extension://${"z".repeat(32)}`)).toThrow();
  });
});
