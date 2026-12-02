import { describe, expect, test } from "bun:test";
import type { HttpOutcome, Site } from "../../../../shared/types.ts";
import { xingchiapiAdapter } from "./index.ts";
import fixture from "./fixture.json";

function site(overrides: Partial<Site> = {}): Site {
  return {
    id: "x1",
    remoteId: "x1",
    name: "X",
    origin: "https://xingchiapi.example",
    baseUrl: "https://xingchiapi.example",
    siteType: "xingchiapi",
    proto: "openai",
    checkinMode: "http_auto",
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

describe("xingchiapi adapter (fixture-driven)", () => {
  test("declares its id, verification and bearer auth", () => {
    expect(xingchiapiAdapter.id).toBe("xingchiapi");
    expect(xingchiapiAdapter.verified).toEqual({ balance: true, checkin: "verified" });
    expect(xingchiapiAdapter.bearerAuth).toBe(true);
  });

  test("balance reads data.balance as USD", () => {
    const numbers = xingchiapiAdapter.parseBalance(site(), fixture.auth_me);
    expect(numbers.remainingUsd).toBe(1.0);
  });

  test("tokens parse the data.items[] shape without leaking the key", () => {
    const tokens = xingchiapiAdapter.parseTokens(site(), fixture.keys);
    expect(tokens.length).toBe(1);
    expect(tokens[0].id).toBe(1);
    expect(tokens[0].maskedKey).not.toBe(fixture.keys.data.items[0].key);
  });

  test("an already-claimed repeat is idempotent, not a failure", () => {
    const verdict = xingchiapiAdapter.parseCheckin(fixture.checkin_already_claimed, outcome(400, false));
    expect(verdict.ok).toBe(true);
    expect(verdict.alreadyDone).toBe(true);
  });

  test("refresh parses a new access_token", () => {
    const next = xingchiapiAdapter.refresh?.parse(fixture.auth_refresh);
    expect(next?.bearerToken).toBe(fixture.auth_refresh.data.access_token);
  });

  test("matches the shared /setup/status snapshot", () => {
    const snapshot = {
      origin: "https://xingchiapi.example",
      status: "missing" as const,
      httpStatus: 404,
      data: null,
      // The discoverer unwraps the {code,data} envelope before filling `setup`.
      setup: fixture.setup_status.data as unknown as Record<string, unknown>,
    };
    expect(xingchiapiAdapter.match?.(snapshot)).toBe(true);
  });
});
