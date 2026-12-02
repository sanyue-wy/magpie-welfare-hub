import { describe, expect, test } from "bun:test";
import type { Site } from "../../shared/types.ts";
import {
  MISSING_ADAPTER_ID,
  adapterFor,
  isAdapterMissing,
  isBalanceVerified,
  isBearerSite,
  isCheckinVerified,
  registryAdapters,
} from "./registry.ts";

function site(overrides: Partial<Site> = {}): Site {
  return {
    id: "s1",
    remoteId: "s1",
    name: "S",
    origin: "https://example.com",
    baseUrl: "https://example.com",
    siteType: "new-api",
    proto: "openai",
    checkinMode: "manual_link",
    deployTarget: "local_only",
    quotaPerUsd: 500_000,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("adapterFor: explicit custom vs unresolved sentinel", () => {
  test("undefined resolves to the generic custom adapter", () => {
    const adapter = adapterFor(undefined);
    expect(adapter.id).toBe("custom");
    expect(isAdapterMissing(undefined)).toBe(false);
  });

  test("explicit 'custom' is resolvable, not the sentinel", () => {
    const adapter = adapterFor("custom");
    expect(isAdapterMissing("custom")).toBe(false);
    expect(adapter.bearerAuth).toBe(false);
    expect(adapter.selfUrl(site({ siteType: "custom" }))).toBe("https://example.com/api/user/self");
  });

  test("an unregistered id resolves to the fail-closed sentinel", () => {
    expect(isAdapterMissing("ghost-adapter")).toBe(true);
    expect(adapterFor("ghost-adapter").id).toBe(MISSING_ADAPTER_ID);
  });

  test("the sentinel throws adapter_missing on every request method", () => {
    const adapter = adapterFor("ghost-adapter");
    for (const call of [
      () => adapter.selfUrl(site({ siteType: "ghost-adapter" })),
      () => adapter.headers(site({ siteType: "ghost-adapter" }), { kind: "apiKey", key: "k" }),
      () => adapter.tokensUrl(site({ siteType: "ghost-adapter" })),
      () => adapter.checkinUrl(site({ siteType: "ghost-adapter" })),
    ]) {
      let caught: any;
      try {
        call();
      } catch (err) {
        caught = err;
      }
      expect(caught?.code).toBe("adapter_missing");
      expect(caught?.status).toBe(409);
    }
  });
});

describe("placeholders stay resolvable (never the sentinel)", () => {
  for (const id of ["one-api", "veloera", "sub2api"]) {
    test(`${id} keeps the New-API contract, unverified on both axes`, () => {
      const adapter = adapterFor(id);
      expect(isAdapterMissing(id)).toBe(false);
      expect(adapter.verified).toEqual({ balance: false, checkin: "pending" });
      expect(adapter.selfUrl(site({ siteType: id }))).toBe("https://example.com/api/user/self");
    });
  }
});

describe("built-in resolvability and bearer flag", () => {
  test("new-api and xingchiapi are verified on both axes", () => {
    expect(adapterFor("new-api").verified).toEqual({ balance: true, checkin: "verified" });
    expect(adapterFor("xingchiapi").verified).toEqual({ balance: true, checkin: "verified" });
  });

  test("isCheckinVerified only for observed check-in contracts", () => {
    expect(isCheckinVerified(adapterFor("new-api"))).toBe(true);
    expect(isCheckinVerified(adapterFor("xingchiapi"))).toBe(true);
    expect(isCheckinVerified(adapterFor("sub2api"))).toBe(false);
    expect(isBalanceVerified(adapterFor("one-api"))).toBe(false);
  });

  test("isBearerSite is safe for known, unknown and undefined ids", () => {
    expect(isBearerSite("xingchiapi")).toBe(true);
    expect(isBearerSite("new-api")).toBe(false);
    expect(isBearerSite(undefined)).toBe(false);
    expect(isBearerSite("ghost-adapter")).toBe(false);
  });

  test("registryAdapters lists the built-ins and never the custom fallback", () => {
    const ids = registryAdapters().map((a) => a.id);
    expect(ids).toContain("new-api");
    expect(ids).toContain("xingchiapi");
    expect(ids).toContain("one-api");
    expect(ids).toContain("veloera");
    expect(ids).toContain("sub2api");
    // `custom` is the fallback, not a discoverable registration.
    expect(ids).not.toContain("custom");
  });
});

describe("every discoverable adapter is resolvable (registry/index lockstep)", () => {
  // Regression guard (T3.3): BY_ID must be derived from the registry, not
  // hand-written — a discoverable plugin that `adapterFor` cannot resolve would
  // pass discovery and then fail every request with `adapter_missing`.
  test("each registryAdapters() entry resolves back to itself, never the sentinel", () => {
    for (const adapter of registryAdapters()) {
      expect(isAdapterMissing(adapter.id)).toBe(false);
      expect(adapterFor(adapter.id).id).toBe(adapter.id);
    }
  });

  test("no registryAdapters() entry is the fail-closed sentinel", () => {
    expect(registryAdapters().every((a) => !isAdapterMissing(a.id))).toBe(true);
  });
});
