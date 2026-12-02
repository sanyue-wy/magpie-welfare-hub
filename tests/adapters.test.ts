import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Site } from "../src/shared/types.ts";
import { adapterFor, isBearerSite } from "../src/service/adapters/index.ts";
import { newApiAdapter } from "../src/service/adapters/new-api.ts";
import { xingchiapiAdapter } from "../src/service/adapters/xingchiapi.ts";
import { readJwtExpiry } from "../src/shared/jwt.ts";

const FIXTURES = join(import.meta.dir, "fixtures", "xingchiapi");

async function fixture(name: string): Promise<any> {
  const raw = await readFile(join(FIXTURES, name), "utf8");
  const parsed = JSON.parse(raw);
  delete parsed._note;
  return parsed;
}

function site(overrides: Partial<Site> = {}): Site {
  return {
    id: "s1",
    remoteId: "s1",
    name: "S1",
    origin: "https://example.com",
    baseUrl: "https://example.com",
    siteType: "xingchiapi",
    proto: "openai",
    checkinMode: "manual_link",
    deployTarget: "local_only",
    quotaPerUsd: 500_000,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

/** Build an unsigned JWT with the given payload; signature bytes are irrelevant here. */
function jwt(payload: Record<string, unknown>): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64(payload)}.sig`;
}

describe("adapter registry", () => {
  test("only new-api and xingchiapi are verified; other types are slots", () => {
    expect(adapterFor("new-api").verified).toEqual({ balance: true, checkin: "verified" });
    expect(adapterFor("xingchiapi").verified).toEqual({ balance: true, checkin: "verified" });
    for (const t of ["one-api", "veloera", "sub2api", "custom"] as const) {
      expect(adapterFor(t).verified).toEqual({ balance: false, checkin: "pending" });
      // A slot reuses the New-API contract unchanged, so behaviour is identical
      // to before the adapter layer existed.
      expect(adapterFor(t).selfUrl(site({ siteType: t }))).toBe("https://example.com/api/user/self");
    }
    expect(adapterFor(undefined).id).toBe("custom");
  });

  test("only the xingchiapi type is Bearer-auth", () => {
    expect(isBearerSite("xingchiapi")).toBe(true);
    expect(isBearerSite("new-api")).toBe(false);
    expect(isBearerSite("custom")).toBe(false);
  });
});

describe("new-api adapter (unchanged contract)", () => {
  test("balance converts quota with quotaPerUsd", () => {
    const numbers = newApiAdapter.parseBalance(site({ siteType: "new-api" }), {
      success: true,
      data: { quota: 1_000_000, used_quota: 250_000 },
    });
    expect(numbers).toEqual({ quota: 1_000_000, usedQuota: 250_000, remainingUsd: 2, usedUsd: 0.5 });
  });

  test("tokens are masked and unlimited_quota is honoured", () => {
    const tokens = newApiAdapter.parseTokens(site({ siteType: "new-api" }), {
      data: [
        { id: 7, name: "main", key: "sk-abcdefghijklmnop", remain_quota: 5, used_quota: 6, unlimited_quota: true },
      ],
    });
    expect(tokens[0].maskedKey).toBe("sk-ab…mnop");
    expect(tokens[0].maskedKey).not.toContain("abcdefghijkl");
    expect(tokens[0].unlimited).toBe(true);
    expect(tokens[0].remainQuota).toBe(5);
  });

  test("checkin URL honours the per-site path and the failure envelope", () => {
    expect(newApiAdapter.checkinUrl(site({ siteType: "new-api" }))).toBe(
      "https://example.com/api/user/sign_in",
    );
    expect(
      newApiAdapter.checkinUrl(site({ siteType: "new-api", checkinPath: "/api/user/checkin" })),
    ).toBe("https://example.com/api/user/checkin");
    expect(newApiAdapter.parseCheckin({ success: true }, {} as any).ok).toBe(true);
    expect(newApiAdapter.parseCheckin({ success: false, message: "nope" }, {} as any)).toEqual({
      ok: false,
      message: "nope",
    });
  });
});

describe("xingchiapi adapter against redacted fixtures", () => {
  test("auth/me fixture: balance is already USD", async () => {
    const numbers = xingchiapiAdapter.parseBalance(site(), await fixture("auth-me.json"));
    expect(numbers.remainingUsd).toBe(1);
    expect(numbers.quota).toBe(0);
    expect(xingchiapiAdapter.selfUrl(site())).toBe("https://example.com/api/v1/auth/me");
  });

  test("keys fixture: full key is masked before it leaves the adapter", async () => {
    const raw = await readFile(join(FIXTURES, "keys.json"), "utf8");
    expect(raw).toContain("sk-");
    const tokens = xingchiapiAdapter.parseTokens(site(), await fixture("keys.json"));
    expect(tokens).toHaveLength(1);
    expect(tokens[0].id).toBe(1);
    expect(tokens[0].maskedKey).toMatch(/…/);
    expect(tokens[0].maskedKey).not.toContain("redacted-secret");
    expect(tokens[0].maskedKey.startsWith("sk-")).toBe(true);
    expect(tokens[0].unlimited).toBe(false);
    expect(xingchiapiAdapter.tokensUrl(site())).toBe("https://example.com/api/v1/keys");
  });

  test("checkin status fixture: claimed_today drives the confirm path", async () => {
    const status = await fixture("checkin-status.json");
    expect(xingchiapiAdapter.checkedInToday(status, "2026-11-30")).toBe(false);
    expect(xingchiapiAdapter.checkedInToday(status, "2026-11-29")).toBe(true);
    status.data.claimed_today = true;
    expect(xingchiapiAdapter.checkedInToday(status, "2026-11-30")).toBe(true);
    expect(xingchiapiAdapter.statusUrl(site())).toBe("https://example.com/api/v1/user/checkin");
    expect(xingchiapiAdapter.checkinUrl(site())).toBe("https://example.com/api/v1/user/checkin");
  });

  test("already-claimed is success, not a failure", async () => {
    const verdict = xingchiapiAdapter.parseCheckin(
      await fixture("checkin-already-claimed.json"),
      { status: 400 } as any,
    );
    expect(verdict.ok).toBe(true);
    expect(verdict.alreadyDone).toBe(true);
    expect(verdict.message).toBe("今日已签到");
  });

  test("a real failure keeps the site's message", () => {
    const verdict = xingchiapiAdapter.parseCheckin(
      { code: 1, message: "服务暂时不可用", data: null },
      { status: 200 } as any,
    );
    expect(verdict).toEqual({ ok: false, message: "服务暂时不可用" });
  });

  test("refresh fixture parses the new token pair", async () => {
    const plan = xingchiapiAdapter.refresh!;
    const parsed = plan.parse(await fixture("auth-refresh.json"));
    expect(parsed).toEqual({
      bearerToken: "<string>",
      refreshToken: "<string>",
      expiresIn: 0,
    });
    expect(plan.url(site())).toBe("https://example.com/api/v1/auth/refresh");
    expect(JSON.parse(plan.body("r-token"))).toEqual({ refresh_token: "r-token" });
    expect(plan.parse({ code: 1, data: null })).toBeNull();
  });

  test("headers send the Bearer JWT and never a cookie", () => {
    const headers = xingchiapiAdapter.headers(site(), {
      kind: "mgmt",
      mgmt: { bearerToken: "jwt-token", cookie: "session=abc" },
    });
    expect(headers).toEqual({ Accept: "application/json", Authorization: "Bearer jwt-token" });
    expect(() =>
      xingchiapiAdapter.headers(site(), { kind: "mgmt", mgmt: { cookie: "session=abc" } }),
    ).toThrow();
  });
});

describe("JWT expiry reader", () => {
  test("reads exp, remaining seconds and the issued lifetime", () => {
    const token = jwt({ sub: "1", iat: 1_800_000_000 - 86_400, exp: 1_800_000_000 });
    const now = 1_800_000_000_000 - 60_000;
    expect(readJwtExpiry(token, now)).toEqual({
      expMs: 1_800_000_000_000,
      remainingSec: 60,
      lifetimeSec: 86_400,
    });
  });

  test("a token without iat still yields exp but no lifetime", () => {
    const token = jwt({ sub: "1", exp: 1_800_000_000 });
    expect(readJwtExpiry(token, 1_800_000_000_000 - 60_000)).toEqual({
      expMs: 1_800_000_000_000,
      remainingSec: 60,
      lifetimeSec: null,
    });
  });

  test("non-JWT and malformed tokens have no expiry", () => {
    const none = { expMs: null, remainingSec: null, lifetimeSec: null };
    expect(readJwtExpiry("opaque-token")).toEqual(none);
    expect(readJwtExpiry("a.b.c")).toEqual(none);
    expect(readJwtExpiry(jwt({ sub: "1" }))).toEqual(none);
  });
});
