import { describe, expect, test } from "bun:test";
import type { Site } from "../shared/types.ts";
import { captureHintsFor, emptyCaptureHints, genericCaptureHints } from "./capture-hints.ts";

function site(overrides: Partial<Site> = {}): Site {
  return {
    id: "x1",
    remoteId: "x1",
    name: "X",
    origin: "https://xingchiapi.com",
    baseUrl: "https://xingchiapi.com",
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

describe("captureHintsFor", () => {
  test("xingchiapi lists the two observed local keys and no cookies", () => {
    const hints = captureHintsFor(site());
    expect(hints.origin).toBe("https://xingchiapi.com");
    expect(hints.storage).toEqual([
      { area: "local", path: "auth_token", as: "bearer" },
      { area: "local", path: "refresh_token", as: "refresh" },
    ]);
    expect(hints.cookies).toEqual([]);
  });

  test("new-api hints user.id (userId) and the session cookie", () => {
    const hints = captureHintsFor(site({ siteType: "new-api" }));
    expect(hints.storage).toEqual([{ area: "local", path: "user.id", as: "userId" }]);
    expect(hints.cookies).toEqual([{ name: "session", httpOnly: true, as: "cookie" }]);
  });

  test("emptyCaptureHints echoes the origin with nothing", () => {
    expect(emptyCaptureHints("https://unknown.example")).toEqual({
      origin: "https://unknown.example",
      storage: [],
      cookies: [],
    });
  });

  test("generic fallback is the narrowed set with no bare token", () => {
    const hints = genericCaptureHints("https://unknown.example");
    expect(hints.origin).toBe("https://unknown.example");
    expect(hints.cookies).toEqual([]);
    expect(hints.storage).toEqual([
      { area: "local", path: "user.id", as: "userId" },
      { area: "local", path: "auth_token", as: "bearer" },
      { area: "local", path: "refresh_token", as: "refresh" },
      { area: "local", path: "refreshToken", as: "refresh" },
      { area: "local", path: "userId", as: "userId" },
    ]);
    expect(hints.storage.some((s) => s.path === "token")).toBe(false);
  });
});
