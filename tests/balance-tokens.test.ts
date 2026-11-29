import { afterEach, describe, expect, test } from "bun:test";
import { makeApp, mockServer, json, api, createSite, type TestApp, type MockServer } from "./helpers.ts";

let t: TestApp | null = null;
let upstream: MockServer | null = null;

afterEach(async () => {
  if (upstream) await upstream.close();
  if (t) await t.cleanup();
  upstream = null;
  t = null;
});

describe("balance conversion and today's change", () => {
  test("quotaPerUsd conversion and day-start snapshot", async () => {
    let quota = 1_000_000;
    let used = 250_000;
    upstream = await mockServer(() => json({ success: true, data: { quota, used_quota: used } }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, { origin: upstream.url, id: "bal" });

    const first = await api(app, "/api/sites/bal/balance");
    expect(first.status).toBe(200);
    expect(first.json.balance.remainingUsd).toBe(2);
    expect(first.json.balance.usedUsd).toBe(0.5);
    expect(first.json.balance.todayChangeUsd).toBe(0);

    quota = 900_000;
    used = 350_000;
    const second = await api(app, "/api/sites/bal/balance");
    expect(second.json.balance.remainingUsd).toBe(1.8);
    expect(second.json.balance.todayChangeUsd).toBe(-0.2);

    const list = await api(app, "/api/sites");
    expect(list.json.sites[0].balance.remainingUsd).toBe(1.8);
    expect(list.json.sites[0].balance.todayChangeUsd).toBe(-0.2);
  });

  test("custom quotaPerUsd is honoured", async () => {
    upstream = await mockServer(() => json({ success: true, data: { quota: 2_000_000, used_quota: 0 } }));
    t = await makeApp();
    const app = t.app;
    await createSite(app, { origin: upstream.url, id: "custom", quotaPerUsd: 2_000_000 });
    const r = await api(app, "/api/sites/custom/balance");
    expect(r.json.balance.remainingUsd).toBe(1);
  });
});

describe("token list masking", () => {
  test("full keys never leave the Service", async () => {
    upstream = await mockServer((req) => {
      if (new URL(req.url).pathname === "/api/token/") {
        return json({
          success: true,
          data: {
            items: [
              { id: 1, name: "main", key: "sk-full-key-1234567890", remain_quota: 5, used_quota: 6, unlimited_quota: false },
              { id: 2, name: "inf", key: "abc", remain_quota: 0, used_quota: 0, unlimited_quota: true },
            ],
          },
        });
      }
      return json({}, 404);
    });
    t = await makeApp();
    const app = t.app;
    await createSite(app, { origin: upstream.url, id: "tok" });
    const r = await api(app, "/api/sites/tok/tokens");
    expect(r.status).toBe(200);
    expect(r.json.tokens[0].maskedKey).toBe("sk-fu…7890");
    expect(r.json.tokens[1].maskedKey).toBe("ab***");
    expect(JSON.stringify(r.json)).not.toContain("sk-full-key-1234567890");
    const logs = await api(app, "/api/logs");
    expect(JSON.stringify(logs.json)).not.toContain("sk-full-key-1234567890");
  });
});
