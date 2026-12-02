import { describe, expect, test } from "bun:test";
import type { HttpOutcome, Site } from "../../../../shared/types.ts";
import { toterAdapter } from "./index.ts";
import fixture from "./fixture.json";

function site(overrides: Partial<Site> = {}): Site {
  return {
    id: "tt1",
    remoteId: "tt1",
    name: "Toter",
    origin: "https://toter.example",
    baseUrl: "https://toter.example",
    siteType: "toter",
    proto: "openai",
    checkinMode: "manual_link",
    deployTarget: "local_only",
    quotaPerUsd: 1,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

function outcome(status: number, ok: boolean): HttpOutcome {
  return { status, ok, body: "", headers: {}, redirected: false };
}

describe("toter adapter (fixture-driven)", () => {
  test("declares its id, verification and cookie auth", () => {
    expect(toterAdapter.id).toBe("toter");
    expect(toterAdapter.verified).toEqual({ balance: true, checkin: "pending" });
    expect(toterAdapter.bearerAuth).toBe(false);
  });

  test("balance reads data.quota via quotaPerUsd", () => {
    const numbers = toterAdapter.parseBalance(site({ quotaPerUsd: 1 }), fixture.auth_me);
    expect(numbers.remainingUsd).toBe(0);
    expect(toterAdapter.parseBalance(site({ quotaPerUsd: 10 }), { data: { quota: 100 } }).remainingUsd).toBe(10);
  });

  test("no token-list endpoint: parseTokens returns an empty list", () => {
    expect(toterAdapter.parseTokens(site(), { data: [] })).toEqual([]);
    expect(toterAdapter.parseTokenKey({ data: { key: "sk-x" } }, "1")).toBeNull();
  });

  test("check-in status reads data.hasSignedInToday", () => {
    expect(toterAdapter.checkedInToday(fixture.auth_me, "2026-12-02")).toBe(false);
    expect(toterAdapter.checkedInToday({ data: { hasSignedInToday: true } }, "2026-12-02")).toBe(true);
  });

  test("sign-in verdict: success, and already-done is not a failure", () => {
    expect(toterAdapter.parseCheckin(fixture.signin_ok, outcome(200, true)).ok).toBe(true);
    const already = toterAdapter.parseCheckin(fixture.signin_already, outcome(400, false));
    expect(already.ok).toBe(true);
    expect(already.alreadyDone).toBe(true);
    expect(toterAdapter.parseCheckin({ success: false, message: "boom" }, outcome(500, false)).ok).toBe(false);
  });

  test("capture hints stay empty while the cookie name is unverified", () => {
    expect(toterAdapter.captureHints?.(site())).toEqual({ storage: [], cookies: [] });
  });
});
