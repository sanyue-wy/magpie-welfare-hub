import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathsFor } from "../src/shared/paths.ts";
import { Logger } from "../src/shared/log.ts";
import { DEFAULT_SETTINGS } from "../src/shared/settings.ts";
import { fetchModels, isRemoteEligible, readCatalog } from "../src/service/catalog.ts";
import { json, mockServer, tempDir, type MockServer } from "./helpers.ts";

let dir = "";
let upstream: MockServer | null = null;

afterEach(async () => {
  if (upstream) await upstream.close();
  upstream = null;
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = "";
});

async function ctxFor(fetchImpl: typeof fetch) {
  dir = await tempDir("wh-catalog-");
  const paths = pathsFor(dir);
  await mkdir(dir, { recursive: true });
  return {
    paths,
    logger: new Logger(paths.logs),
    now: () => Date.parse("2026-03-01T00:00:00Z"),
    fetchImpl,
    settings: DEFAULT_SETTINGS,
    // `fetchModels` -> `proxyForSite` reads the vault for per-site proxy auth;
    // an empty vault means "no override" and the request goes direct.
    store: { readVault: async () => undefined } as any,
  };
}

const site = {
  id: "cat1",
  remoteId: "cat1",
  name: "Catalog",
  origin: "https://cat.example",
  baseUrl: "https://cat.example",
  siteType: "new-api" as const,
  proto: "openai" as const,
  checkinMode: "manual_link" as const,
  deployTarget: "remote_only" as const,
  quotaPerUsd: 500_000,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("passive model catalog", () => {
  test("reads only the models endpoints and records a catalog", async () => {
    upstream = await mockServer((req) => {
      if (new URL(req.url).pathname === "/v1/models") return json({ data: [{ id: "m1" }, { id: "m2" }] });
      return json({}, 404);
    });
    const ctx = await ctxFor(fetch);
    const result = await fetchModels(
      { ...ctx, fetchImpl: ((input: any, init?: any) => {
        const raw = typeof input === "string" ? input : input.toString();
        return fetch(upstream!.url + new URL(raw).pathname, init);
      }) as typeof fetch },
      site,
      "sk-catalog-secret",
    );
    expect(result.ok).toBe(true);
    expect(result.models).toEqual(["m1", "m2"]);
    expect(upstream.requests.some((r) => r.path.includes("chat") || r.path.includes("completion"))).toBe(false);
    expect(upstream.requests.every((r) => r.headers["authorization"] === "Bearer sk-catalog-secret")).toBe(true);

    const catalog = await readCatalog(ctx.paths);
    expect(catalog.sites.cat1.ok).toBe(true);
    expect(catalog.sites.cat1.models).toEqual(["m1", "m2"]);
    const raw = await readFile(ctx.paths.catalog, "utf8");
    expect(raw).not.toContain("sk-catalog-secret");
  });

  test("records failure without throwing and never sends a chat request", async () => {
    upstream = await mockServer(() => json({ error: "nope" }, 500));
    const ctx = await ctxFor(((input: any, init?: any) => {
      const raw = typeof input === "string" ? input : input.toString();
      return fetch(upstream!.url + new URL(raw).pathname, init);
    }) as typeof fetch);
    const result = await fetchModels(ctx, site, "sk-bad");
    expect(result.ok).toBe(false);
    expect(upstream.requests.length).toBe(1);
    const catalog = await readCatalog(ctx.paths);
    expect(catalog.sites.cat1.ok).toBe(false);
    expect(catalog.sites.cat1.lastError).toContain("500");
  });

  test("migrates legacy probes.json into catalog.json once", async () => {
    dir = await tempDir("wh-catalog-migrate-");
    const paths = pathsFor(dir);
    await writeFile(
      paths.legacyProbes,
      JSON.stringify({
        sites: {
          old: { lastOkAt: "2026-01-02T00:00:00.000Z", models: [{ id: "alpha" }, { name: "beta" }] },
          broken: { lastOkAt: "2026-01-02T00:00:00.000Z", models: [] },
        },
      }),
    );
    const catalog = await readCatalog(paths);
    expect(catalog.migratedFrom).toBe("probes.json");
    expect(catalog.sites.old.models).toEqual(["alpha", "beta"]);
    expect(catalog.sites.old.ok).toBe(true);
    expect(catalog.sites.broken.ok).toBe(false);
    const raw = JSON.parse(await readFile(paths.catalog, "utf8"));
    expect(raw.migratedFrom).toBe("probes.json");
  });
});

describe("remote eligibility", () => {
  const catalog = { ok: true, models: ["m"], fetchedAt: "2026-01-01T00:00:00.000Z" };
  const balance = {
    ok: true,
    quota: 1,
    usedQuota: 0,
    remainingUsd: 1,
    usedUsd: 0,
    todayChangeUsd: 0,
    fetchedAt: "2026-01-01T00:00:00.000Z",
  };

  test("requires remote target, API key, catalog and positive balance", () => {
    expect(isRemoteEligible(site, { hasApiKey: true, catalog, balance })).toBe(true);
    expect(isRemoteEligible({ ...site, deployTarget: "local_only" }, { hasApiKey: true, catalog, balance })).toBe(false);
    expect(isRemoteEligible(site, { hasApiKey: false, catalog, balance })).toBe(false);
    expect(isRemoteEligible({ ...site, authStatus: "apikey_invalid" }, { hasApiKey: true, catalog, balance })).toBe(false);
    expect(isRemoteEligible(site, { hasApiKey: true, catalog: { ...catalog, models: [] }, balance })).toBe(false);
    expect(isRemoteEligible(site, { hasApiKey: true, catalog, balance: { ...balance, remainingUsd: 0 } })).toBe(false);
    expect(isRemoteEligible(site, { hasApiKey: true, catalog, balance: { ...balance, ok: false } })).toBe(false);
    // No balance snapshot yet: catalog + key are enough until a balance is known.
    expect(isRemoteEligible(site, { hasApiKey: true, catalog, balance: null })).toBe(true);
  });
});
